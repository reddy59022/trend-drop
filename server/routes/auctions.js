const express = require('express');
const router = express.Router();
const { auth, optionalAuth } = require('../middleware/auth');
const Auction = require('../models/Auction');
const Listing = require('../models/Listing');
const { isValidObjectId, asNumber } = require('../utils/validators');
const { formatMoney, hasValidPrecision, minorUnit } = require('../utils/money');
const { currencies, toUsdCents } = require('../config/currencies');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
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
      maxAuctionDuration: 30, // days
      minAuctionDuration: 1, // day
      maxImagesPerAuction: 10,
      currency,
    });
  } catch (error) {
    console.error('Auction settings error:', error);
    res.status(500).json({ message: 'Could not load auction settings' });
  }
});

// POST /api/auctions - Create auction for a listing
router.post('/', auth, async (req, res) => {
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
    if (listing.status !== 'active' || listing.sold || listing.available === false) {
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
        return { ...doc.toObject(), priceUsd: row.priceUsd };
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
      const isWinner = auction.winner && String(auction.winner) === String(req.user._id);
      if (isWinner) {
        const txn = await Transaction.findOne({ auction: auction._id })
          .select('status currency itemPrice paymentBreakdown paymentIntentId')
          .lean();
        if (txn) {
          pendingPayment = {
            transactionId: txn._id,
            amount: txn.paymentBreakdown?.totalPaid ?? txn.itemPrice ?? 0,
            currency: (txn.currency || auction.currency || 'USD').toUpperCase(),
            paid: Boolean(txn.paymentBreakdown?.paymentIntentId) || txn.status !== 'pending',
            status: txn.status,
          };
        }
      }
    }
    
    res.json({ auction, pendingPayment });
  } catch (error) {
    console.error('Get auction error:', error);
    res.status(500).json({ message: 'Failed to fetch auction' });
  }
});

