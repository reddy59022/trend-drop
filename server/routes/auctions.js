const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { auth, optionalAuth } = require('../middleware/auth');
const Auction = require('../models/Auction');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const Listing = require('../models/Listing');
const { isValidObjectId, asNumber } = require('../utils/validators');
const { formatMoney, hasValidPrecision, minorUnit } = require('../utils/money');
const { currencies, toUsdCents } = require('../config/currencies');
const { calculatePaymentBreakdown } = require('../config/payments');
const { validateShipFrom } = require('../utils/shipFromAddress');
const { finalizeAuction } = require('../services/auctionSettlement');
const { collectAuctionPayment } = require('../services/auctionPayment');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const AuctionAccessRequest = require('../models/AuctionAccessRequest');
const {
  getSellerAuctionMetrics,
  getSellerAuctionAccess,
  requireAuctionAccess,
} = require('../utils/auctionAccess');

// Auction documents embed every bid. A bid now carries the card hold that made
// it binding (payment intent) and the delivery address used to authorize it,
// so an auction object must never be serialized raw: the public detail and list
// are readable without signing in. Bidders keep only the public bid record.
const sanitizeAuction = (auction) => {
  const obj = auction?.toObject ? auction.toObject() : { ...(auction || {}) };
  if (Array.isArray(obj.bids)) {
    obj.bids = obj.bids.map((bid) => ({
      _id: bid._id,
      bidder: bid.bidder,
      amount: bid.amount,
      currency: bid.currency,
      timestamp: bid.timestamp,
    }));
  }
  // Internal close bookkeeping is not part of the auction: the lease token is
  // what serializes concurrent closes and the retry stamp is an internal
  // back-off marker. Neither belongs in a payload anyone can read.
  delete obj.closeLease;
  delete obj.chargeRetriedAt;
  delete obj.closeFinalized;
  delete obj.streamViewers;
  delete obj.__v;
  return obj;
};
// A scheduled auction is stored as `scheduled` at creation and nothing flips it
// when its start time arrives, so the bid routes (which only accept `active`)
// refused every bid on a lot that had already started. Opening it here keeps
// the stored status honest for every reader, not just this request.
// A bid is a binding promise on an item that must still be sellable. The lot can
// go away mid-auction (bought through another channel, withdrawn), and a bid on
// it only holds the bidder's money for a close that can award nothing.
const listingIsPurchasable = (listing) => Boolean(listing)
  && listing.status === 'active'
  && listing.sold !== true
  && listing.available !== false
  && (listing.quantity === undefined || listing.quantity === null || Number(listing.quantity) > 0);

const openScheduledAuctionIfStarted = async (auction) => {
  if (auction && auction.status === 'scheduled' && new Date(auction.startTime) <= new Date()) {
    auction.status = 'active';
    await auction.save();
  }
  return auction;
};

const Order = require('../models/Order');
const {
  authorizePaymentIntent,
  findPaymentIntent,
  verifyIntentBinding,
  verifyIntentAmount,
  capturePaymentIntent,
  releaseAuthorization,
} = require('../config/payments');
const { createShippingLabel, shippingLabelPayload } = require('../services/easypostService');

// ===================== AUCTION/BIDDING SYSTEM =====================
// Timed bidding auctions with reserve prices and automatic closing

// GET /api/auctions/settings - Get auction configuration (MUST be before /:id route)
//
// Auctions are denominated in their listing's currency, so the settings a
// client builds a form from must be too. This used to answer a flat USD for
// every market, which told an Italian seller to price a euro auction in
// dollars. Resolution order: ?currency= -> ?listingId= -> the signed-in
// member's currency -> USD.
router.get('/settings', optionalAuth, async (req, res) => {
  try {
    let currency = String(req.query.currency || '').toUpperCase();
    if (!currency && req.query.listingId && isValidObjectId(req.query.listingId)) {
      const listing = await Listing.findById(req.query.listingId).select('currency').lean();
      currency = String(listing?.currency || '').toUpperCase();
    }
    if (!currency || !currencies[currency]) {
      currency = String(req.user?.currency || 'USD').toUpperCase();
    }
    if (!currencies[currency]) currency = 'USD';
    const decimals = currencies[currency]?.decimals ?? 2;
    res.json({
      minBidIncrement: 1,
      minBidIncrementDecimals: decimals,
      // The creation endpoint refuses anything longer: a bid authorization is a
      // card hold, and holds expire after about seven days, so a longer auction
      // could never charge its winner. Advertising 30 made the form offer a
      // duration that always failed on submit.
      maxAuctionDuration: 7, // days
      minAuctionDuration: 1, // day
      maxImagesPerAuction: 10,
      currency,
    });
  } catch (error) {
    console.error('Auction settings error:', error);
    res.status(500).json({ message: 'Could not load auction settings' });
  }
});

// GET /api/auctions/access - Seller's auction eligibility and application state
router.get('/access', auth, async (req, res) => {
  try {
    const access = await getSellerAuctionAccess(req.user._id);
    res.json({ access });
  } catch (error) {
    console.error('Get auction access error:', error);
    res.status(500).json({ message: 'Could not load auction access' });
  }
});

// POST /api/auctions/access/apply - Apply once the seller's track record qualifies
router.post('/access/apply', auth, async (req, res) => {
  try {
    const metrics = await getSellerAuctionMetrics(req.user._id);
    const access = await getSellerAuctionAccess(req.user._id, metrics);

    if (access.status === 'approved' || access.status === 'pending') {
      return res.status(409).json({
        code: 'AUCTION_ACCESS_ALREADY_REQUESTED',
        message: access.status === 'approved'
          ? 'Auction access is already enabled for your account.'
          : 'Your auction access application is already under review.',
        access,
      });
    }
    if (access.status === 'revoked') {
      return res.status(403).json({
        code: 'AUCTION_ACCESS_REVOKED',
        message: 'Auction access was revoked. Contact support if you believe this was a mistake.',
        access,
      });
    }
    if (!access.eligible) {
      return res.status(403).json({
        code: 'AUCTION_ACCESS_NOT_ELIGIBLE',
        message: `Auction access requires ${metrics.requiredCompletedOrders} completed orders and fewer than ${metrics.maxIssueOrders} issue orders.`,
        metrics,
        access,
      });
    }

    await AuctionAccessRequest.create({
      seller: req.user._id,
      status: 'pending',
      active: true,
      completedOrders: metrics.completedOrders,
      issueOrders: metrics.issueOrders,
      requiredCompletedOrders: metrics.requiredCompletedOrders,
      maxIssueOrders: metrics.maxIssueOrders,
      appliedAt: new Date(),
    });

    const nextAccess = await getSellerAuctionAccess(req.user._id, metrics);
    res.status(201).json({ access: nextAccess });
  } catch (error) {
    if (error?.code === 11000) {
      const access = await getSellerAuctionAccess(req.user._id).catch(() => null);
      return res.status(409).json({
        code: 'AUCTION_ACCESS_ALREADY_REQUESTED',
        message: 'Your auction access application is already under review.',
        access,
      });
    }
    console.error('Apply for auction access error:', error);
    res.status(500).json({ message: 'Could not submit auction access application' });
  }
});

