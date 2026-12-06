const express = require('express');
// One item may carry only ONE binding accepted price. A later acceptance (a
// renegotiated deal, or a second buyer claiming the same bulk offer) supersedes
// the older one, so purchase/reporting code can never read two live prices.
const supersedeOtherAcceptedOffers = async (listingId, keepOfferId) => {
  if (!listingId) return;
  await Offer.updateMany(
    { listing: listingId, _id: { $ne: keepOfferId }, status: 'accepted' },
    { $set: { status: 'expired', expiredAt: new Date() } },
  );
};

const router = express.Router();
const Offer = require('../models/Offer');
const Listing = require('../models/Listing');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const { auth } = require('../middleware/auth');
const pushService = require('../services/pushService');
const { isValidObjectId } = require('../utils/validators');
const { toUsdAmount } = require('../config/currencies');
const { hasValidPrecision, roundToCurrency } = require('../utils/money');

// Keep malformed resource IDs at the API boundary. Without this guard,
// Mongoose throws a CastError and clients receive an opaque 500 response.
router.param('id', (req, res, next, id) => {
  if (!isValidObjectId(id)) {
    return res.status(400).json({ message: 'Invalid offer ID' });
  }
  return next();
});

// GA-3b: an offer can only be accepted while the listing is actually
// purchasable. Accepting on a sold/unavailable listing told the buyer to
// "proceed to purchase" on an item that can never be bought (the purchase
// gate then fails with a confusing error). Returns false when it responded.
async function assertListingPurchasable(offer, res) {
  const listing = await Listing.findById(offer.listing).select('_id status available sold quantity');
  // Stock is part of "purchasable": an out-of-stock item cannot be bought, so
  // accepting a price on it handed the buyer a 24h window checkout refused.
  if (!listing || listing.status !== 'active' || !listing.available || listing.sold
    || (listing.quantity !== undefined && Number(listing.quantity) <= 0)) {
    res.status(400).json({ message: 'Listing is no longer available' });
    return false;
  }
  return true;
}

// An offer that passed its deadline must not be accepted or countered just
// because the expiry cron has not run yet. Answering 400 leaves the document
// untouched so the scheduled job can mark it expired.
function assertOfferNotExpired(offer, res) {
  if (offer.expiresAt && new Date(offer.expiresAt).getTime() <= Date.now()) {
    res.status(400).json({ message: 'This offer has expired' });
    return false;
  }
  return true;
}

// ============================================================
// OFFER STATE MACHINE (v14.0 - Full Counter-Offer Chain Support)
// ============================================================
// 
// pending ──→ accepted          (seller accepts original offer)
// pending ──→ countered         (seller counters)
// pending ──→ declined          (seller declines)
//
// countered ──→ accepted        (buyer accepts seller's counter)
// countered ──→ buyer_countered (buyer counters back)
//
// buyer_countered ──→ accepted  (seller accepts buyer's counter)
// buyer_countered ──→ countered (seller counters again)
// buyer_countered ──→ declined  (seller declines)
//
// CRITICAL: Counter-offers can go back and forth ANY number of times:
//   buyer offers → seller counters → buyer counters → seller counters → ... → accepted
//
// When accepted:
//   - acceptedPrice = the final agreed price
//   - acceptedAt = timestamp
//   - acceptedBy = who accepted ('buyer' or 'seller')
//   - Only the specific buyer can purchase at this price
// ============================================================

