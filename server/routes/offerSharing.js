const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { auth } = require('../middleware/auth');
const Offer = require('../models/Offer');
const Listing = require('../models/Listing');
const { isValidObjectId } = require('../utils/validators');
const { roundToCurrency } = require('../utils/money');

// A share fans out into one offer document per recipient, so the recipient
// list is bounded: an unbounded array let one request write thousands of offers.
const MAX_SHARE_RECIPIENTS = 50;

// GET /api/offer-sharing/stats - Get sharing statistics
router.get('/stats', auth, async (req, res) => {
  try {
    // Get user's offers
    const offers = await Offer.find({ seller: req.user._id });
    const sharedOffers = offers.filter(o => o.sharedWithLikers);
    
    res.json({
      totalOffers: offers.length,
      sharedOffers: sharedOffers.length,
      totalShares: offers.reduce((sum, o) => sum + (o.likesCount || 0), 0),
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch sharing stats' });
  }
});

// POST /api/offer-sharing/to-likers/:listingId - Share offer with all likers
router.post('/to-likers/:listingId', auth, async (req, res) => {
  try {
    const { listingId } = req.params;
    const { discountType, discountValue } = req.body;

    const listing = await Listing.findById(listingId);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    if (listing.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized to share this listing' });
    }

    // GA-7: discount sanity (parity with POST /api/offers/to-likers).
    // discountValue:200 produced a NEGATIVE offer amount (500), and
    // discountValue:100 produced a $0 free-item offer.
    const offerDiscountType = discountType || 'percentage';
    if (!['percentage', 'fixed'].includes(offerDiscountType)) {
      return res.status(400).json({ message: 'discountType must be "percentage" or "fixed"' });
    }
    const numericDiscount = Number(discountValue === undefined || discountValue === null || discountValue === '' ? 10 : discountValue);
    if (!Number.isFinite(numericDiscount) || numericDiscount <= 0) {
      return res.status(400).json({ message: 'discountValue must be a positive number' });
    }
    if (offerDiscountType === 'percentage' && numericDiscount > 90) {
      return res.status(400).json({ message: 'Percentage discount cannot exceed 90%' });
    }
    if (offerDiscountType === 'fixed' && numericDiscount >= listing.price) {
      return res.status(400).json({ message: 'Fixed discount must be less than the listing price' });
    }

    // GA-7c: likers must not be handed offers on items that can no longer
    // be purchased. An out-of-stock listing is just as unbuyable as a sold one.
    if (listing.status !== 'active' || !listing.available || listing.sold
      || (listing.quantity !== undefined && Number(listing.quantity) <= 0)) {
      return res.status(400).json({ message: 'Listing is no longer available' });
    }

    // Create offers for all likers
    // Repeat shares used to pile a second live offer onto every liker, so a
    // buyer saw duplicate negotiations for one item. Skip anyone who already
    // holds a live offer, and never offer the seller their own item.
    const likerIds = [...new Set((listing.likes || []).map(String))]
      .filter((id) => id !== String(req.user._id));
    const activeOffers = await Offer.find({
      listing: listingId,
      buyer: { $in: likerIds },
      status: { $in: ['pending', 'countered', 'buyer_countered', 'accepted'] },
    }).select('buyer').lean();
    const alreadyHasOffer = new Set(activeOffers.map((o) => String(o.buyer)));
    const likers = likerIds.filter((id) => !alreadyHasOffer.has(id));
    const offers = [];

    for (const likerId of likers) {
      // The offered price is money in the listing's currency: a ¥9999 lot at
      // 10% off is ¥8999, not ¥8999.1 (which cannot be charged in yen).
      const amount = offerDiscountType === 'percentage'
        ? roundToCurrency(listing.price * (1 - numericDiscount / 100), listing.currency || 'USD')
        : roundToCurrency(listing.price - numericDiscount, listing.currency || 'USD');
      const offer = await Offer.create({
        listing: listingId,
        seller: req.user._id,
        buyer: likerId,
        amount,
        originalPrice: listing.price,
        status: 'pending',
        sharedWithLikers: true,
        discountType: offerDiscountType,
        discountValue: numericDiscount,
        currency: listing.currency || 'USD',
      });
      offers.push(offer);
    }
    
    // Mark listing as having shared offers
    listing.offerSharedAt = new Date();
    await listing.save();
    
    res.json({
      message: `Offers shared with ${offers.length} likers`,
      offersCount: offers.length,
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to share offers' });
  }
});

// POST /api/offer-sharing/bundle/:listingIds - Create bundle offer for multiple listings
router.post('/bundle', auth, async (req, res) => {
  try {
    const { listingIds, buyerId } = req.body;

    // A string of length >= 2 used to sail through the length check and then
    // crash on `$in` (CastError -> 500).
    if (!Array.isArray(listingIds) || listingIds.length < 2) {
      return res.status(400).json({ message: 'At least 2 listings required for bundle' });
    }
    if (listingIds.some((id) => !isValidObjectId(id))) {
      return res.status(400).json({ message: 'listingIds contains an invalid id' });
    }

    // GA-7d: a bundle offer is an offer TO a buyer — without a valid buyer
    // id the create either 500s (ValidationError) or silently mangles the
    // recipient.
    if (!buyerId) {
      return res.status(400).json({ message: 'buyerId is required' });
    }
    if (!mongoose.Types.ObjectId.isValid(buyerId)) {
      return res.status(400).json({ message: 'buyerId must be a valid id' });
    }
    // A bundle offer is addressed TO a buyer; offering it to yourself created
    // a self-negotiation nobody can accept.
    if (String(buyerId) === String(req.user._id)) {
      return res.status(400).json({ message: 'Cannot create a bundle offer for yourself' });
    }

    // Verify all listings belong to user
    const listings = await Listing.find({ _id: { $in: listingIds } });
    if (listings.length !== listingIds.length) {
      return res.status(400).json({ message: 'One or more bundled listings were not found' });
    }
    const allBelongToUser = listings.every(l => l.seller.toString() === req.user._id.toString());
    if (!allBelongToUser) {
      return res.status(403).json({ message: 'Can only bundle your own listings' });
    }

    // GA-7e: every item in the bundle must still be purchasable — bundling
    // sold, draft, paused or out-of-stock items produces an offer the buyer
    // can never complete.
    const unavailable = listings.filter((l) => l.status !== 'active' || l.sold || !l.available
      || (l.quantity !== undefined && Number(l.quantity) <= 0));
    if (unavailable.length > 0) {
      return res.status(400).json({ message: 'One or more bundled listings are no longer available' });
    }

    // One bundle is sold for one price in one currency: summing a EUR price and
    // a USD price produced a number that was neither, labelled with the first
    // listing's currency.
    const currenciesUsed = new Set(listings.map((l) => String(l.currency || 'USD').toUpperCase()));
    if (currenciesUsed.size > 1) {
      return res.status(400).json({ message: 'Bundled listings must share one currency' });
    }
    const bundleCurrency = [...currenciesUsed][0];

    const totalAmount = listings.reduce((sum, l) => sum + l.price, 0);
    const bundleDiscount = 0.9; // 10% discount on bundles
    const bundleAmount = roundToCurrency(totalAmount * bundleDiscount, bundleCurrency);

    const offer = await Offer.create({
      listing: listingIds[0], // Primary listing
      seller: req.user._id,
      buyer: buyerId,
      amount: bundleAmount,
      originalPrice: totalAmount,
      status: 'pending',
      isBundle: true,
      bundleItems: listingIds,
      currency: bundleCurrency,
    });

    res.json(offer);
  } catch (error) {
    res.status(500).json({ message: 'Failed to create bundle offer' });
  }
});

// POST /api/offer-sharing/share/:offerId - Share a specific offer
router.post('/share/:offerId', auth, async (req, res) => {
  try {
    const { offerId } = req.params;
    const { friendIds } = req.body;

    // GA-7f: friendIds must be a non-empty array of valid ids — a missing
    // value used to 500 (TypeError on for..of) and garbage ids 500'd on cast.
    if (!Array.isArray(friendIds) || friendIds.length === 0) {
      return res.status(400).json({ message: 'friendIds must be a non-empty array' });
    }
    if (friendIds.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
      return res.status(400).json({ message: 'friendIds contains an invalid id' });
    }

    // Two entries for the same friend used to create two identical offers, and
    // the seller could "share" an offer with themselves.
    const uniqueFriendIds = [...new Set(friendIds.map(String))]
      .filter((id) => id !== String(req.user._id));
    if (uniqueFriendIds.length === 0) {
      return res.status(400).json({ message: 'friendIds must include at least one other user' });
    }
    if (uniqueFriendIds.length > MAX_SHARE_RECIPIENTS) {
      return res.status(400).json({
        message: `A share can be sent to at most ${MAX_SHARE_RECIPIENTS} people at once`,
      });
    }

    const offer = await Offer.findById(offerId);
    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }

    if (offer.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized to share this offer' });
    }

    // Only a live price can be passed on. Sharing a declined, expired or
    // completed offer re-issued a dead negotiation as fresh pending offers to
    // friends at a price the seller had already refused.
    if (!['pending', 'countered', 'buyer_countered', 'accepted'].includes(offer.status)) {
      return res.status(400).json({ message: `This offer is ${offer.status} and can no longer be shared` });
    }

    // The price being shared must still be buyable: sharing a dead listing
    // notified friends and created offers nothing could ever be purchased from.
    const shareListing = await Listing.findById(offer.listing)
      .select('status available sold quantity currency');
    if (!shareListing || shareListing.status !== 'active' || !shareListing.available
      || shareListing.sold
      || (shareListing.quantity !== undefined && Number(shareListing.quantity) <= 0)) {
      return res.status(400).json({ message: 'Listing is no longer available' });
    }
    
    // Create new offers for friends
    const newOffers = [];
    for (const friendId of uniqueFriendIds) {
      const newOffer = await Offer.create({
        listing: offer.listing,
        seller: offer.seller,
        buyer: friendId,
        amount: offer.amount,
        // A shared deal keeps its own currency: defaulting to USD turned a
        // €32 offer into a $32 charge the seller never agreed to.
        currency: offer.currency || shareListing.currency || 'USD',
        originalPrice: offer.originalPrice,
        status: 'pending',
        sharedFromOffer: offer._id,
      });
      newOffers.push(newOffer);
    }
    
    res.json({
      message: `Offer shared with ${newOffers.length} friends`,
      offers: newOffers,
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to share offer' });
  }
});

module.exports = router;