// POST /api/auctions - Create auction for a listing
router.post('/', auth, requireAuctionAccess, async (req, res) => {
  try {
    const { listingId, startTime, endTime, reservePrice, currency } = req.body;
    
    if (!listingId || !startTime || !endTime) {
      return res.status(400).json({ message: 'listingId, startTime, and endTime are required' });
    }
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listingId' });
    }
    
    const listing = await Listing.findById(listingId);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    if (listing.status !== 'active') {
      return res.status(400).json({ message: 'Only active listings can be auctioned' });
    }
    
    // Only seller can create auction for their listing
    if (String(listing.seller) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only seller can create auction for their listing' });
    }
    
    // Validate times. Invalid date strings yield NaN, and NaN comparisons are
    // always false, so parse explicitly before comparing.
    const parsedStart = new Date(startTime);
    const parsedEnd = new Date(endTime);
    if (Number.isNaN(parsedStart.getTime()) || Number.isNaN(parsedEnd.getTime())) {
      return res.status(400).json({ message: 'startTime and endTime must be valid dates' });
    }
    if (parsedEnd <= parsedStart) {
      return res.status(400).json({ message: 'end time must be after start time' });
    }
    // A window that has already ended is not an auction: the lot was stored
    // `active` while every bid answered "Auction has ended", and the close job
    // could only award nothing.
    if (parsedEnd <= new Date()) {
      return res.status(400).json({ message: 'endTime must be in the future' });
    }
    // A bid authorization is a card hold, and card holds expire after about
    // seven days. Longer auctions could end after the winner's hold is gone,
    // so the automatic charge at close would be impossible.
    if (parsedEnd - parsedStart > 7 * 24 * 60 * 60 * 1000) {
      return res.status(400).json({ message: 'Auctions can run for at most 7 days so every winning bid can be charged automatically' });
    }

    // A malformed reserve used to reach Mongoose, turning a client error into
    // a 500; a negative reserve would seed a negative currentBid.
    let normalizedReserve = listing.price;
    let reserveSupplied = false;
    if (reservePrice !== undefined && reservePrice !== null && reservePrice !== '') {
      const parsedReserve = Number(reservePrice);
      if (!Number.isFinite(parsedReserve) || parsedReserve < 0) {
        return res.status(400).json({ message: 'reservePrice must be a non-negative number' });
      }
      normalizedReserve = parsedReserve;
      reserveSupplied = true;
    }

    // The bid step is expressed in the auction's currency (¥100, €5, $1).
    let minBidIncrement = 1;
    if (req.body.minBidIncrement !== undefined && req.body.minBidIncrement !== null
      && req.body.minBidIncrement !== '') {
      const parsedIncrement = Number(req.body.minBidIncrement);
      if (!Number.isFinite(parsedIncrement) || parsedIncrement <= 0) {
        return res.status(400).json({ message: 'minBidIncrement must be a positive number' });
      }
      minBidIncrement = parsedIncrement;
    }

    const listingCurrency = (listing.currency || 'USD').toUpperCase();
    const auctionCurrency = (currency || listingCurrency).toUpperCase();
    if (!Object.prototype.hasOwnProperty.call(currencies, auctionCurrency)) {
      return res.status(400).json({ message: 'Unsupported currency' });
    }
    // The starting bid and reserve default to the listing's price, so the
    // auction must be denominated in the same currency: allowing a second one
    // silently changed what the same number meant, and the winner's order was
    // minted in the auction currency while notifications quoted the listing's.
    if (auctionCurrency !== listingCurrency) {
      return res.status(400).json({
        message: 'Auction currency must match the listing currency',
      });
    }

    // A reserve and a bid step are money in this currency: ¥2500.5 and €5.005
    // cannot be bid or paid, so they are rejected at the boundary.
    if (reserveSupplied && !hasValidPrecision(normalizedReserve, auctionCurrency)) {
      return res.status(400).json({
        message: `reservePrice must fit the auction currency (${auctionCurrency})`,
      });
    }
    if (!hasValidPrecision(minBidIncrement, auctionCurrency)) {
      return res.status(400).json({
        message: `minBidIncrement must fit the auction currency (${auctionCurrency})`,
      });
    }
    
    // Only a live, in-stock listing can be auctioned. Without this check a
    // seller could auction an item that is already sold, and closing that
    // auction would mint a second order for merchandise that is gone.
    if (listing.status !== 'active' || listing.sold || listing.available === false
      || (listing.quantity !== undefined && Number(listing.quantity) <= 0)) {
      return res.status(400).json({ message: 'Listing is not available for auction' });
    }

    // Only an auction that is still live blocks a new one: a cancelled or
    // closed auction must not permanently prevent re-listing the item. The
    // model keeps a unique index on `listing`, so a finished auction record is
    // reset in place instead of inserting a second document.
    const existingAuction = await Auction.findOne({ listing: listingId });
    const nextStatus = parsedStart <= new Date() ? 'active' : 'scheduled';
    if (existingAuction) {
      if (!['cancelled', 'closed'].includes(existingAuction.status)) {
        return res.status(400).json({ message: 'Auction already exists for this listing' });
      }

      // Re-listing resets the bids, so any card hold the previous run left
      // `authorized` (a provider hiccup during close) no longer belongs to a
      // bid. The release-retry job only looks at closed auctions, so once this
      // auction is active again nothing would ever free that money.
      const leftoverHolds = await AuctionBidAuthorization.find({
        auction: existingAuction._id,
        status: 'authorized',
      });
      for (const leftover of leftoverHolds) {
        try {
          await releaseAuthorization(leftover.paymentIntentId);
        } catch (releaseError) {
          // Still held at the provider: leave it `authorized` so a retry can
          // still free it instead of labelling a live hold as released.
          console.error('Leftover auction hold release failed:', releaseError.message);
          continue;
        }
        await AuctionBidAuthorization.updateOne(
          { _id: leftover._id, status: 'authorized' },
          { $set: { status: 'released', releasedAt: new Date() } },
        );
      }

      existingAuction.set({
        seller: req.user._id,
        startTime: parsedStart,
        endTime: parsedEnd,
        reservePrice: normalizedReserve,
        currency: auctionCurrency,
        currentBid: normalizedReserve,
        minBidIncrement,
        status: nextStatus,
        bids: [],
        winner: undefined,
        winningBid: 0,
        winningCurrency: auctionCurrency,
        closeFinalized: false,
        streamInfo: undefined,
      });
      // A lease and a retry stamp belong to the PREVIOUS run. Left behind by a
      // close that crashed, the lease made the fresh auction answer "close is
      // already being processed" for up to two minutes and the retry stamp
      // suppressed its first automatic charge.
      existingAuction.closeLease = undefined;
      existingAuction.chargeRetriedAt = undefined;
      await existingAuction.save();
      return res.status(201).json({ auction: existingAuction });
    }
    
    const auction = await Auction.create({
      listing: listingId,
      seller: req.user._id,
      startTime,
      endTime,
      reservePrice: normalizedReserve,
      currency: auctionCurrency,
      currentBid: normalizedReserve,
      minBidIncrement,
      status: parsedStart <= new Date() ? 'active' : 'scheduled',
    });
    
    res.status(201).json({ auction });
  } catch (error) {
    console.error('Create auction error:', error);
    res.status(500).json({ message: 'Failed to create auction' });
  }
});

