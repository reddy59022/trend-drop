const express = require('express');
const router = express.Router();
const RecentlyViewed = require('../models/RecentlyViewed');
const { auth } = require('../middleware/auth');
const { asNumber, isValidObjectId } = require('../utils/validators');

// POST /api/recently-viewed/:listingId - Record a view
router.post('/:listingId', auth, async (req, res) => {
  try {
    const { listingId } = req.params;

    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listingId' });
    }

    // The listing must exist and be publicly retrievable: a missing, draft or
    // soft-deleted id used to be stored as a dangling row (GET then had to
    // filter the nulls out). A SOLD or paused listing is still a legitimate
    // view — a shopper opens the item they just bought — so it is recorded and
    // rendered with its sold badge like the catalog does.
    const Listing = require('../models/Listing');
    const listing = await Listing.findById(listingId).select('_id status');
    if (!listing || ['draft', 'deleted'].includes(listing.status)) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // Check-then-create: return 200 "Already viewed" when a record exists.
    // (The unique index below is a backstop for races — two concurrent
    // creates can still race past the check, in which case the loser's
    // duplicate-key error maps to the same 200 response.)
    //
    // TDD R31-1: a re-view must REFRESH viewedAt. The history endpoint sorts
    // by viewedAt descending, so without this the "Recently Viewed" page
    // showed first-view order forever — re-visiting an item never surfaced
    // it again at the top. The API contract is unchanged: a re-view stays a
    // 200 "Already viewed" acknowledgement and never creates a second record.
    const refreshed = await RecentlyViewed.findOneAndUpdate(
      { userId: req.user._id, listingId },
      { $set: { viewedAt: new Date() } },
      { new: true }
    );
    if (refreshed) {
      return res.status(200).json({ success: true, message: 'Already viewed' });
    }

    const recentView = new RecentlyViewed({
      userId: req.user._id,
      listingId,
    });

    await recentView.save();

    // The history is otherwise unbounded: one account browsing the catalog
    // grows this collection forever (the read only shows 50 of them). Keep the
    // newest HISTORY_MAX entries, like the other per-user lists are capped.
    const HISTORY_MAX = 200;
    const total = await RecentlyViewed.countDocuments({ userId: req.user._id });
    if (total > HISTORY_MAX) {
      const stale = await RecentlyViewed.find({ userId: req.user._id })
        .sort({ viewedAt: 1 })
        .limit(total - HISTORY_MAX)
        .select('_id');
      if (stale.length) {
        await RecentlyViewed.deleteMany({ _id: { $in: stale.map((row) => row._id) } });
      }
    }

    res.status(201).json({ success: true });
  } catch (error) {
    // Duplicate key error is expected - user already viewed this item
    // (race between the check above and the insert; unique index wins).
    if (error.code === 11000) {
      return res.status(200).json({ success: true, message: 'Already viewed' });
    }
    res.status(500).json({ message: 'Failed to record view' });
  }
});

// GET /api/recently-viewed - Get user's recently viewed listings
router.get('/', auth, async (req, res) => {
  try {
    // Clamp the page size to the platform max (50) — an unbounded ?limit lets
    // a caller pull the entire history in one request (resource exhaustion).
    // Canonical pattern from routes/trends.js; a non-numeric limit falls back
    // to the 20 default instead of reaching .limit() as NaN.
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));

    // Drop entries whose listing was since deleted (populate resolves to null):
    // a null in the array crashes/shrinks the client grid. Same self-heal the
    // wishlist endpoint performs (see routes/wishlist.js).
    //
    // The page is filled AFTER that filter, not by the query's `.limit()`: a run
    // of removed listings at the top of the history used to consume the whole
    // page and answer an empty list while valid (older) items still existed.
    const PAGE = 50; // the history itself is capped at 200 rows (POST /:listingId)
    const items = [];
    let skip = 0;
    while (items.length < limit && skip < PAGE * 4) {
      // eslint-disable-next-line no-await-in-loop
      const recentViews = await RecentlyViewed.find({ userId: req.user._id })
        .sort({ viewedAt: -1 })
        .skip(skip)
        .limit(PAGE)
        .populate('listingId', 'title price currency images available category status');
      if (recentViews.length === 0) break;
      for (const view of recentViews) {
        const listing = view.listingId;
        if (listing && !['draft', 'deleted'].includes(listing.status)) items.push(listing);
        if (items.length === limit) break;
      }
      skip += recentViews.length;
      if (recentViews.length < PAGE) break;
    }

    res.json({ items });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch recently viewed' });
  }
});

// DELETE /api/recently-viewed/clear - Clear user's view history
router.delete('/clear', auth, async (req, res) => {
  try {
    await RecentlyViewed.deleteMany({ userId: req.user._id });
    res.json({ message: 'View history cleared' });
  } catch (error) {
    res.status(500).json({ message: 'Failed to clear history' });
  }
});

// DELETE /api/recently-viewed/:listingId - Remove specific listing from history
router.delete('/:listingId', auth, async (req, res) => {
  try {
    // CastError from an unvalidated param surfaced as a 500.
    if (!isValidObjectId(req.params.listingId)) {
      return res.status(400).json({ message: 'Invalid listingId' });
    }
    await RecentlyViewed.deleteOne({
      userId: req.user._id,
      listingId: req.params.listingId,
    });
    res.json({ message: 'Removed from history' });
  } catch (error) {
    res.status(500).json({ message: 'Failed to remove' });
  }
});

module.exports = router;