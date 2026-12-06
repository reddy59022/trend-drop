const express = require('express');
const router = express.Router();
const Wishlist = require('../models/Wishlist');
const Listing = require('../models/Listing');
const { auth } = require('../middleware/auth');
const { isValidObjectId } = require('../utils/validators');

// Every wishlist entry lives in one array on one document (Mongo caps a
// document at 16MB) and the list is fully populated on each read. Without a
// cap any account could grow it until writes failed.
const MAX_WISHLIST_ITEMS = 500;

// GET /api/wishlist - Get user's wishlist
router.get('/', auth, async (req, res) => {
  try {
    let wishlist = await Wishlist.findOne({ user: req.user._id })
      .populate({ path: 'items.listing', populate: { path: 'seller', select: 'name avatar' } });
    if (!wishlist) wishlist = { items: [] };
    // GA-2 self-heal: entries written before the listingId guard (or with a
    // missing listing) would 500 the client render — drop them from the view.
    // Hidden listings (draft/soft-deleted) must not appear even if they were
    // wishlisted before the seller unpublished them.
    res.json((wishlist.items || []).filter(
      (i) => i.listing && !['draft', 'deleted'].includes(i.listing.status),
    ));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/wishlist - Add item to wishlist
router.post('/', auth, async (req, res) => {
  try {
    const { listingId } = req.body;

    // GA-2: a wishlist entry MUST reference a listing. Without this guard a
    // missing id silently created a listing-less entry, and every subsequent
    // add/remove for that user 500s on `i.listing.toString()` (TypeError) —
    // the wishlist became permanently unusable.
    if (!listingId) {
      return res.status(400).json({ message: 'listingId is required' });
    }
    // Hostile-input guard: `123` (or "abc", {}, []) passes the truthiness check
    // above but cannot be cast, so findById() threw a CastError -> 500.
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listingId' });
    }

    const listing = await Listing.findById(listingId).select('_id status');
    // Do not confirm the existence of unpublished or removed listings.
    if (!listing || ['draft', 'deleted'].includes(listing.status)) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // Ensure the row exists without a findOne-then-create race. Two concurrent
    // first adds used to both miss findOne and insert; the unique user index
    // rejected the loser with E11000, surfacing as a 500.
    try {
      await Wishlist.updateOne(
        { user: req.user._id },
        { $setOnInsert: { user: req.user._id, items: [] } },
        { upsert: true },
      );
    } catch (error) {
      // Concurrent upserts can both attempt the insert; the winner's row is
      // all this request needs.
      if (error.code !== 11000) throw error;
    }
    // Idempotent append: only the first add of this listing is stored, and the
    // cap rides in the same atomic update (every entry lives in one array on
    // one 16MB-limited document). Re-adding a saved listing is a no-op and
    // never counts as growth, so it is never refused.
    const appended = await Wishlist.updateOne(
      {
        user: req.user._id,
        'items.listing': { $ne: listingId },
        $expr: { $lt: [{ $size: { $ifNull: ['$items', []] } }, MAX_WISHLIST_ITEMS] },
      },
      { $push: { items: { listing: listingId } } },
    );
    if (appended.modifiedCount === 0) {
      // Either the listing was already saved (fine) or the wishlist is full.
      const alreadySaved = (await Wishlist.countDocuments({ user: req.user._id, 'items.listing': listingId })) > 0;
      if (!alreadySaved) {
        return res.status(400).json({
          message: `Your wishlist is limited to ${MAX_WISHLIST_ITEMS} items`,
        });
      }
    }
    res.json({ message: 'Added to wishlist' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /api/wishlist/:listingId - Remove from wishlist
router.delete('/:listingId', auth, async (req, res) => {
  try {
    const { listingId } = req.params;
    // ATOMIC REMOVAL: un-hearting several cards quickly fires one DELETE per
    // card. A read-modify-save here lost that race with Mongoose's optimistic
    // concurrency (VersionError → 500) and the item reappeared; $pull is one
    // atomic update, so every removal wins and legacy entries with no listing
    // are left untouched.
    if (isValidObjectId(listingId)) {
      await Wishlist.updateOne(
        { user: req.user._id },
        { $pull: { items: { listing: listingId } } },
      );
    }
    // An id that cannot match removes nothing — same contract as before.
    res.json({ message: 'Removed from wishlist' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/wishlist/check/:listingId - Check if in wishlist
router.get('/check/:listingId', auth, async (req, res) => {
  try {
    const wishlist = await Wishlist.findOne({ user: req.user._id });
    const inWishlist = wishlist
      ? wishlist.items.some(i => i.listing && i.listing.toString() === req.params.listingId)
      : false;
    res.json({ inWishlist });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;