// GET /api/auctions - List auctions (optional auth for ?mine=true) with optional filtering
// GET /api/auctions - List auctions
//
// Auctions are denominated in their listing's currency, so price ordering and
// price filters must compare USD values: rank-by-raw-number put a €50 (=$54)
// lot above a $60 one and buried a ¥15,000 (=$100) lot. `sort` accepts
// ending|newest|price_asc|price_desc and `minPrice`/`maxPrice` are USD values;
// unknown values fall back to the previous end-time order.
router.get('/', optionalAuth, async (req, res) => {
  try {
    const { status, mine } = req.query;
    // `status` is client input handed straight to Mongo. An operator object
    // (`?status[$ne]=closed`) replaced the filter entirely, and an unknown value
    // silently returned an empty list instead of saying the filter is wrong.
    const AUCTION_STATUSES = ['scheduled', 'active', 'closed', 'cancelled'];
    if (status !== undefined && (typeof status !== 'string' || !AUCTION_STATUSES.includes(status))) {
      return res.status(400).json({ message: `status must be one of ${AUCTION_STATUSES.join(', ')}` });
    }
    // Clamp page size to the platform max (50) and skip to a non-negative int:
    // an unbounded ?limit pulls the whole collection (resource exhaustion).
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));
    const skip = Math.max(0, asNumber(req.query.skip, 0) || 0);
    
    const query = {};
    if (status) query.status = status;
    if (mine === 'true') {
      if (!req.user?._id) return res.status(401).json({ message: 'Not authorized' });
      query.seller = req.user._id;
    }

    const SORTS = {
      ending: { endTime: 1, _id: 1 },
      newest: { createdAt: -1, _id: 1 },
      price_asc: { priceUsd: 1, endTime: 1, _id: 1 },
      price_desc: { priceUsd: -1, endTime: 1, _id: 1 },
    };
    const sortKey = String(req.query.sort || 'ending');
    const sortSpec = SORTS[sortKey] || SORTS.ending;

    const minPriceUsd = asNumber(req.query.minPrice, NaN);
    const maxPriceUsd = asNumber(req.query.maxPrice, NaN);
    const priceFilter = {};
    if (Number.isFinite(minPriceUsd) && minPriceUsd >= 0) priceFilter.$gte = minPriceUsd;
    if (Number.isFinite(maxPriceUsd) && maxPriceUsd >= 0) priceFilter.$lte = maxPriceUsd;

    // Rates are quoted per USD, so USD value = amount / rate. Unknown codes
    // fall back to 1 exactly like the rest of the money layer.
    const rateBranches = Object.entries(currencies).map(([code, meta]) => ({
      case: { $eq: ['$priceCurrency', code] },
      then: meta.rate || 1,
    }));

    const pipeline = [
      { $match: query },
      {
        $lookup: {
          from: 'listings',
          localField: 'listing',
          foreignField: '_id',
          as: 'listingDoc',
        },
      },
      { $unwind: { path: '$listingDoc', preserveNullAndEmptyArrays: true } },
      {
        $addFields: {
          priceCurrency: {
            $toUpper: { $ifNull: ['$currency', { $ifNull: ['$listingDoc.currency', 'USD'] }] },
          },
          // The highest bid is the price once bidding starts; before that the
          // listing's asking price is the lot's value.
          effectivePrice: {
            $cond: [
              { $gt: [{ $ifNull: ['$currentBid', 0] }, 0] },
              '$currentBid',
              { $ifNull: ['$listingDoc.price', 0] },
            ],
          },
        },
      },
      {
        $addFields: {
          priceUsd: {
            $round: [
              { $divide: ['$effectivePrice', { $switch: { branches: rateBranches, default: 1 } }] },
              2,
            ],
          },
        },
      },
    ];
    if (Object.keys(priceFilter).length > 0) pipeline.push({ $match: { priceUsd: priceFilter } });
    pipeline.push(
      { $sort: sortSpec },
      { $skip: skip },
      { $limit: limit },
      { $project: { _id: 1, priceUsd: 1 } },
    );

    const ordered = await Auction.aggregate(pipeline);
    const orderedIds = ordered.map((row) => row._id);
    const docs = await Auction.find({ _id: { $in: orderedIds } })
      .populate('listing', 'title price currency images')
      .populate('seller', 'name');
    const byId = new Map(docs.map((doc) => [String(doc._id), doc]));

    const auctions = ordered
      .map((row) => {
        const doc = byId.get(String(row._id));
        if (!doc) return null;
        return { ...sanitizeAuction(doc), priceUsd: row.priceUsd };
      })
      .filter(Boolean);

    res.json({
      auctions,
      reportingCurrency: 'USD',
      sort: SORTS[sortKey] ? sortKey : 'ending',
    });
  } catch (error) {
    console.error('Get auctions error:', error);
    res.status(500).json({ message: 'Failed to fetch auctions' });
  }
});