// POST /api/auctions/:id/bids - Place bid on auction
router.post('/:id/bids', auth, async (req, res) => {
  try {
    const { amount, currency } = req.body;
    const auctionId = req.params.id;

    // Coerce + validate up front: a non-numeric payload must never reach the
    // comparisons below (JS coercion would let '5' outbid 50, then persist NaN).
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ message: 'Valid bid amount is required' });
    }
    
    const auction = await Auction.findById(auctionId);
    if (!auction) {
      return res.status(404).json({ message: 'Auction not found' });
    }
    
    // Prevent self-bidding: seller cannot bid on their own auction
    if (String(auction.seller) === String(req.user._id)) {
      return res.status(403).json({ message: 'Sellers cannot bid on their own auctions' });
    }
    
    // Check auction is active
    if (auction.status !== 'active') {
      return res.status(400).json({ message: 'Auction is not active' });
    }
    
    // Check auction hasn't ended
    if (new Date() > auction.endTime) {
      return res.status(400).json({ message: 'Auction has ended' });
    }
    
    // A bid is money in the auction's currency: ¥30000.5 is not a bid, and a
    // euro bid cannot have fractions of a cent.
    const auctionCurrency = (auction.currency || 'USD').toUpperCase();
    if (!hasValidPrecision(numericAmount, auctionCurrency)) {
      return res.status(400).json({
        message: `Bid amount must fit the auction currency (${auctionCurrency})`,
      });
    }

    // The step belongs to the auction (¥100, €5, $1), not to a hardcoded 1: a
    // +1 bump on a ¥30000 lot is not a bid advance. Whole-unit currencies can
    // never step by less than one unit.
    const increment = Number(auction.minBidIncrement) > 0
      ? Number(auction.minBidIncrement)
      : minorUnit(auctionCurrency);
    const minBid = Math.round((auction.currentBid + increment) * 1e6) / 1e6;
    if (numericAmount < minBid) {
      return res.status(400).json({
        message: `Bid must be higher than the current bid of ${formatMoney(auction.currentBid, auctionCurrency)} by at least ${formatMoney(increment, auctionCurrency)} (minimum bid ${formatMoney(minBid, auctionCurrency)})`,
      });
    }

    // Check bid meets reserve price (if there's no current bid above reserve)
    if (auction.currentBid <= auction.reservePrice && numericAmount < auction.reservePrice) {
      return res.status(400).json({
        message: `Bid must meet reserve price of ${formatMoney(auction.reservePrice, auctionCurrency)}`,
      });
    }
    
    // Validate currency matches auction currency
    const bidCurrency = currency || auctionCurrency;
    if (currency && currency !== auctionCurrency) {
      return res.status(400).json({ message: 'Bid currency must match auction currency' });
    }
    
    // Claim the bid atomically. A read-then-save allows two simultaneous bids
    // to both pass the current-bid check and then overwrite one another,
    // losing a valid bid and potentially closing an auction below the highest
    // amount. The currentBid predicate makes the loser retry with fresh state.
    const bid = {
      bidder: req.user._id,
      amount: numericAmount,
      currency: bidCurrency,
      timestamp: new Date(),
    };
    const updatedAuction = await Auction.findOneAndUpdate(
      {
        _id: auction._id,
        status: 'active',
        endTime: { $gt: new Date() },
        currentBid: { $lt: numericAmount },
      },
      {
        $push: { bids: bid },
        $set: { currentBid: numericAmount },
      },
      { new: true, runValidators: true },
    );
    if (!updatedAuction) {
      return res.status(409).json({ message: 'Auction bid was superseded. Please submit a higher bid.' });
    }
    
    // Notify seller of new bid (non-critical: a notification failure must never
    // prevent a valid bid from being accepted)
    try {
      const seller = await User.findById(auction.seller);
      if (seller) {
        seller.notifications.unshift({
          type: 'sale',
          listing: auction.listing,
          message: `New bid of ${bidCurrency} ${numericAmount} placed on your auction!`,
        });
        await seller.save();
      }
    } catch (notifErr) {
      console.error('Failed to notify seller of bid:', notifErr.message);
    }
    
    const populatedAuction = await Auction.findById(updatedAuction._id).populate('bids.bidder', 'name');
    
    res.json({ auction: populatedAuction });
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
    
    const { streamId } = req.body;
    
    // Store stream info for viewers to connect via WebRTC signaling
    auction.streamInfo = {
      streamId: streamId || `auction-${auction._id}-${Date.now()}`,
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
    await auction.save();

    res.json({ message: 'Auction cancelled', auction });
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
router.get('/:id/stream', async (req, res) => {
  try {
    const auction = await Auction.findById(req.params.id);
    if (!auction) {
      return res.status(404).json({ message: 'Auction not found' });
    }
    
    if (!auction.streamInfo || !auction.streamInfo.isLive) {
      return res.status(404).json({ message: 'No active stream' });
    }
    
    // Increment viewer count
    auction.streamInfo.viewerCount = (auction.streamInfo.viewerCount || 0) + 1;
    await auction.save();
    
    res.json({ 
      streamInfo: auction.streamInfo,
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
router.post('/:id/close', auth, async (req, res) => {
  let closeToken = null;
  const releaseCloseLease = async () => {
    if (!closeToken) return;
    try {
      await Auction.updateOne(
        { _id: req.params.id, 'closeLease.token': closeToken },
        { $unset: { closeLease: '' } },
      );
    } catch (leaseErr) {
      console.error('Release auction close lease error:', leaseErr.message);
    }
  };

  try {
    let auction = await Auction.findById(req.params.id).populate('listing').populate('seller');
    if (!auction) {
      return res.status(404).json({ message: 'Auction not found' });
    }
    
    // Only seller or admin can close
    const user = await User.findById(req.user._id);
    if (String(auction.seller._id) !== String(req.user._id) && user.role !== 'admin') {
      return res.status(403).json({ message: 'Only seller or admin can close auction' });
    }

    // Idempotency: an auction can only be closed once — a replay must never
    // mint a second winner transaction for the same auction. A closed auction
    // with closeFinalized === false is a previous attempt that failed while
    // creating the order; that state is recoverable, not final.
    const isRecovery = auction.status === 'closed' && auction.closeFinalized === false;
    if (auction.status === 'closed' && !isRecovery) {
      return res.status(400).json({ message: 'Auction already closed' });
    }
    if (auction.status === 'cancelled') {
      return res.status(400).json({ message: 'Auction was cancelled and cannot be closed' });
    }
    
    // Check auction has ended
    if (new Date() <= auction.endTime) {
      return res.status(400).json({ message: 'Auction has not ended yet' });
    }

    // Serialize concurrent closes with a short lease. Without it, two requests
    // could both pick a winner; the loser could overwrite the winner with null
    // or create a second order.
    closeToken = require('crypto').randomUUID();
    const now = new Date();
    const claimedAuction = await Auction.findOneAndUpdate(
      {
        _id: auction._id,
        status: { $in: ['active', 'scheduled', 'closed'] },
        endTime: { $lt: now },
        $and: [
          { $or: [{ status: { $ne: 'closed' } }, { status: 'closed', closeFinalized: false }] },
          { $or: [
            { 'closeLease.token': null },
            { 'closeLease.token': { $exists: false } },
            { 'closeLease.expiresAt': { $lt: now } },
          ] },
        ],
      },
      { $set: { 'closeLease.token': closeToken, 'closeLease.expiresAt': new Date(Date.now() + 2 * 60 * 1000) } },
      { new: true },
    ).populate('listing').populate('seller');
    if (!claimedAuction) {
      return res.status(409).json({ message: 'Auction close is already being processed' });
    }
    auction = claimedAuction;
    const isRecoveryClaim = auction.status === 'closed' && auction.closeFinalized === false;
    
    // Determine winner. On a recovery pass the winner is already stored, and
    // the listing is already claimed (sold), so it must not be claimed again.
    let winner = null;
    let winningBid = 0;
    let winningCurrency = auction.currency || 'USD';
    let noWinnerReason = 'reserve price not met or no bids';

    if (isRecoveryClaim && auction.winner) {
      winner = auction.winner;
      winningBid = auction.winningBid;
      winningCurrency = auction.winningCurrency || auction.currency || 'USD';
    } else {
      if (auction.bids.length > 0 && auction.currentBid >= auction.reservePrice) {
        const highestBid = auction.bids.reduce((max, bid) => bid.amount > max.amount ? bid : max, auction.bids[0]);

        // Claim the item ATOMICALLY before declaring a winner. The listing may
        // have been sold through the normal catalog while the auction was
        // running; marking it sold again and creating a second transaction would
        // charge the winner for an item the seller no longer has. A failed claim
        // (sold / paused / out of stock) closes the auction with no winner.
        const claimedListing = await Listing.findOneAndUpdate(
          {
            _id: auction.listing._id || auction.listing,
            sold: { $ne: true },
            available: { $ne: false },
            quantity: { $gt: 0 },
          },
          { $set: { sold: true, available: false } },
          { new: true },
        );

        if (claimedListing) {
          winner = highestBid.bidder;
          winningBid = highestBid.amount;
          winningCurrency = highestBid.currency || auction.currency || 'USD';
        } else {
          noWinnerReason = 'the item is no longer available';
        }
      }

      auction.winner = winner;
      auction.winningBid = winningBid;
      auction.winningCurrency = winningCurrency;
      auction.status = 'closed';
      // Only final once the winner's order exists. A failed create leaves this
      // false so /close can be retried instead of stranding the winner.
      auction.closeFinalized = !winner;

      if (auction.streamInfo) {
        auction.streamInfo.isLive = false;
        auction.streamInfo.endedAt = new Date();
      }

      await auction.save();
    }
    
    // Create the winner's order (the listing was already claimed above)
    if (winner) {
      const listing = await Listing.findById(auction.listing._id || auction.listing).populate('seller');
      if (!listing) {
        await releaseCloseLease();
        return res.status(500).json({ message: 'Auction listing could not be loaded' });
      }

      // Reuse an order from a previous attempt so a retry is exactly-once.
      let transaction = await Transaction.findOne({ auction: auction._id });
      const createdTransaction = !transaction;

      if (!transaction) {
        // Calculate fees
        const platformFeePercent = 8; // 8% platform fee
        const platformFee = Math.round(winningBid * platformFeePercent / 100 * 100) / 100;
        const sellerEarnings = Math.round((winningBid - platformFee) * 100) / 100;

        // Create transaction record
        // NOTE: 'pending_payment' is NOT in the Transaction status enum and would
        // throw a ValidationError — use 'pending' (unpaid order). Required fields
        // itemPrice/paymentBreakdown.subtotal/totalPaid/sellerEarnings must be set.
        transaction = await Transaction.create({
          buyer: winner,
          seller: listing.seller._id,
          listing: listing._id,
          auction: auction._id,
          quantity: 1,
          itemPrice: winningBid,
          currency: winningCurrency,
          amount: winningBid,
          platformFee,
          sellerEarnings,
          paymentBreakdown: {
            subtotal: winningBid,
            shippingCost: 0,
            buyerProtectionFee: 0,
            tax: 0,
            totalPaid: winningBid,
            platformFee,
            platformFeePercent,
            shippingPayout: 0,
            sellerEarnings,
          },
          status: 'pending', // Winner needs to pay
          paymentIntentId: '',
          shippingAddress: null, // Will be collected during checkout
        });
      }

      const sellerEarnings = transaction.paymentBreakdown.sellerEarnings;

      if (createdTransaction) {
        // Notify winner
        const winnerUser = await User.findById(winner);
        if (winnerUser) {
          winnerUser.notifications.unshift({
            type: 'purchase',
            listing: listing._id,
            transaction: transaction._id,
            // The order's own currency is authoritative: a legacy auction that
            // was created in another currency must not quote two units.
            message: `Congratulations! You won the auction for "${listing.title}" with a bid of ${formatMoney(winningBid, transaction.currency || winningCurrency)}. Please complete payment.`,
          });
          await winnerUser.save();
        }

        // Notify seller
        const sellerUser = await User.findById(listing.seller._id);
        if (sellerUser) {
          sellerUser.notifications.unshift({
            type: 'sale',
            listing: listing._id,
            transaction: transaction._id,
            message: `Your auction for "${listing.title}" ended! Winner bid ${formatMoney(winningBid, transaction.currency || winningCurrency)}. You'll earn ${formatMoney(sellerEarnings, transaction.currency || winningCurrency)} after fees.`,
          });
          await sellerUser.save();
        }
      }

      // The order now exists; mark the auction terminal.
      auction.closeFinalized = true;
      await auction.save();
      await releaseCloseLease();
      
      // Return auction with transaction info
      const populatedAuction = await Auction.findById(auction._id)
        .populate('listing', 'title price currency images')
        .populate('seller', 'name')
        .populate('winner', 'name')
        .populate('bids.bidder', 'name');
      
      res.json({ 
        auction: populatedAuction,
        transaction: {
          _id: transaction._id,
          // Mongoose strict mode strips non-schema top-level fields, so the
          // authoritative money numbers live in paymentBreakdown / itemPrice.
          amount: transaction.itemPrice,
          platformFee: transaction.paymentBreakdown.platformFee,
          sellerEarnings: transaction.paymentBreakdown.sellerEarnings,
          status: transaction.status,
        },
      });
    } else {
      // No winner — reserve not met, no bids, or the item is no longer available
      await releaseCloseLease();
      res.json({ 
        auction,
        message: `Auction closed without a winner (${noWinnerReason})`,
      });
    }
  } catch (error) {
    await releaseCloseLease();
    console.error('Close auction error:', error);
    res.status(500).json({ message: 'Failed to close auction' });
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
router.post('/:id/pay', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid auction id' });
    }
    const { paymentIntentId, shippingAddress } = req.body || {};
    if (!paymentIntentId) {
      return res.status(400).json({ message: 'paymentIntentId is required' });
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
      const existingOrder = await Order.findOne({ 'items.transaction': transaction._id });
      return res.json({ message: 'Auction already paid', transaction, order: existingOrder, alreadyPaid: true });
    }

    const currency = (transaction.currency || auction.currency || 'USD').toUpperCase();
    const totalPaid = Number(transaction.paymentBreakdown?.totalPaid ?? transaction.itemPrice ?? 0);

    let intent;
    try {
      intent = await findPaymentIntent(paymentIntentId);
    } catch (intentError) {
      intent = null;
    }
    if (!intent) {
      return res.status(400).json({ message: 'Payment authorization was not found' });
    }
    const binding = verifyIntentBinding(intent, {
      buyerId: req.user._id,
      listingIds: [auction.listing],
    });
    if (!binding.ok) return res.status(400).json({ message: binding.reason });
    const amountCheck = verifyIntentAmount(intent, toUsdCents(totalPaid, currency));
    if (!amountCheck.ok) return res.status(400).json({ message: amountCheck.reason });
    if (!['requires_capture', 'succeeded'].includes(intent.status)) {
      return res.status(400).json({ message: 'Payment has not been completed' });
    }

    // The buyer's money buys a shippable order, so the platform label is
    // bought before the card is captured. A label failure releases the hold and
    // leaves the auction unpaid and retryable instead of charging for an item
    // the seller cannot dispatch.
    const seller = await User.findById(transaction.seller);
    const listing = await Listing.findById(transaction.listing);
    if (!seller || !listing) {
      return res.status(409).json({ message: 'Auction seller or listing is unavailable; payment was not captured.' });
    }
    const address = shippingAddress || req.user.shippingAddress || {};
    const sellerCountry = seller.country || listing.shipsFrom || 'US';
    const sellerAddress = seller.shippingAddress ? {
      fullName: seller.shippingAddress.fullName || seller.name,
      street1: seller.shippingAddress.street1 || seller.shippingAddress.street,
      city: seller.shippingAddress.city,
      state: seller.shippingAddress.state,
      postalCode: seller.shippingAddress.postalCode || seller.shippingAddress.zip,
      country: seller.shippingAddress.country || sellerCountry,
    } : { fullName: seller.name, country: sellerCountry };
    let label;
    try {
      label = await createShippingLabel({
        fromAddress: sellerAddress,
        toAddress: {
          fullName: address.fullName || req.user.name,
          street1: address.street1 || address.street || '',
          street2: address.street2 || '',
          city: address.city || '',
          state: address.state || '',
          postalCode: address.postalCode || address.zip || '',
          country: address.country || req.user.country || 'US',
          phone: address.phone || '',
        },
        weightKg: listing.weight || 0.5,
        reference: `auction:${auction._id}`,
        declaredValue: totalPaid,
      });
    } catch (labelError) {
      console.error('Auction shipping label failed:', labelError.code || '', labelError.message);
      try {
        await releaseAuthorization(paymentIntentId);
      } catch (releaseError) {
        console.error('Auction payment release after label failure failed:', releaseError.message);
      }
      return res.status(502).json({
        code: labelError.code || 'SHIPPING_LABEL_FAILED',
        message: 'Shipping label could not be created. Your payment was not captured.',
        retryable: labelError.retryable !== false,
      });
    }
    const labelPayload = shippingLabelPayload(label);

    // Capture before touching order state: a failed capture must leave the
    // auction unpaid and retryable, never shipped against no money.
    await capturePaymentIntent(paymentIntentId);

    const paid = await Transaction.findOneAndUpdate(
      { _id: transaction._id, status: 'pending' },
      {
        $set: {
          status: 'paid',
          'paymentBreakdown.paymentIntentId': paymentIntentId,
          'paymentBreakdown.paymentIntentId': paymentIntentId,
          shippingAddress: {
            fullName: address.fullName || req.user.name,
            street1: address.street1 || address.street || '',
            street2: address.street2 || '',
            city: address.city || '',
            state: address.state || '',
            postalCode: address.postalCode || address.zip || '',
            country: address.country || req.user.country || 'US',
            phone: address.phone || '',
          },
          'payout.status': 'pending',
          'shipping.carrier': labelPayload.carrier,
          'shipping.trackingNumber': labelPayload.trackingNumber,
          'shipping.trackingUrl': labelPayload.trackingUrl,
          'shipping.labelUrl': labelPayload.labelUrl,
          'shipping.label': labelPayload,
          'shipping.weight': listing.weight || 0.5,
        },
      },
      { new: true },
    );
    if (!paid) {
      const current = await Transaction.findById(transaction._id);
      const existingOrder = await Order.findOne({ 'items.transaction': transaction._id });
      return res.json({ message: 'Auction already paid', transaction: current, order: existingOrder, alreadyPaid: true });
    }

    // Seller pending balance: the same leg completion later releases.
    const sellerEarnings = Number(paid.paymentBreakdown?.sellerEarnings || 0);
    if (sellerEarnings > 0) {
      await User.updateOne(
        { _id: paid.seller },
        { $inc: { 'balance.pending': sellerEarnings } },
      );
    }

    let order = await Order.findOne({ 'items.transaction': paid._id });
    if (!order && listing) {
      order = await Order.create({
        buyer: paid.buyer,
        sellers: [paid.seller],
        currency,
        items: [{
          listing: listing._id,
          transaction: paid._id,
          seller: paid.seller,
          title: listing.title || '',
          price: paid.itemPrice,
          quantity: 1,
          currency,
          image: (listing.images && listing.images[0]) || '',
          condition: listing.condition || '',
          size: listing.size || '',
          brand: listing.brand || '',
        }],
        shipments: [{
          seller: paid.seller,
          items: [paid._id],
          shippingCost: paid.paymentBreakdown?.shippingCost || 0,
          currency,
          labelStatus: 'created',
          status: 'pending',
          carrier: labelPayload.carrier || '',
          trackingNumber: labelPayload.trackingNumber || '',
          trackingUrl: labelPayload.trackingUrl || '',
          labelUrl: labelPayload.labelUrl || '',
        }],
        totals: {
          subtotal: paid.paymentBreakdown?.subtotal || paid.itemPrice || 0,
          shipping: paid.paymentBreakdown?.shippingCost || 0,
          protectionFees: paid.paymentBreakdown?.buyerProtectionFee || 0,
          discounts: 0,
          total: paid.paymentBreakdown?.totalPaid || 0,
        },
        payment: {
          paymentIntentId,
          status: 'captured',
          currency: 'USD',
          totalHeld: paid.paymentBreakdown?.totalPaid || 0,
        },
        shippingAddress: paid.shippingAddress,
      });
    } else if (order && order.payment) {
      order.payment.status = 'captured';
      order.payment.paymentIntentId = paymentIntentId;
      await order.save();
    }

    try {
      await User.updateOne(
        { _id: paid.seller },
        {
          $push: {
            notifications: {
              $each: [{
                type: 'sale',
                listing: paid.listing,
                transaction: paid._id,
                message: `Your auction winner paid ${formatMoney(totalPaid, currency)}. You'll earn ${formatMoney(sellerEarnings, currency)} after fees.`,
              }],
              $position: 0,
            },
          },
        },
      );
    } catch (notifyError) {
      console.error('Auction payment notification failed:', notifyError.message);
    }

    return res.json({ message: 'Auction paid', transaction: paid, order });
  } catch (error) {
    console.error('Auction payment error:', error);
    return res.status(500).json({ message: 'Could not complete auction payment' });
  }
});

module.exports = router;