// POST /api/offers - Create offer
router.post('/', auth, async (req, res) => {
  try {
    const { listingId, amount, message } = req.body;
    const { currency } = req.body;

    if (!listingId || !isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listingId' });
    }

    // A non-string message reached Mongoose and crashed the request with a
    // CastError -> 500 instead of telling the buyer their input was wrong.
    if (message !== undefined && message !== null && typeof message !== 'string') {
      return res.status(400).json({ message: 'message must be a string' });
    }
    if (typeof message === 'string' && message.length > 500) {
      return res.status(400).json({ message: 'message must be at most 500 characters' });
    }

    const listing = await Listing.findById(listingId);
    // Unpublished/removed listings are not publicly retrievable, so they must
    // not accept offers either (nor confirm that they exist).
    if (!listing || listing.status !== 'active') {
      return res.status(404).json({ message: 'Listing not found' });
    }

    if (listing.seller.toString() === req.user._id.toString()) {
      return res.status(400).json({ message: 'Cannot offer on your own listing' });
    }

    if (listing.status !== 'active' || !listing.available || listing.sold
      || (listing.quantity !== undefined && Number(listing.quantity) <= 0)) {
      return res.status(400).json({ message: 'Listing is no longer available' });
    }

    // Check if buyer already has an active offer on this listing. Accepted
    // offers are handled at the accept boundary (a newer acceptance supersedes
    // the older one), so a buyer can still renegotiate after a deal fell
    // through without holding two binding prices at once.
    const existingActiveOffer = await Offer.findOne({
      listing: listingId,
      buyer: req.user._id,
      status: { $in: ['pending', 'countered', 'buyer_countered'] },
    });
    if (existingActiveOffer) {
      return res.status(400).json({ 
        message: 'You already have an active offer on this listing',
        offer: existingActiveOffer,
      });
    }

    // Validate currency if supplied
    const offerCurrency = currency || listing.currency || 'USD';
    if (currency && currency !== (listing.currency || 'USD')) {
      return res.status(400).json({ message: 'Currency mismatch with listing' });
    }

    // Validate amount
    const numericAmount = Number(amount);
    if (isNaN(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ message: 'Invalid offer amount' });
    }
    // An offer is money in the listing's currency: ¥8000.5 and €100.999 can
    // never be charged, so they must not become offers.
    if (!hasValidPrecision(numericAmount, offerCurrency)) {
      return res.status(400).json({
        message: `Offer amount must fit the listing currency (${offerCurrency})`,
      });
    }

    // Anti-manipulation cap: an offer wildly above the asking price is never
    // legitimate (fat-finger, currency confusion, or a setup for a later
    // "price mismatch" dispute). Rejected, not silently stored.
    const ceiling = Number(listing.price) * 10;
    if (Number.isFinite(ceiling) && numericAmount > ceiling) {
      return res.status(400).json({ message: 'Offer amount exceeds the listing price by too much' });
    }

    const offer = await Offer.create({
      listing: listingId,
      buyer: req.user._id,
      seller: listing.seller,
      amount: numericAmount,
      currency: offerCurrency,
      buyerMessage: message || '',
      // Initialize counterHistory with the original offer
      counterHistory: [{
        amount: numericAmount,
        counteredBy: 'buyer',
        message: message || 'Initial offer',
      }],
      lastCounterBy: 'buyer',
    });

    // Add notification to seller
    const seller = await User.findById(listing.seller);
    if (seller) {
      seller.notifications.unshift({
        type: 'offer',
        from: req.user._id,
        listing: listing._id,
        message: `${req.user.name} made an offer of ${offerCurrency} ${numericAmount} on "${listing.title}"`,
      });
      await seller.save();
    }

    // Feature 4 — auto-respond: auto-accept at/above the least price, or
    // auto-counter to the least price. Buyer gets a follow-up notification.
    const { applyAutoRespondToOffer } = require('../services/autoRespondService');
    const autoResult = await applyAutoRespondToOffer(offer, listing);
    if (autoResult !== 'none') {
      const buyerUser = await User.findById(req.user._id);
      if (buyerUser) {
        buyerUser.notifications.unshift(autoResult === 'accepted'
          ? {
              type: 'offer',
              from: listing.seller,
              listing: listing._id,
              message: `Great news! Your offer of ${offerCurrency} ${numericAmount} on "${listing.title}" was auto-accepted. Proceed to purchase.`,
            }
          : {
              type: 'offer',
              from: listing.seller,
              listing: listing._id,
              message: `Seller auto-countered your offer with ${offerCurrency} ${offer.counterAmount} on "${listing.title}"`,
            });
        await buyerUser.save();
      }
      await offer.populate(['buyer', 'seller', 'listing']);
    }

    await offer.populate(['buyer', 'seller', 'listing']);
    res.status(201).json(offer);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/offers/received
router.get('/received', auth, async (req, res) => {
  try {
    // A busy seller accumulates offers forever; honour the caller's page size
    // (bounded) instead of loading and populating the whole inbox.
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 100, 200));
    const offers = await Offer.find({ seller: req.user._id })
      .populate('buyer', 'name avatar')
      .populate('listing', 'title images price')
      .sort({ createdAt: -1 })
      .limit(limit);

    res.json(offers);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/offers/sent
router.get('/sent', auth, async (req, res) => {
  try {
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 100, 200));
    const offers = await Offer.find({ buyer: req.user._id })
      .populate('seller', 'name avatar')
      .populate('listing', 'title images price')
      .sort({ createdAt: -1 })
      .limit(limit);

    res.json(offers);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// BUNDLE DISCOUNTS (Section 28a)
// MUST be before /:id routes to avoid "bundle" being caught as ObjectId
// ============================================================
const BundleRule = require('../models/BundleRule');

// POST /api/offers/bundle - Create bundle discount rule
router.post('/bundle', auth, async (req, res) => {
  try {
    const { name, minQuantity, discountPercent, applicableCategories, description, maxApplications, expiresAt } = req.body;

    if (!name || !discountPercent) {
      return res.status(400).json({ message: 'Name and discount percent are required' });
    }

    // Malformed money/date fields must be answered as client errors: a bad
    // expiry or a non-string name used to reach Mongoose and 500.
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      return res.status(400).json({ message: 'name must be a non-empty string of at most 80 characters' });
    }
    if (expiresAt !== undefined && expiresAt !== null && Number.isNaN(new Date(expiresAt).getTime())) {
      return res.status(400).json({ message: 'expiresAt must be a valid date' });
    }
    if (applicableCategories !== undefined && applicableCategories !== null
      && (!Array.isArray(applicableCategories) || applicableCategories.some((c) => typeof c !== 'string'))) {
      return res.status(400).json({ message: 'applicableCategories must be an array of strings' });
    }
    if (description !== undefined && description !== null && typeof description !== 'string') {
      return res.status(400).json({ message: 'description must be a string' });
    }
    if (maxApplications !== undefined && maxApplications !== null) {
      const numericCap = Number(maxApplications);
      if (!Number.isInteger(numericCap) || numericCap < 0) {
        return res.status(400).json({ message: 'maxApplications must be a whole number of 0 or more' });
      }
    }

    // Validate bounds up-front (same as BundleRule schema min/max): without
    // this, out-of-range values fell through to create() -> ValidationError
    // -> 500. Must be 400, never 500.
    const numericDiscount = Number(discountPercent);
    if (!Number.isFinite(numericDiscount) || numericDiscount < 1 || numericDiscount > 100) {
      return res.status(400).json({ message: 'discountPercent must be a number between 1 and 100' });
    }
    if (minQuantity !== undefined) {
      const numericMin = Number(minQuantity);
      if (!Number.isInteger(numericMin) || numericMin < 2) {
        return res.status(400).json({ message: 'minQuantity must be an integer of at least 2' });
      }
    }

    const rule = await BundleRule.create({
      seller: req.user._id,
      name,
      minQuantity: minQuantity || 2,
      discountPercent,
      applicableCategories: applicableCategories || [],
      description: description || '',
      maxApplications: maxApplications || 0,
      expiresAt: expiresAt || null,
    });

    res.status(201).json(rule);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/offers/bundle - List seller's bundle rules
router.get('/bundle', auth, async (req, res) => {
  try {
    const rules = await BundleRule.find({ seller: req.user._id }).sort({ createdAt: -1 });
    res.json(rules);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/offers/bundle/:id - Update bundle rule
router.put('/bundle/:id', auth, async (req, res) => {
  try {
    const rule = await BundleRule.findById(req.params.id);
    if (!rule) return res.status(404).json({ message: 'Bundle rule not found' });
    if (rule.seller.toString() !== req.user._id.toString()) return res.status(403).json({ message: 'Not authorized' });

    const { name, minQuantity, discountPercent, applicableCategories, description, maxApplications, isActive, expiresAt } = req.body;
    // Validate before mutating: out-of-range values used to reach save() ->
    // ValidationError -> 500, or were persisted with no bounds at all.
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
        return res.status(400).json({ message: 'name must be a non-empty string of at most 80 characters' });
      }
      rule.name = name.trim();
    }
    if (minQuantity !== undefined) {
      const numericMin = Number(minQuantity);
      if (!Number.isInteger(numericMin) || numericMin < 2) {
        return res.status(400).json({ message: 'minQuantity must be an integer of at least 2' });
      }
      rule.minQuantity = numericMin;
    }
    if (discountPercent !== undefined) {
      const numericDiscount = Number(discountPercent);
      if (!Number.isFinite(numericDiscount) || numericDiscount < 1 || numericDiscount > 100) {
        return res.status(400).json({ message: 'discountPercent must be a number between 1 and 100' });
      }
      rule.discountPercent = numericDiscount;
    }
    if (applicableCategories !== undefined && applicableCategories !== null) {
      if (!Array.isArray(applicableCategories) || applicableCategories.some((c) => typeof c !== 'string')) {
        return res.status(400).json({ message: 'applicableCategories must be an array of strings' });
      }
      rule.applicableCategories = applicableCategories;
    }
    if (description !== undefined) {
      if (description !== null && typeof description !== 'string') {
        return res.status(400).json({ message: 'description must be a string' });
      }
      rule.description = description || '';
    }
    if (maxApplications !== undefined) {
      const numericCap = Number(maxApplications);
      if (!Number.isInteger(numericCap) || numericCap < 0) {
        return res.status(400).json({ message: 'maxApplications must be a whole number of 0 or more' });
      }
      rule.maxApplications = numericCap;
    }
    if (isActive !== undefined) {
      if (typeof isActive !== 'boolean') {
        return res.status(400).json({ message: 'isActive must be a boolean' });
      }
      rule.isActive = isActive;
    }
    if (expiresAt !== undefined) {
      if (expiresAt !== null && Number.isNaN(new Date(expiresAt).getTime())) {
        return res.status(400).json({ message: 'expiresAt must be a valid date' });
      }
      rule.expiresAt = expiresAt;
    }

    await rule.save();
    res.json(rule);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /api/offers/bundle/:id - Delete bundle rule
router.delete('/bundle/:id', auth, async (req, res) => {
  try {
    const rule = await BundleRule.findById(req.params.id);
    if (!rule) return res.status(404).json({ message: 'Bundle rule not found' });
    if (rule.seller.toString() !== req.user._id.toString()) return res.status(403).json({ message: 'Not authorized' });

    await BundleRule.deleteOne({ _id: req.params.id });
    res.json({ message: 'Bundle rule deleted' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/offers/bundle/apply - Calculate eligible discounts for cart
router.post('/bundle/apply', auth, async (req, res) => {
  try {
    const { items } = req.body;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'Items array is required' });
    }

    const Listing = require('../models/Listing');
    if (items.some(item => !item || typeof item !== 'object' || Array.isArray(item)
      || !isValidObjectId(item.listingId))) {
      return res.status(400).json({ message: 'Each item must include a valid listingId' });
    }
    // The cart is a client payload: bound it so one request cannot force an
    // unbounded listing lookup and discount computation.
    const MAX_BUNDLE_LINES = 50;
    if (items.length > MAX_BUNDLE_LINES) {
      return res.status(400).json({ message: `A cart can hold at most ${MAX_BUNDLE_LINES} bundle lines` });
    }
    const listingIds = items.map(i => i.listingId);
    const listings = await Listing.find({ _id: { $in: listingIds } });

    // One listing is one cart line, however many times the client repeats it.
    // Counting duplicate lines let a single unit unlock a "2 or more" rule.
    const requestedQuantities = new Map();
    for (const item of items) {
      const key = String(item.listingId);
      const requested = Number.isInteger(item.quantity) && item.quantity > 0 ? item.quantity : 1;
      requestedQuantities.set(key, (requestedQuantities.get(key) || 0) + requested);
    }

    const sellerGroups = {};
    for (const listing of listings) {
      const key = String(listing._id);
      if (!requestedQuantities.has(key)) continue;
      // A sold, paused or draft listing cannot be bought, so it must never
      // unlock a bundle discount (or count toward its quantity threshold).
      if (listing.status !== 'active' || listing.available === false || listing.sold) continue;
      const sellerId = listing.seller.toString();
      if (!sellerGroups[sellerId]) sellerGroups[sellerId] = { seller: sellerId, items: [], totalPrice: 0, totalQuantity: 0 };
      // Bundle pricing is a discount decision: use the current listing price,
      // never a client-supplied price that can inflate the seller's discount,
      // and never more units than the listing actually has in stock.
      const stock = Number.isInteger(listing.quantity) ? Math.max(1, listing.quantity) : 1;
      const quantity = Math.min(requestedQuantities.get(key), stock);
      sellerGroups[sellerId].items.push({
        listingId: key, price: listing.price, currency: listing.currency || 'USD',
        category: listing.category, title: listing.title, quantity,
      });
      sellerGroups[sellerId].totalPrice += listing.price * quantity;
      sellerGroups[sellerId].totalQuantity += quantity;
    }

    const discounts = [];
    for (const [, group] of Object.entries(sellerGroups)) {
      const rules = await BundleRule.find({
        seller: group.seller,
        isActive: true,
        $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: new Date() } }],
      });

      for (const rule of rules) {
        let eligibleItems = group.items;
        if (rule.applicableCategories && rule.applicableCategories.length > 0) {
          eligibleItems = group.items.filter(i => rule.applicableCategories.includes(i.category));
        }
        const eligibleQuantity = eligibleItems.reduce((sum, i) => sum + (i.quantity || 1), 0);
        // Discount values are authored in USD, and one seller can list in more
        // than one currency, so the base is the USD value of the eligible lines
        // (a mixed 142 of EUR+USD is $150). The buyer sees the same USD number
        // the checkout will actually deduct.
        const eligibleTotal = eligibleItems.reduce(
          (sum, i) => sum + toUsdAmount((i.price || 0) * (i.quantity || 1), i.currency),
          0,
        );

        if (eligibleQuantity >= rule.minQuantity) {
          const discountAmount = roundToCurrency((eligibleTotal * rule.discountPercent) / 100, 'USD');
          discounts.push({
            ruleId: rule._id, ruleName: rule.name, sellerId: group.seller,
            discountPercent: rule.discountPercent, discountAmount,
            discountCurrency: 'USD', eligibleQuantity, eligibleTotal,
            description: rule.description,
          });
        }
      }
    }

    const totalBundleDiscount = discounts.reduce((sum, d) => sum + d.discountAmount, 0);
    res.json({
      discounts,
      totalBundleDiscount,
      message: discounts.length > 0 ? `Bundle discounts applied! Save ${totalBundleDiscount.toFixed(2)}` : 'No bundle discounts available for these items',
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// OFFERS TO LIKERS (Section 28b) — MUST be before /:id routes
// ============================================================

// POST /api/offers/to-likers - Send bulk discount to listing likers
router.post('/to-likers', auth, async (req, res) => {
  try {
    const { listingId, discountType, discountValue, validHours } = req.body;
    if (!listingId || !discountType || !discountValue) {
      return res.status(400).json({ message: 'listingId, discountType, and discountValue are required' });
    }
    if (!['percentage', 'fixed'].includes(discountType)) {
      return res.status(400).json({ message: 'discountType must be "percentage" or "fixed"' });
    }
    const numericDiscount = Number(discountValue);
    if (!Number.isFinite(numericDiscount) || numericDiscount <= 0) {
      return res.status(400).json({ message: 'discountValue must be a positive number' });
    }
    if (discountType === 'percentage' && numericDiscount > 90) {
      return res.status(400).json({ message: 'Percentage discount cannot exceed 90%' });
    }

    // `validHours` is the lifetime of an offer handed to every liker. A
    // negative value created offers that were already expired, a huge one
    // created offers that never expire, and a non-numeric one crashed on save.
    let expiresInHours = 48;
    if (validHours !== undefined && validHours !== null && validHours !== '') {
      const parsedHours = Number(validHours);
      if (!Number.isInteger(parsedHours) || parsedHours < 1 || parsedHours > 168) {
        return res.status(400).json({ message: 'validHours must be a whole number of hours between 1 and 168' });
      }
      expiresInHours = parsedHours;
    }

    const Listing = require('../models/Listing');
    const listing = await Listing.findById(listingId);
    if (!listing) return res.status(404).json({ message: 'Listing not found' });
    if (listing.seller.toString() !== req.user._id.toString()) return res.status(403).json({ message: 'Not authorized' });
    // A bulk offer on a sold/unpublished item notifies every liker about an
    // item nobody can buy. Match the per-buyer offer availability gate.
    if (listing.status !== 'active' || !listing.available || listing.sold) {
      return res.status(400).json({ message: 'This listing is not available for offers' });
    }

    const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const existingBulkOffer = await Offer.findOne({ seller: req.user._id, 'bulkOffer.isBulk': true, createdAt: { $gt: oneWeekAgo } });
    if (existingBulkOffer) return res.status(400).json({ message: 'You can only send one bulk offer per week' });

    // The offered price is money: round it onto the listing currency's grid so
    // a liker is offered 66.99, not 66.9933.
    const offerCurrency = listing.currency || 'USD';
    let discountedPrice;
    if (discountType === 'percentage') {
      discountedPrice = roundToCurrency(listing.price * (1 - numericDiscount / 100), offerCurrency);
    } else {
      if (numericDiscount >= listing.price) {
        return res.status(400).json({ message: 'Fixed discount must be less than the listing price' });
      }
      discountedPrice = roundToCurrency(listing.price - numericDiscount, offerCurrency);
    }
    if (!(discountedPrice > 0)) {
      return res.status(400).json({ message: 'The discounted price must be greater than zero' });
    }

    const bulkOffer = await Offer.create({
      listing: listingId,
      buyer: req.user._id,
      seller: req.user._id,
      amount: discountedPrice,
      status: 'pending',
      currency: listing.currency || 'USD',
      expiresAt: new Date(Date.now() + expiresInHours * 60 * 60 * 1000),
      bulkOffer: { isBulk: true, discountType, discountValue, claimedBy: [] },
    });

    const User = require('../models/User');
    const likers = await User.find({ _id: { $in: listing.likes || [] } });
    await Promise.all(likers.map(liker => {
      // The discount is in the listing's own currency; a bare "$" told a euro
      // shopper the wrong thing about the offer they were being given.
      const discountLabel = discountType === 'percentage'
        ? `${numericDiscount}% off`
        : `${listing.currency || 'USD'} ${numericDiscount} off`;
      liker.notifications.unshift({ type: 'offer', from: req.user._id, listing: listing._id, message: `Exclusive offer! ${discountLabel} "${listing.title}" — limited time!` });
      return liker.save();
    }));

    res.status(201).json({ message: `Offer sent to ${likers.length} likers`, offer: bulkOffer });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/offers/bulk/:listingId - View bulk offers for a listing
router.get('/bulk/:listingId', auth, async (req, res) => {
  try {
    const offers = await Offer.find({ listing: req.params.listingId, 'bulkOffer.isBulk': true, seller: req.user._id }).sort({ createdAt: -1 });
    res.json(offers);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/offers/to-likers/:offerId/claim - Liker claims exclusive offer
router.post('/to-likers/:offerId/claim', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.offerId)) {
      return res.status(400).json({ message: 'Invalid offer ID' });
    }
    const offer = await Offer.findById(req.params.offerId);
    if (!offer) return res.status(404).json({ message: 'Offer not found' });
    if (!offer.bulkOffer || !offer.bulkOffer.isBulk) return res.status(400).json({ message: 'Not a bulk offer' });
    if (offer.expiresAt && offer.expiresAt < new Date()) return res.status(400).json({ message: 'Offer has expired' });

    // R2: a claim creates an ACCEPTED offer with a 24h purchase window —
    // it must never do so on a sold/unavailable listing (parity with all
    // other accept paths).
    // R3: the offer is exclusive to people who liked the listing (the
    // share notification only goes to likers), so a claim by anyone else
    // would be a discount leak.
    const claimListing = await Listing.findById(offer.listing).select('_id status available sold likes');
    if (!claimListing || claimListing.status !== 'active' || !claimListing.available || claimListing.sold) {
      return res.status(400).json({ message: 'Listing is no longer available' });
    }
    const isLiker = (claimListing.likes || []).some((l) => l.toString() === req.user._id.toString());
    if (!isLiker) {
      return res.status(403).json({ message: 'Only likers can claim this exclusive offer' });
    }

    // Atomic single-claim per buyer: append ONLY if not already present.
    // Check-then-push raced (two concurrent claims both 201, duplicate
    // accepted offers); the $ne filter serializes in the DB so one wins.
    const claimed = await Offer.findOneAndUpdate(
      { _id: offer._id, 'bulkOffer.claimedBy': { $ne: req.user._id } },
      { $push: { 'bulkOffer.claimedBy': req.user._id } },
      { new: true }
    );
    if (!claimed) return res.status(400).json({ message: 'You have already claimed this offer' });

    const claimedOffer = await Offer.create({
      listing: offer.listing, buyer: req.user._id, seller: offer.seller, amount: offer.amount,
      status: 'accepted', acceptedPrice: offer.amount, acceptedAt: new Date(), acceptedBy: 'seller',
      // 24h purchase window (parity with all other accept paths): without
      // this the claimed offer NEVER expires (B4 invariant).
      acceptedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      currency: offer.currency, expiresAt: offer.expiresAt,
    });
    await supersedeOtherAcceptedOffers(claimedOffer.listing, claimedOffer._id);

    res.status(201).json({ message: 'Offer claimed! You can now purchase at the discounted price.', offer: claimedOffer });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
 });

// GET /api/offers/:id - Get single offer with full history
router.get('/:id', auth, async (req, res) => {
  try {
    const offer = await Offer.findById(req.params.id)
      .populate('buyer', 'name avatar')
      .populate('seller', 'name avatar')
      .populate('listing', 'title images price currency');

    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }

    // Only buyer or seller can view the offer. A deleted counterparty
    // populates to null, so read the surviving ids defensively.
    const buyerRef = offer.buyer && (offer.buyer._id || offer.buyer);
    const sellerRef = offer.seller && (offer.seller._id || offer.seller);
    const viewer = req.user._id.toString();
    if (String(buyerRef || '') !== viewer && String(sellerRef || '') !== viewer) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    res.json(offer);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/offers/listing/:listingId/buyer - Get buyer's offer for a specific listing
router.get('/listing/:listingId/buyer', auth, async (req, res) => {
  try {
    const offer = await Offer.findOne({
      listing: req.params.listingId,
      buyer: req.user._id,
    })
      .populate('listing', 'title images price currency')
      .sort({ createdAt: -1 });

    res.json(offer || null);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// PATCH /api/offers/:id/accept
// Seller accepts the buyer's original offer (pending → accepted)
// CRITICAL: Sets acceptedPrice = offer.amount
// ============================================================
router.patch('/:id/accept', auth, async (req, res) => {
  try {
    let offer = await Offer.findById(req.params.id);
    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }
    if (offer.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (offer.status !== 'pending') {
      return res.status(400).json({ message: 'Only pending offers can be accepted' });
    }
    if (!assertOfferNotExpired(offer, res)) return;

    // GA-3b: no accepting offers on items that can no longer be purchased.
    if (!(await assertListingPurchasable(offer, res))) return;

    // Claim the transition atomically. Two overlapping accepts both passed the
    // status check above and saved, notifying the buyer twice; the loser's
    // stale document could also overwrite a concurrent buyer counter or
    // decline. The status predicate makes exactly one request the winner.
    const acceptedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const claimedOffer = await Offer.findOneAndUpdate(
      { _id: offer._id, seller: req.user._id, status: 'pending' },
      {
        $set: {
          status: 'accepted',
          acceptedPrice: offer.amount, // The buyer's original offer amount
          acceptedAt: new Date(),
          acceptedBy: 'seller',
          // 24-hour window for accepted offers to purchase
          acceptedUntil,
        },
      },
      { new: true },
    );
    if (!claimedOffer) {
      return res.status(400).json({ message: 'Only pending offers can be accepted' });
    }
    offer = claimedOffer;
    await supersedeOtherAcceptedOffers(offer.listing, offer._id);

    // Notify buyer
    const buyer = await User.findById(offer.buyer);
    if (buyer) {
      buyer.notifications.unshift({
        type: 'offer',
        from: req.user._id,
        listing: offer.listing,
        message: `Your offer of ${offer.currency || 'USD'} ${offer.acceptedPrice} has been accepted! Proceed to purchase.`,
      });
      await buyer.save();
    }

    // TD-2.3: push the buyer so they can act inside the 24h purchase window.
    // Key-gated + never throws; falls back to in-app notification only.
    await pushService.sendToUser(offer.buyer, {
      category: 'offers',
      title: 'Offer accepted! 🎉',
      body: `Your offer of ${offer.currency || 'USD'} ${offer.acceptedPrice} has been accepted. Proceed to purchase.`,
      data: { type: 'offer', offerId: offer._id.toString(), listingId: offer.listing ? offer.listing.toString() : '' },
    });

    await offer.populate(['buyer', 'seller', 'listing']);
    res.json({ offer, finalPrice: offer.acceptedPrice, message: 'Offer accepted.' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// PATCH /api/offers/:id/counter
// Seller counters the buyer's offer/counter
// State machine: pending|buyer_countered → countered
// CRITICAL: Pushes to counterHistory, sets lastCounterBy = 'seller'
// ============================================================
router.patch('/:id/counter', auth, async (req, res) => {
  try {
    const { counterAmount, message } = req.body;
    let offer = await Offer.findById(req.params.id);
    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }

    if (offer.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    // Validate state: seller can counter from pending or buyer_countered
    if (offer.status !== 'pending' && offer.status !== 'buyer_countered') {
      return res.status(400).json({ 
        message: 'Cannot counter in current state: ' + offer.status + '. Seller can counter from pending or buyer_countered states.' 
      });
    }
    if (!assertOfferNotExpired(offer, res)) return;

    // A counter is a live price on the item, so it needs the same purchasable
    // gate as an accept: a sold or out-of-stock listing must not keep
    // negotiating a deal nobody can complete.
    if (!(await assertListingPurchasable(offer, res))) return;

    // Validate counter amount
    const numericCounter = Number(counterAmount);
    if (isNaN(numericCounter) || numericCounter <= 0) {
      return res.status(400).json({ message: 'Invalid counter amount' });
    }
    if (!hasValidPrecision(numericCounter, offer.currency)) {
      return res.status(400).json({
        message: `Counter amount must fit the listing currency (${offer.currency || 'USD'})`,
      });
    }

    // If countering buyer's counter, seller's counter must be higher
    if (offer.status === 'buyer_countered') {
      const buyerCounter = offer.counterAmount || offer.amount;
      if (numericCounter <= buyerCounter) {
        return res.status(400).json({
          message: `Your counter must be higher than the buyer's counter of ${offer.currency || 'USD'} ${buyerCounter}`,
        });
      }
      // GA-3a: the listing-price cap applies here too — the pending branch
      // enforced it but this branch let a seller counter 50x the asking price,
      // creating nonsense negotiation states.
      const listing = await Listing.findById(offer.listing);
      if (listing && numericCounter > listing.price) {
        return res.status(400).json({
          message: `Counter cannot exceed the listing price of ${offer.currency || 'USD'} ${listing.price}`,
        });
      }
    } else {
      // Countering original offer - must be between offer amount and listing price
      const listing = await Listing.findById(offer.listing);
      if (listing && numericCounter > listing.price) {
        return res.status(400).json({
          message: `Counter cannot exceed the listing price of ${offer.currency || 'USD'} ${listing.price}`,
        });
      }
      if (numericCounter <= offer.amount) {
        return res.status(400).json({
          message: `Counter must be higher than the buyer's offer of ${offer.currency || 'USD'} ${offer.amount}`,
        });
      }
    }

    // Atomic transition. Saving the whole document let a stale counter
    // overwrite an accept (or decline) that another request had already
    // committed: the buyer was told the offer was accepted, then found it
    // countered and unusable. Only one transition may win.
    const counteredOffer = await Offer.findOneAndUpdate(
      { _id: offer._id, seller: req.user._id, status: { $in: ['pending', 'buyer_countered'] } },
      {
        $set: {
          status: 'countered',
          counterAmount: numericCounter,
          lastCounterBy: 'seller',
          // Reset 24h expiration window on counter
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
        // CRITICAL: full counter-offer history chain
        $push: {
          counterHistory: {
            amount: numericCounter,
            counteredBy: 'seller',
            message: message || '',
          },
        },
      },
      { new: true },
    );
    if (!counteredOffer) {
      const fresh = await Offer.findById(offer._id).select('status');
      return res.status(400).json({
        message: 'Cannot counter in current state: ' + (fresh ? fresh.status : 'unknown')
          + '. Seller can counter from pending or buyer_countered states.',
      });
    }
    offer = counteredOffer;

    // Notify buyer
    const buyer = await User.findById(offer.buyer);
    if (buyer) {
      buyer.notifications.unshift({
        type: 'offer',
        from: req.user._id,
        listing: offer.listing,
        message: `Seller countered your offer with ${offer.currency || 'USD'} ${numericCounter}`,
      });
      await buyer.save();
    }

    await offer.populate(['buyer', 'seller', 'listing']);
    res.json(offer);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// PATCH /api/offers/:id/buyer-counter
// Buyer counters the seller's counter
// State machine: countered → buyer_countered
// CRITICAL: Pushes to counterHistory, sets lastCounterBy = 'buyer'
// ============================================================
router.patch('/:id/buyer-counter', auth, async (req, res) => {
  try {
    const { counterAmount, message } = req.body;
    let offer = await Offer.findById(req.params.id);
    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }
    if (offer.buyer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (offer.status !== 'countered') {
      return res.status(400).json({ message: 'You can only counter when the seller has countered. Current status: ' + offer.status });
    }
    if (!assertOfferNotExpired(offer, res)) return;

    const numericCounter = Number(counterAmount);
    if (isNaN(numericCounter) || numericCounter <= 0) {
      return res.status(400).json({ message: 'Invalid counter amount' });
    }
    if (!hasValidPrecision(numericCounter, offer.currency)) {
      return res.status(400).json({
        message: `Counter amount must fit the listing currency (${offer.currency || 'USD'})`,
      });
    }

    // Buyer's counter must be:
    // 1. Higher than their original offer (they're increasing their offer)
    // 2. Lower than the seller's counter (they're trying to meet in the middle)
    const sellerCounter = offer.counterAmount || offer.amount;
    if (numericCounter <= offer.amount) {
      return res.status(400).json({
        message: `Your counter must be higher than your original offer of ${offer.currency || 'USD'} ${offer.amount}`,
      });
    }
    if (numericCounter >= sellerCounter) {
      return res.status(400).json({
        message: `Your counter must be lower than the seller's counter of ${offer.currency || 'USD'} ${sellerCounter}. If you agree, use accept instead.`,
      });
    }

    // Atomic transition: accepting the seller's counter and countering again
    // are two ways out of 'countered'. Saving the whole document let both land
    // (two taps), notifying the seller that the counter was accepted while the
    // offer sat in buyer_countered with a stale acceptedPrice.
    const buyerCountered = await Offer.findOneAndUpdate(
      { _id: offer._id, buyer: req.user._id, status: 'countered' },
      {
        $set: {
          status: 'buyer_countered',
          counterAmount: numericCounter,
          lastCounterBy: 'buyer',
          // Reset 24h expiration window on counter
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
        // CRITICAL: full counter-offer history chain
        $push: {
          counterHistory: {
            amount: numericCounter,
            counteredBy: 'buyer',
            message: message || '',
          },
        },
      },
      { new: true },
    );
    if (!buyerCountered) {
      const fresh = await Offer.findById(offer._id).select('status');
      return res.status(400).json({
        message: 'Offer is no longer waiting for a buyer counter (current status: '
          + (fresh ? fresh.status : 'unknown') + ')',
      });
    }
    offer = buyerCountered;

    // Notify seller
    const seller = await User.findById(offer.seller);
    if (seller) {
      seller.notifications.unshift({
        type: 'offer',
        from: req.user._id,
        listing: offer.listing,
        message: `${req.user.name} countered with ${offer.currency || 'USD'} ${numericCounter}`,
      });
      await seller.save();
    }

    await offer.populate(['buyer', 'seller', 'listing']);
    res.json(offer);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// PATCH /api/offers/:id/accept-counter
// Buyer accepts the seller's counter offer
// State machine: countered → accepted
// CRITICAL: Sets acceptedPrice = counterAmount
// ============================================================
router.patch('/:id/accept-counter', auth, async (req, res) => {
  try {
    let offer = await Offer.findById(req.params.id);
    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }
    if (offer.buyer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (offer.status !== 'countered') {
      return res.status(400).json({ message: 'The seller has not made a counter to accept. Current status: ' + offer.status });
    }
    if (!assertOfferNotExpired(offer, res)) return;

    // GA-3b: no accepting counters on items that can no longer be purchased.
    if (!(await assertListingPurchasable(offer, res))) return;

    // Atomic transition (see buyer-counter): accepting and countering again
    // both start from 'countered', so exactly one may commit.
    const acceptedOffer = await Offer.findOneAndUpdate(
      { _id: offer._id, buyer: req.user._id, status: 'countered' },
      {
        $set: {
          status: 'accepted',
          // CRITICAL: the seller's counter amount is the price
          acceptedPrice: offer.counterAmount,
          acceptedAt: new Date(),
          acceptedBy: 'buyer',
          // 24-hour window for accepted offers to purchase
          acceptedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      },
      { new: true },
    );
    if (!acceptedOffer) {
      const fresh = await Offer.findById(offer._id).select('status');
      return res.status(400).json({
        message: 'The seller has not made a counter to accept (current status: '
          + (fresh ? fresh.status : 'unknown') + ')',
      });
    }
    offer = acceptedOffer;
    await supersedeOtherAcceptedOffers(offer.listing, offer._id);

    // Notify seller
    const seller = await User.findById(offer.seller);
    if (seller) {
      seller.notifications.unshift({
        type: 'offer',
        from: req.user._id,
        listing: offer.listing,
        message: `Buyer accepted your counter of ${offer.currency || 'USD'} ${offer.acceptedPrice}. Ready for purchase.`,
      });
      await seller.save();
    }

    await offer.populate(['buyer', 'seller', 'listing']);
    res.json({ offer, message: 'Counter accepted.', finalPrice: offer.acceptedPrice });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// PATCH /api/offers/:id/seller-accept-buyer-counter
// Seller accepts the buyer's counter
// State machine: buyer_countered → accepted
// CRITICAL: Sets acceptedPrice = counterAmount
// ============================================================
router.patch('/:id/seller-accept-buyer-counter', auth, async (req, res) => {
  try {
    let offer = await Offer.findById(req.params.id);
    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }
    if (offer.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (offer.status !== 'buyer_countered') {
      return res.status(400).json({ message: 'Offer is not in buyer_countered state. Current status: ' + offer.status });
    }
    if (!assertOfferNotExpired(offer, res)) return;

    // GA-3b: no accepting counters on items that can no longer be purchased.
    if (!(await assertListingPurchasable(offer, res))) return;

    // Atomic transition: the seller accepting and the buyer countering again
    // both start from 'buyer_countered', so exactly one may commit.
    const acceptedOffer = await Offer.findOneAndUpdate(
      { _id: offer._id, seller: req.user._id, status: 'buyer_countered' },
      {
        $set: {
          status: 'accepted',
          // CRITICAL: the buyer's counter amount is the price
          acceptedPrice: offer.counterAmount,
          acceptedAt: new Date(),
          acceptedBy: 'seller',
          // 24-hour window for accepted offers to purchase
          acceptedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      },
      { new: true },
    );
    if (!acceptedOffer) {
      const fresh = await Offer.findById(offer._id).select('status');
      return res.status(400).json({
        message: 'Offer is not in buyer_countered state (current status: '
          + (fresh ? fresh.status : 'unknown') + ')',
      });
    }
    offer = acceptedOffer;
    await supersedeOtherAcceptedOffers(offer.listing, offer._id);

    // Notify buyer
    const buyer = await User.findById(offer.buyer);
    if (buyer) {
      buyer.notifications.unshift({
        type: 'offer',
        from: req.user._id,
        listing: offer.listing,
        message: `Your counter of ${offer.currency || 'USD'} ${offer.acceptedPrice} has been accepted! Proceed to purchase.`,
      });
      await buyer.save();
    }

    await offer.populate(['buyer', 'seller', 'listing']);
    res.json({ offer, message: 'Buyer counter accepted.', finalPrice: offer.acceptedPrice });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// PATCH /api/offers/:id/seller-accept
// Seller accepts a pending offer (original offer price)
// State machine: pending → accepted
// CRITICAL: Sets acceptedPrice = offer.amount
// ============================================================
router.patch('/:id/seller-accept', auth, async (req, res) => {
  try {
    let offer = await Offer.findById(req.params.id);
    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }
    if (offer.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (offer.status !== 'pending') {
      return res.status(400).json({ message: 'Only pending offers can be accepted' });
    }
    if (!assertOfferNotExpired(offer, res)) return;

    // GA-3b: no accepting offers on items that can no longer be purchased.
    if (!(await assertListingPurchasable(offer, res))) return;

    // Atomic claim (same invariant as /accept): exactly one overlapping accept
    // may win, so the buyer is notified once and a stale save cannot clobber a
    // concurrent counter or decline.
    // Without acceptedUntil the offer NEVER expires: cron expireOffers() and
    // the purchase gates key off it (B4 invariant).
    const acceptedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const claimedOffer = await Offer.findOneAndUpdate(
      { _id: offer._id, seller: req.user._id, status: 'pending' },
      {
        $set: {
          status: 'accepted',
          acceptedPrice: offer.amount, // The buyer's original offer amount
          acceptedAt: new Date(),
          acceptedBy: 'seller',
          acceptedUntil,
        },
      },
      { new: true },
    );
    if (!claimedOffer) {
      return res.status(400).json({ message: 'Only pending offers can be accepted' });
    }
    offer = claimedOffer;
    await supersedeOtherAcceptedOffers(offer.listing, offer._id);

    // Notify buyer
    const buyer = await User.findById(offer.buyer);
    if (buyer) {
      buyer.notifications.unshift({
        type: 'offer',
        from: req.user._id,
        listing: offer.listing,
        message: `Your offer of ${offer.currency || 'USD'} ${offer.acceptedPrice} has been accepted! Proceed to purchase.`,
      });
      await buyer.save();
    }

    await offer.populate(['buyer', 'seller', 'listing']);
    res.json({ offer, message: 'Offer accepted.', finalPrice: offer.acceptedPrice });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// PATCH /api/offers/:id/decline
// State machine: pending|buyer_countered → declined
// ============================================================
router.patch('/:id/decline', auth, async (req, res) => {
  try {
    let offer = await Offer.findById(req.params.id);
    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }

    if (offer.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    if (offer.status !== 'pending' && offer.status !== 'buyer_countered') {
      return res.status(400).json({ message: 'Cannot decline offer in current state: ' + offer.status });
    }

    // Atomic transition: saving the whole document let a stale decline
    // overwrite an accept (or a counter) that another request had already
    // committed, leaving the buyer told "accepted" but holding a declined
    // offer. Only one transition may win, and only the winner notifies.
    const declinedOffer = await Offer.findOneAndUpdate(
      { _id: offer._id, seller: req.user._id, status: { $in: ['pending', 'buyer_countered'] } },
      { $set: { status: 'declined' } },
      { new: true },
    );
    if (!declinedOffer) {
      const fresh = await Offer.findById(offer._id).select('status');
      return res.status(400).json({
        message: 'Cannot decline offer in current state: ' + (fresh ? fresh.status : 'unknown'),
      });
    }
    offer = declinedOffer;

    // Notify buyer
    const buyer = await User.findById(offer.buyer);
    if (buyer) {
      const displayAmount = offer.counterAmount || offer.amount;
      buyer.notifications.unshift({
        type: 'offer',
        from: req.user._id,
        listing: offer.listing,
        message: `Your ${offer.counterAmount ? 'counter of ' + (offer.currency || 'USD') + ' ' + displayAmount : 'offer of ' + (offer.currency || 'USD') + ' ' + offer.amount} has been declined.`,
      });
      await buyer.save();
    }

    res.json(offer);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// PATCH /api/offers/:id/complete
// Mark offer as completed after purchase
// State machine: accepted → completed
// ============================================================
router.patch('/:id/complete', auth, async (req, res) => {
  try {
    let offer = await Offer.findById(req.params.id);
    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }

    // Only buyer or seller can complete
    if (offer.buyer.toString() !== req.user._id.toString() &&
        offer.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    if (offer.status !== 'accepted') {
      return res.status(400).json({ message: 'Only accepted offers can be completed' });
    }
    // `acceptedUntil` is the purchase window the accept paths set; ignoring it
    // let a buyer complete a negotiation that died days ago.
    if (offer.acceptedUntil && new Date(offer.acceptedUntil).getTime() < Date.now()) {
      return res.status(409).json({
        message: 'This offer expired. The purchase window has closed.',
        code: 'OFFER_EXPIRED',
      });
    }

    let transaction = null;
    if (req.body.transactionId) {
      if (!isValidObjectId(req.body.transactionId)) {
        return res.status(400).json({ message: 'Invalid transaction ID' });
      }
      transaction = await Transaction.findById(req.body.transactionId)
        .select('listing buyer seller');
      // Linking an unrelated order would permanently attach a forged receipt
      // to this negotiation and misstate which sale the offer produced.
      if (!transaction
        || String(transaction.listing) !== String(offer.listing)
        || String(transaction.buyer) !== String(offer.buyer)
        || String(transaction.seller) !== String(offer.seller)) {
        return res.status(400).json({ message: 'Transaction does not belong to this offer' });
      }
    }

    const completedOffer = await Offer.findOneAndUpdate(
      { _id: offer._id, status: 'accepted' },
      {
        $set: {
          status: 'completed',
          ...(transaction ? { transaction: transaction._id } : {}),
        },
      },
      { new: true },
    );
    if (!completedOffer) {
      return res.status(400).json({ message: 'Only accepted offers can be completed' });
    }
    offer = completedOffer;

    res.json(offer);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;