// GET /api/auctions/:id - Get single auction details
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const auction = await Auction.findById(req.params.id)
      .populate('listing', 'title price currency images description')
      .populate('seller', 'name')
      .populate('bids.bidder', 'name');
    
    if (!auction) {
      return res.status(404).json({ message: 'Auction not found' });
    }

    // The winner needs to know there is an unpaid win to settle. Only the
    // winner (or seller/admin reviewing) receives the payment summary.
    let pendingPayment = null;
    if (req.user) {
      const isWinner = Boolean(auction.winner) && String(auction.winner) === String(req.user._id);
      // The win belongs to whoever the order was written for. Matching only on
      // `auction.winner` hid the payment summary whenever the winner field was
      // not the field that got persisted first, leaving the buyer on a page with
      // no way to pay for an order that already existed.
      const txn = await Transaction.findOne(
        isWinner ? { auction: auction._id } : { auction: auction._id, buyer: req.user._id },
      )
        .select('status currency itemPrice paymentBreakdown paymentIntentId')
        .lean();
      if (txn) {
        // A refunded or cancelled win is not "paid": the buyer was told they
        // still owed money (or that an order they no longer own was settled).
        const moneyReturned = ['refunded', 'cancelled', 'canceled'].includes(String(txn.status));
        pendingPayment = {
          transactionId: txn._id,
          amount: txn.paymentBreakdown?.totalPaid ?? txn.itemPrice ?? 0,
          currency: (txn.currency || auction.currency || 'USD').toUpperCase(),
          paid: !moneyReturned && (Boolean(txn.paymentBreakdown?.paymentIntentId) || txn.status !== 'pending'),
          status: txn.status,
        };
      }
    }
    
    res.json({ auction: sanitizeAuction(auction), pendingPayment });
  } catch (error) {
    console.error('Get auction error:', error);
    res.status(500).json({ message: 'Failed to fetch auction' });
  }
});

// POST /api/auctions/:id/bids - Place bid on auction
// POST /api/auctions/:id/bid-intent - Authorize a card for a bid
//
// A bid is binding: before the bid is accepted the bidder must hold the full
// amount they would owe on a win — the bid, the shipping label the platform
// buys, and buyer protection. This endpoint quotes that total and creates a
// manual-capture Stripe authorization (USD, like every Stripe intent) for it.
router.post('/:id/bid-intent', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid auction id' });
    }
    const { amount, currency, shippingAddress } = req.body || {};
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ message: 'Valid bid amount is required' });
    }

    const auction = await Auction.findById(req.params.id).populate('listing').populate('seller');
    if (!auction) return res.status(404).json({ message: 'Auction not found' });
    await openScheduledAuctionIfStarted(auction);
    if (String(auction.seller._id || auction.seller) === String(req.user._id)) {
      return res.status(403).json({ message: 'Sellers cannot bid on their own auctions' });
    }
    if (auction.status !== 'active') {
      return res.status(400).json({ message: 'Auction is not active' });
    }
    if (new Date() > auction.endTime) {
      return res.status(400).json({ message: 'Auction has ended' });
    }
    // The lot must still be sellable before a card hold is created for it.
    if (!listingIsPurchasable(auction.listing)) {
      return res.status(400).json({
        message: `"${auction.listing?.title || 'This item'}" is no longer available`,
      });
    }

    const auctionCurrency = (auction.currency || 'USD').toUpperCase();
    if (!hasValidPrecision(numericAmount, auctionCurrency)) {
      return res.status(400).json({
        message: `Bid amount must fit the auction currency (${auctionCurrency})`,
      });
    }
    if (currency && String(currency).toUpperCase() !== auctionCurrency) {
      return res.status(400).json({ message: 'Bid currency must match auction currency' });
    }

    const increment = Number(auction.minBidIncrement) > 0
      ? Number(auction.minBidIncrement)
      : minorUnit(auctionCurrency);
    const minBid = Math.round((auction.currentBid + increment) * 1e6) / 1e6;
    if (numericAmount < minBid) {
      return res.status(400).json({
        message: `Bid must be higher than the current bid of ${formatMoney(auction.currentBid, auctionCurrency)} by at least ${formatMoney(increment, auctionCurrency)} (minimum bid ${formatMoney(minBid, auctionCurrency)})`,
      });
    }
    if (auction.currentBid <= auction.reservePrice && numericAmount < auction.reservePrice) {
      return res.status(400).json({
        message: `Bid must meet reserve price of ${formatMoney(auction.reservePrice, auctionCurrency)}`,
      });
    }

    const buyerAddress = shippingAddress || req.user.shippingAddress;
    const addressCheck = validateShipFrom(buyerAddress, { fallbackCountry: req.user.country || 'US' });
    if (!addressCheck.ok) {
      return res.status(400).json({
        code: 'SHIPPING_ADDRESS_INVALID',
        message: addressCheck.errors[0]?.message || 'Enter a valid delivery address before bidding.',
        errors: addressCheck.errors,
      });
    }
    const deliveryAddress = addressCheck.address;

    const listing = auction.listing;
    const seller = auction.seller;
    const sellerCountry = listing?.shipsFrom || seller?.country || 'US';
    const breakdown = calculatePaymentBreakdown(
      numericAmount,
      sellerCountry,
      deliveryAddress.country,
      listing?.weight || 0.5,
      1,
      {
        platformFeePercent: 8,
        freeShipping: Boolean(listing?.shipping?.freeShipping),
      },
    );

    const totalAmount = Math.round(Number(breakdown.buyer.totalPaid) * 100) / 100;
    const amountUsd = toUsdCents(totalAmount, auctionCurrency) / 100;
    if (!(amountUsd > 0)) {
      return res.status(400).json({ message: 'Bid total is invalid' });
    }

    const intent = await authorizePaymentIntent(amountUsd, 'USD', {
      buyerId: String(req.user._id),
      itemIds: String(listing?._id || auction.listing),
      auctionId: String(auction._id),
      paymentKind: 'auction_bid',
      bidAmount: String(numericAmount),
      totalPaid: String(totalAmount),
      bidCurrency: auctionCurrency,
    });

    const authorization = await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: req.user._id,
      paymentIntentId: intent.id,
      bidAmount: numericAmount,
      shippingCost: breakdown.buyer.shippingCost,
      buyerProtectionFee: breakdown.buyer.buyerProtectionFee,
      totalAmount,
      currency: auctionCurrency,
      shippingAddress: deliveryAddress,
    });

    // A higher bid replaces the previous hold; leaving old holds open would
    // freeze several times the bidder's money.
    const previous = await AuctionBidAuthorization.find({
      auction: auction._id,
      bidder: req.user._id,
      status: 'authorized',
      _id: { $ne: authorization._id },
    });
    for (const stale of previous) {
      try {
        await releaseAuthorization(stale.paymentIntentId);
      } catch (releaseError) {
        // The provider did NOT free this hold. Recording it as released hid a
        // still-live authorization from the release-retry job (which only looks
        // at `authorized` rows), so the bidder's money stayed frozen until their
        // bank dropped it. Leave it authorized so a retry can still free it.
        console.error('Previous bid authorization release failed:', releaseError.message);
        continue;
      }
      stale.status = 'released';
      stale.releasedAt = new Date();
      await stale.save();
    }

    return res.json({
      paymentIntentId: intent.id,
      clientSecret: intent.client_secret,
      status: intent.status,
      currency: auctionCurrency,
      amount: totalAmount,
      amountUsd,
      breakdown: {
        itemAmount: numericAmount,
        shippingCost: breakdown.buyer.shippingCost,
        buyerProtectionFee: breakdown.buyer.buyerProtectionFee,
        totalPaid: totalAmount,
        // Auctions use the flat 8% seller fee the close path charges; the
        // country commission table's min/max floor would quote a different
        // fee for very small lots.
        platformFee: Math.round(numericAmount * 8) / 100,
        platformFeePercent: 8,
        sellerEarnings: Math.round((numericAmount - Math.round(numericAmount * 8) / 100) * 100) / 100,
      },
      shippingAddress: deliveryAddress,
      consent: 'Bids are binding. Your card is authorized now for the bid, shipping and buyer protection shown above, and if you win it is charged automatically when the auction ends. You cannot cancel or retract a bid or a won order.',
    });
  } catch (error) {
    console.error('Auction bid authorization error:', error);
    return res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not authorize this bid' });
  }
});

