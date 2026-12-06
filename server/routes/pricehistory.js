const express = require('express');
const router = express.Router();
const PriceHistory = require('../models/PriceHistory');
const { auth } = require('../middleware/auth');
const { isValidObjectId } = require('../utils/validators');

// POST /api/pricehistory - Track price change (listing seller only: this is
// buyer-facing proof and drives price-drop notifications, so strangers must
// not be able to forge fake drops on another seller's listing).
router.post('/', auth, async (req, res) => {
  try {
    const { listingId, price } = req.body;
    // A malformed body id reached Listing.findById as a CastError -> 500;
    // the global ObjectId rule only validates URL params.
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listingId', param: 'listingId' });
    }
    // Number(true) is 1 and Number([5]) is 5, so coercing blindly let
    // non-numeric JSON record a real price (and a fake "drop"). Only a number
    // or a numeric string is a price.
    const numericPrice = typeof price === 'number'
      ? price
      : (typeof price === 'string' && price.trim() !== '' ? Number(price) : NaN);
    if (!Number.isFinite(numericPrice) || numericPrice < 1) {
      return res.status(400).json({ message: 'Price must be a number of at least 1' });
    }
    const Listing = require('../models/Listing');
    const listing = await Listing.findById(listingId);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    if (listing.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Only the listing seller can record price history' });
    }
    // GET refuses draft/deleted listings, so accepting a write for one would
    // create buyer-facing price-drop evidence nobody can retrieve.
    if (['draft', 'deleted'].includes(listing.status)) {
      return res.status(400).json({ message: 'Price history is unavailable for draft or deleted listings' });
    }
    // Re-saving the listing after an unrelated edit re-sent the same price and
    // appended a row for a change that never happened. Duplicates pushed the
    // genuine earlier changes out of the fixed window the listing page shows,
    // so an unchanged price is answered with the row that already records it.
    const latest = await PriceHistory.findOne({ listing: listingId }).sort({ createdAt: -1 });
    if (latest && Number(latest.price) === numericPrice) {
      return res.status(200).json(latest);
    }

    // A listing's history is unbounded by design otherwise: the seller can
    // post to this route in a loop and grow the collection without limit.
    // Keep the newest PRICE_HISTORY_MAX rows.
    const PRICE_HISTORY_MAX = 100;
    const existing = await PriceHistory.countDocuments({ listing: listingId });
    if (existing >= PRICE_HISTORY_MAX) {
      const stale = await PriceHistory.find({ listing: listingId })
        .sort({ createdAt: 1 })
        .limit(existing - PRICE_HISTORY_MAX + 1)
        .select('_id');
      if (stale.length) {
        await PriceHistory.deleteMany({ _id: { $in: stale.map((row) => row._id) } });
      }
    }
    const record = await PriceHistory.create({ listing: listingId, price: numericPrice });
    res.status(201).json(record);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/pricehistory/:listingId - Get price history for a listing
// A draft or soft-deleted listing is not publicly retrievable (the catalog
// and GET /api/listings/:id both refuse it), so its price history — which
// still reveals the title's price moves — must not be served either.
router.get('/:listingId', async (req, res) => {
  try {
    // A malformed id reached findById and its CastError was answered as 500.
    if (!isValidObjectId(req.params.listingId)) {
      return res.status(400).json({ message: 'Invalid listingId', param: 'listingId' });
    }
    const Listing = require('../models/Listing');
    const listing = await Listing.findById(req.params.listingId).select('_id status');
    if (!listing || ['draft', 'deleted'].includes(listing.status)) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    // Price points only: who recorded the change and how many shoppers were
    // notified are internal facts, and this payload is public.
    const history = await PriceHistory.find({ listing: req.params.listingId })
      .select('price oldPrice newPrice reason createdAt')
      .sort({ createdAt: -1 })
      .limit(20);
    res.json(history);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;