router.post('/:id/bids', auth, async (req, res) => {
  try {
    const { amount, currency, paymentIntentId, consent, shippingAddress } = req.body;
    const auctionId = req.params.id;

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ message: 'Valid bid amount is required' });
    }

    const auction = await Auction.findById(auctionId);
    if (!auction) {
      return res.status(404).json({ message: 'Auction not found' });
    }
    // A lot whose start time has passed is open, even if the stored status was
    // still `scheduled` (nothing flips it on a timer).
    await openScheduledAuctionIfStarted(auction);

    if (String(auction.seller) === String(req.user._id)) {
      return res.status(403).json({ message: 'Sellers cannot bid on their own auctions' });
    }
    if (auction.status !== 'active') {
      return res.status(400).json({ message: 'Auction is not active' });
    }
    if (new Date() > auction.endTime) {
      return res.status(400).json({ message: 'Auction has ended' });
    }
    // The lot must still be sellable before a card hold is created for it.
    const bidListing = await Listing.findById(auction.listing).select('title status sold available quantity');
    if (!listingIsPurchasable(bidListing)) {
      return res.status(400).json({
        message: `"${bidListing?.title || 'This item'}" is no longer available`,
      });
    }

    const auctionCurrency = (auction.currency || 'USD').toUpperCase();
    if (!hasValidPrecision(numericAmount, auctionCurrency)) {
      return res.status(400).json({
        message: `Bid amount must fit the auction currency (${auctionCurrency})`,
      });
    }
    const bidCurrency = currency || auctionCurrency;
    if (currency && String(currency).toUpperCase() !== auctionCurrency) {
      return res.status(400).json({ message: 'Bid currency must match auction currency' });
    }

    // Amount checks run before the card/consent gates so a stale amount is
    // answered as a stale amount, never as a consent error.
    const increment = Number(auction.minBidIncrement) > 0
      ? Number(auction.minBidIncrement)
      : minorUnit(auctionCurrency);
    const minBid = Math.round((auction.currentBid + increment) * 1e6) / 1e6;
    if (numericAmount < minBid) {
      return res.status(400).json({
        code: 'BID_AUTHORIZATION_STALE',
        message: `Bid must be higher than the current bid of ${formatMoney(auction.currentBid, auctionCurrency)} by at least ${formatMoney(increment, auctionCurrency)} (minimum bid ${formatMoney(minBid, auctionCurrency)})`,
      });
    }
    if (auction.currentBid <= auction.reservePrice && numericAmount < auction.reservePrice) {
      return res.status(400).json({
        message: `Bid must meet reserve price of ${formatMoney(auction.reservePrice, auctionCurrency)}`,
      });
    }

    if (consent !== true) {
      return res.status(400).json({
        code: 'BID_CONSENT_REQUIRED',
        message: 'Bids are binding. Confirm that you understand the bid and a won auction cannot be cancelled before bidding.',
      });
    }

    if (!paymentIntentId) {
      return res.status(402).json({
        code: 'BID_AUTHORIZATION_REQUIRED',
        message: 'Authorize your card for the bid total before bidding.',
      });
    }

    const authorization = await AuctionBidAuthorization.findOne({
      auction: auction._id,
      bidder: req.user._id,
      paymentIntentId: String(paymentIntentId),
      status: 'authorized',
    });
    if (!authorization) {
      return res.status(402).json({
        code: 'BID_AUTHORIZATION_REQUIRED',
        message: 'Authorize your card for this bid before bidding. The authorization was not found or has expired.',
      });
    }
    if (Math.abs(Number(authorization.bidAmount) - numericAmount) > 1e-6) {
      return res.status(409).json({
        code: 'BID_AUTHORIZATION_MISMATCH',
        message: 'The card authorization does not match this bid amount. Authorize the new amount before bidding.',
      });
    }

    let intent = null;
    try {
      intent = await findPaymentIntent(paymentIntentId);
    } catch (intentError) {
      intent = null;
    }
    if (!intent || !['requires_capture', 'succeeded'].includes(intent.status)) {
      return res.status(402).json({
        code: 'BID_AUTHORIZATION_INCOMPLETE',
        message: 'Confirm the card authorization before placing this bid.',
      });
    }
    if (intent.metadata?.auctionId && String(intent.metadata.auctionId) !== String(auction._id)) {
      return res.status(400).json({ message: 'This card authorization belongs to another auction.' });
    }
    const amountCheck = verifyIntentAmount(intent, toUsdCents(authorization.totalAmount, auctionCurrency));
    if (!amountCheck.ok) {
      return res.status(409).json({ code: 'BID_AUTHORIZATION_MISMATCH', message: amountCheck.reason });
    }

    const bid = {
      bidder: req.user._id,
      amount: numericAmount,
      currency: bidCurrency,
      paymentIntentId: authorization.paymentIntentId,
      authorizationTotal: authorization.totalAmount,
      shippingCost: authorization.shippingCost,
      buyerProtectionFee: authorization.buyerProtectionFee,
      timestamp: new Date(),
    };
    const updatedAuction = await Auction.findOneAndUpdate(
      {
        _id: auction._id,
        status: 'active',
        endTime: { $gt: new Date() },
        currentBid: { $lt: numericAmount },
        // THE INCREMENT IS PART OF THE CLAIM, not only of the read-time check.
        // Two bidders who both read currentBid=100 (increment 5) each pass
        // ">= 105"; the winner's 105 lands first and the loser's 106.01 is
        // still greater than 105, so a plain "higher than current" filter
        // accepted it — advancing the ladder by 1 instead of 5 while demoting
        // the real leader below the minimum. Compare against the CURRENT row.
        // The 1e-6 tolerance matches the read-time check (and utils/money):
        // 0.2 + 0.1 is 0.30000000000000004 in double math, and a raw compare
        // would reject the legal 0.3 minimum bid the route just accepted.
        $expr: {
          $lte: [
            { $add: [{ $ifNull: ['$currentBid', 0] }, increment, -1e-6] },
            numericAmount,
          ],
        },
      },
      {
        $push: { bids: bid },
        $set: { currentBid: numericAmount },
      },
      { new: true, runValidators: true },
    );
    if (!updatedAuction) {
      // This bid lost the race, so release the hold it created immediately
      // instead of freezing the bidder's card until the auction ends.
      let holdFreed = true;
      try {
        await releaseAuthorization(authorization.paymentIntentId);
      } catch (releaseError) {
        // The losing bid must not keep a live hold, but a failed release cannot
        // be recorded as a success: the retry job frees rows that are still
        // `authorized`, and nothing else would ever free this one.
        holdFreed = false;
        console.error('Superseded bid authorization release failed:', releaseError.message);
      }
      if (holdFreed) {
        authorization.status = 'released';
        authorization.releasedAt = new Date();
        await authorization.save();
      }
      return res.status(409).json({ message: 'Auction bid was superseded. Please submit a higher bid.' });
    }

    const staleHolds = await AuctionBidAuthorization.find({
      auction: auction._id,
      bidder: req.user._id,
      status: 'authorized',
      _id: { $ne: authorization._id },
    });
    for (const stale of staleHolds) {
      try {
        await releaseAuthorization(stale.paymentIntentId);
      } catch (releaseError) {
        // Still held at the provider: keep it retryable instead of hiding it
        // behind a 'released' label (the retry job only reads 'authorized').
        console.error('Previous bid authorization release failed:', releaseError.message);
        continue;
      }
      stale.status = 'released';
      stale.releasedAt = new Date();
      await stale.save();
    }

    // Atomic prepend: reading the seller, unshifting and save()ing threw a
    // VersionError whenever the account was written at the same moment, and the
    // bid then arrived with the seller never being told.
    try {
      await User.updateOne(
        { _id: auction.seller },
        {
          $push: {
            notifications: {
              $each: [{
                type: 'sale',
                listing: auction.listing,
                message: `New bid of ${formatMoney(numericAmount, bidCurrency)} placed on your auction!`,
              }],
              $position: 0,
            },
          },
        },
      );
    } catch (notifErr) {
      console.error('Failed to notify seller of bid:', notifErr.message);
    }

    const populatedAuction = await Auction.findById(updatedAuction._id).populate('bids.bidder', 'name');

    res.json({
      auction: sanitizeAuction(populatedAuction),
      authorization: {
        paymentIntentId: authorization.paymentIntentId,
        totalAmount: authorization.totalAmount,
        shippingCost: authorization.shippingCost,
        buyerProtectionFee: authorization.buyerProtectionFee,
        currency: auctionCurrency,
      },
    });
  } catch (error) {
    console.error('Place bid error:', error);
    res.status(500).json({ message: 'Failed to place bid' });
  }
});

// POST /api/auctions/:id/close - Close expired auction (seller/admin only)
// (Implemented below with server-side order creation for the winner)

// POST /api/auctions/:id/stream/start - Start live stream (seller only)
router.post('/:id/stream/start', auth, async (req, res) => {
  try {
    const auction = await Auction.findById(req.params.id);
    if (!auction) {
      return res.status(404).json({ message: 'Auction not found' });
    }
    
    // Only seller can start stream
    if (String(auction.seller) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only seller can start stream' });
    }
    
    // Check auction is active
    if (auction.status !== 'active') {
      return res.status(400).json({ message: 'Auction is not active' });
    }
    // Status stays 'active' until the close job runs, so an ended auction would
    // otherwise advertise a live stream for a lot nobody can bid on.
    if (new Date() >= new Date(auction.endTime)) {
      return res.status(400).json({ message: 'Auction has ended' });
    }
    
    const { streamId } = req.body || {};
    if (streamId !== undefined && streamId !== null
      && (typeof streamId !== 'string' || !streamId.trim() || streamId.trim().length > 100)) {
      return res.status(400).json({ message: 'streamId must be a non-empty string of at most 100 characters' });
    }
    const resolvedStreamId = (typeof streamId === 'string' && streamId.trim())
      ? streamId.trim()
      : `auction-${auction._id}-${Date.now()}`;
    // One live stream id must map to one auction: sharing it routed viewers to
    // whichever auction happened to answer first.
    const liveElsewhere = await Auction.findOne({
      _id: { $ne: auction._id },
      'streamInfo.streamId': resolvedStreamId,
      'streamInfo.isLive': true,
    }).select('_id').lean();
    if (liveElsewhere) {
      return res.status(409).json({ message: 'That stream is already live on another auction' });
    }
    
    // Store stream info for viewers to connect via WebRTC signaling
    auction.streamInfo = {
      streamId: resolvedStreamId,
      sellerId: req.user._id,
      startedAt: new Date(),
      isLive: true,
      viewerCount: 0,
    };
    
    await auction.save();
    
    // In production, you would:
    // 1. Notify connected viewers via WebSocket
    // 2. Initialize SFU/media server session
    // 3. Return ICE servers and signaling info
    
    res.json({ 
      streamInfo: auction.streamInfo,
      // Signaling server info for WebRTC
      signaling: {
        // In production, return your media server connection details
        // e.g., mediasoup router, LiveKit room, etc.
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
        ],
      },
    });
  } catch (error) {
    console.error('Start stream error:', error);
    res.status(500).json({ message: 'Failed to start stream' });
  }
});


// DELETE /api/auctions/:id - Cancel auction (seller only, before end time)
router.delete('/:id', auth, async (req, res) => {
  try {
    const auction = await Auction.findById(req.params.id);
    if (!auction) {
      return res.status(404).json({ message: 'Auction not found' });
    }

    if (String(auction.seller) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only seller can cancel auction' });
    }

    if (['closed', 'cancelled'].includes(auction.status)) {
      return res.status(400).json({ message: 'Auction is already closed' });
    }

    if (auction.bids && auction.bids.length > 0) {
      return res.status(400).json({ message: 'Cannot cancel auction with bids. Close it instead.' });
    }

    auction.status = 'cancelled';
    // A cancelled auction cannot be watched: leaving the stream "live" kept
    // serving viewers a stream for a lot that can never be sold.
    if (auction.streamInfo) {
      auction.streamInfo.isLive = false;
      auction.streamInfo.endedAt = new Date();
    }
    await auction.save();

    // A cancelled auction can never produce a winner, so the card holds its
    // bid-intents created must be released now. The release-retry job only
    // inspects closed auctions, so anything left `authorized` here kept the
    // bidder's money frozen until their bank dropped the hold.
    const openHolds = await AuctionBidAuthorization.find({
      auction: auction._id,
      status: 'authorized',
    });
    for (const hold of openHolds) {
      try {
        await releaseAuthorization(hold.paymentIntentId);
      } catch (releaseError) {
        // Still held at the provider: leave it `authorized` so a retry can
        // free it instead of labelling a live hold as released.
        console.error('Cancelled auction hold release failed:', releaseError.message);
        continue;
      }
      await AuctionBidAuthorization.updateOne(
        { _id: hold._id, status: 'authorized' },
        { $set: { status: 'released', releasedAt: new Date() } },
      );
    }

    res.json({ message: 'Auction cancelled', auction: sanitizeAuction(auction) });
  } catch (error) {
    console.error('Cancel auction error:', error);
    res.status(500).json({ message: 'Failed to cancel auction' });
  }
});

// POST /api/auctions/:id/stream/stop - Stop live stream (seller only)
router.post('/:id/stream/stop', auth, async (req, res) => {
  try {
    const auction = await Auction.findById(req.params.id);
    if (!auction) {
      return res.status(404).json({ message: 'Auction not found' });
    }
    
    // Only seller can stop stream
    if (String(auction.seller) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only seller can stop stream' });
    }
    
    if (auction.streamInfo) {
      auction.streamInfo.isLive = false;
      auction.streamInfo.endedAt = new Date();
      await auction.save();
    }
    
    // In production, notify viewers via WebSocket to disconnect
    
    res.json({ message: 'Stream stopped', streamInfo: auction.streamInfo });
  } catch (error) {
    console.error('Stop stream error:', error);
    res.status(500).json({ message: 'Failed to stop stream' });
  }
});

// GET /api/auctions/:id/stream - Get stream info for viewers
router.get('/:id/stream', optionalAuth, async (req, res) => {
  try {
    const auction = await Auction.findById(req.params.id);
    if (!auction) {
      return res.status(404).json({ message: 'Auction not found' });
    }
    
    if (!auction.streamInfo || !auction.streamInfo.isLive) {
      return res.status(404).json({ message: 'No active stream' });
    }
    
    // A poll is not a new viewer: count each viewer once per 10 minutes. The
    // old increment-per-request made a single tab polling every few seconds
    // report thousands of viewers. The presence list is bounded so it cannot
    // grow without limit.
    const suppliedId = req.get('x-viewer-id') || (req.user?._id ? String(req.user._id) : '');
    const viewerKey = suppliedId
      ? `id:${suppliedId}`
      : `anon:${crypto.createHash('sha1')
        .update(`${req.ip || ''}|${req.get('user-agent') || ''}`)
        .digest('hex').slice(0, 16)}`;
    const seenAfter = new Date(Date.now() - 10 * 60 * 1000);
    const counted = await Auction.findOneAndUpdate(
      {
        _id: auction._id,
        streamViewers: { $not: { $elemMatch: { key: viewerKey, seenAt: { $gt: seenAfter } } } },
      },
      {
        $inc: { 'streamInfo.viewerCount': 1 },
        $push: {
          streamViewers: {
            $each: [{ key: viewerKey, seenAt: new Date() }],
            $slice: -500,
          },
        },
      },
      { new: true },
    );
    const fresh = counted || await Auction.findById(auction._id);
    
    res.json({ 
      streamInfo: fresh.streamInfo,
      signaling: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
        ],
      },
    });
  } catch (error) {
    console.error('Get stream error:', error);
    res.status(500).json({ message: 'Failed to get stream info' });
  }
});

// POST /api/auctions/:id/close - Close expired auction with order creation (seller/admin only)
//
// Winner selection, order creation and the automatic card capture live in
// services/auctionSettlement.js so the settlement cron runs exactly the same
// code when nobody presses close.
router.post('/:id/close', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid auction id' });
    }
    const auction = await Auction.findById(req.params.id).select('seller');
    if (!auction) {
      return res.status(404).json({ message: 'Auction not found' });
    }
    const user = await User.findById(req.user._id);
    if (String(auction.seller) !== String(req.user._id) && user?.role !== 'admin') {
      return res.status(403).json({ message: 'Only seller or admin can close auction' });
    }

    const result = await finalizeAuction(req.params.id);
    if (!result.transaction) {
      return res.json({
        auction: sanitizeAuction(result.auction),
        message: `Auction closed without a winner (${result.noWinnerReason})`,
      });
    }
    return res.json({
      auction: sanitizeAuction(result.auction),
      transaction: {
        _id: result.transaction._id,
        amount: result.transaction.itemPrice,
        platformFee: result.transaction.paymentBreakdown.platformFee,
        sellerEarnings: result.transaction.paymentBreakdown.sellerEarnings,
        shippingCost: result.transaction.paymentBreakdown.shippingCost,
        totalPaid: result.transaction.paymentBreakdown.totalPaid,
        status: result.transaction.status,
      },
      paymentError: result.paymentError,
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message, code: error.code });
    console.error('Close auction error:', error);
    return res.status(500).json({ message: 'Failed to close auction' });
  }
});


// POST /api/auctions/:id/payment-intent - Winner authorizes the winning bid
//
// The winner doesn't pay at the moment the gavel falls; the close endpoint
// mints an unpaid transaction. This endpoint creates the platform charge (USD,
// like every Stripe intent) for the transaction's own currency amount, so an
// Italian auction is charged the euro total converted to dollars, not the euro
// number as dollars.
router.post('/:id/payment-intent', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid auction id' });
    }
    const auction = await Auction.findById(req.params.id);
    if (!auction) return res.status(404).json({ message: 'Auction not found' });
    if (auction.status !== 'closed') {
      return res.status(400).json({ message: 'Auction has not closed yet' });
    }
    if (!auction.winner || String(auction.winner) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only the winner can pay for this auction' });
    }

    const transaction = await Transaction.findOne({ auction: auction._id });
    if (!transaction) {
      return res.status(409).json({ message: 'Winner order is still being prepared. Try again in a moment.' });
    }
    if (transaction.paymentBreakdown?.paymentIntentId || transaction.status !== 'pending') {
      return res.status(400).json({ message: 'This auction is already paid' });
    }

    const currency = (transaction.currency || auction.currency || 'USD').toUpperCase();

    // Auctions settled before shipping joined the winner total have a pending
    // transaction with no shipping and no buyer-protection fee. Re-quote it so
    // the retry cannot collect only the bid and leave the seller's earnings
    // below the label the platform is about to buy.
    if (!transaction.paymentBreakdown?.shippingCost && !transaction.paymentBreakdown?.buyerProtectionFee) {
      const [listing, buyer, seller] = await Promise.all([
        Listing.findById(transaction.listing),
        User.findById(transaction.buyer).select('country shippingAddress'),
        User.findById(transaction.seller).select('country'),
      ]);
      if (listing) {
        const quote = calculatePaymentBreakdown(
          Number(transaction.itemPrice),
          listing.shipsFrom || seller?.country || 'US',
          buyer?.shippingAddress?.country || buyer?.country || 'US',
          listing.weight || 0.5,
          1,
          { platformFeePercent: 8, freeShipping: Boolean(listing.shipping?.freeShipping) },
        );
        // ONE guarded update, not a document save: save() threw a VersionError
        // (500) whenever the order was being written elsewhere, so the winner
        // could not start paying at all.
        const requoted = {
          ...(transaction.paymentBreakdown?.toObject ? transaction.paymentBreakdown.toObject() : transaction.paymentBreakdown || {}),
          subtotal: transaction.itemPrice,
          shippingCost: quote.buyer.shippingCost,
          buyerProtectionFee: quote.buyer.buyerProtectionFee,
          totalPaid: quote.buyer.totalPaid,
          platformFee: quote.seller.platformFee,
          platformFeePercent: 8,
          sellerEarnings: quote.seller.sellerEarnings,
        };
        await Transaction.updateOne(
          { _id: transaction._id },
          { $set: { paymentBreakdown: requoted } },
        );
        transaction.paymentBreakdown = requoted;
      }
    }

    const totalPaid = Number(transaction.paymentBreakdown?.totalPaid ?? transaction.itemPrice ?? 0);
    if (!(totalPaid > 0)) {
      return res.status(400).json({ message: 'Auction amount is invalid' });
    }
    const amountUsd = toUsdCents(totalPaid, currency) / 100;

    const intent = await authorizePaymentIntent(amountUsd, 'USD', {
      buyerId: String(req.user._id),
      itemIds: String(auction.listing),
      auctionId: String(auction._id),
      paymentKind: 'auction',
    });

    return res.json({
      paymentIntentId: intent.id,
      clientSecret: intent.client_secret,
      amount: totalPaid,
      currency,
      amountUsd,
      status: intent.status,
    });
  } catch (error) {
    console.error('Auction payment-intent error:', error);
    const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 500;
    return res.status(status).json({ message: error.statusCode ? error.message : 'Could not start auction payment' });
  }
});

// POST /api/auctions/:id/pay - Capture the winning bid and open the order
//
// Automatic settlement at close normally does this. This endpoint is the
// retry path when the automatic charge failed (expired hold, card declined,
// carrier outage); it uses the same authorization that made the bid binding.
router.post('/:id/pay', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid auction id' });
    }
    const { paymentIntentId, shippingAddress } = req.body || {};

    const auction = await Auction.findById(req.params.id);
    if (!auction) return res.status(404).json({ message: 'Auction not found' });
    if (auction.status !== 'closed') {
      return res.status(400).json({ message: 'Auction has not closed yet' });
    }
    if (!auction.winner || String(auction.winner) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only the winner can pay for this auction' });
    }

    const transaction = await Transaction.findOne({ auction: auction._id });
    if (!transaction) {
      return res.status(409).json({ message: 'Winner order is still being prepared. Try again in a moment.' });
    }
    if (transaction.paymentBreakdown?.paymentIntentId || transaction.status !== 'pending') {
      const existingOrder = await Order.findOne({ 'items.transaction': transaction._id });
      return res.json({ message: 'Auction already paid', transaction, order: existingOrder, alreadyPaid: true });
    }

    const winningBid = [...auction.bids].reverse().find(
      (bid) => String(bid.bidder) === String(auction.winner),
    );
    const intentId = paymentIntentId || winningBid?.paymentIntentId;
    if (!intentId) {
      return res.status(400).json({ message: 'paymentIntentId is required' });
    }

    // The address is handed straight to the carrier: an unvalidated one buys a
    // label the carrier rejects (or writes an order with no deliverable
    // address) after the card has already been charged. The bid flow validates
    // it, so the retry path must too.
    let deliveryAddress = transaction.shippingAddress;
    if (shippingAddress !== undefined && shippingAddress !== null) {
      const addressCheck = validateShipFrom(shippingAddress, {
        fallbackCountry: req.user.country || 'US',
      });
      if (!addressCheck.ok) {
        return res.status(400).json({
          code: 'SHIPPING_ADDRESS_INVALID',
          message: addressCheck.errors[0]?.message || 'Enter a valid delivery address before paying.',
          errors: addressCheck.errors,
        });
      }
      deliveryAddress = addressCheck.address;
    }

    const result = await collectAuctionPayment({
      auction,
      transaction,
      paymentIntentId: intentId,
      shippingAddress: deliveryAddress,
      buyerId: req.user._id,
    });
    return res.json({ message: 'Auction paid', transaction: result.transaction, order: result.order });
  } catch (error) {
    console.error('Auction payment error:', error);
    return res.status(error.status || 500).json({
      message: error.status ? error.message : 'Could not complete auction payment',
      code: error.code,
      retryable: error.retryable,
    });
  }
});


module.exports = router;
