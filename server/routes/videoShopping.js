const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { isValidObjectId } = require('../utils/validators');
const Video = require('../models/Video');
const Listing = require('../models/Listing');

const isHttpUrl = (value) => {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
};

// GET /api/video-shopping - Get all videos for current user
router.get('/', auth, async (req, res) => {
  try {
    const videos = await Video.find({ seller: req.user._id })
      .populate('listing', 'title price currency images')
      .sort({ createdAt: -1 });
    res.json(videos);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch videos' });
  }
});

// GET /api/video-shopping/public - Get public videos feed
router.get('/public', auth, async (req, res) => {
  try {
    const videos = await Video.find({ isPublic: true, status: 'active' })
      .populate('listing', 'title price currency images status available sold')
      .populate('seller', 'name avatar')
      .sort({ 'analytics.views': -1 })
      .limit(50);
    // A video outlives the listing it sells: once the item is deleted or
    // unpublished there is no page to land on, and serving the video leaked
    // the hidden item's photos from the feed.
    res.json(videos.filter((video) => video.listing
      && !['draft', 'deleted'].includes(video.listing.status)));
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch public videos' });
  }
});

// POST /api/video-shopping/upload - Upload new video
router.post('/upload', auth, async (req, res) => {
  try {
    const { listingId, videoUrl, thumbnailUrl, duration, title, description, effects, tags } = req.body;

    // Hostile-input guard: an uncastable listingId (123, {}, "abc") used to
    // reach findById() and throw a CastError -> 500.
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listingId' });
    }
    if (!isHttpUrl(videoUrl)) {
      return res.status(400).json({ message: 'A valid http(s) video URL is required' });
    }
    if (thumbnailUrl !== undefined && thumbnailUrl !== null && thumbnailUrl !== '' && !isHttpUrl(thumbnailUrl)) {
      return res.status(400).json({ message: 'thumbnailUrl must be a valid http(s) URL' });
    }
    if (duration !== undefined && duration !== null
      && (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0 || duration > 86400)) {
      return res.status(400).json({ message: 'duration must be a number between 0 and 86400 seconds' });
    }
    if (title !== undefined && title !== null && typeof title !== 'string') {
      return res.status(400).json({ message: 'title must be a string' });
    }
    if (description !== undefined && description !== null && typeof description !== 'string') {
      return res.status(400).json({ message: 'description must be a string' });
    }
    // The update route already bounds these; the create route stored an
    // arbitrarily long title and thousands of tags in the document, which is
    // then returned in full by every feed and detail read.
    if (title !== undefined && title !== null && title.trim().length > 200) {
      return res.status(400).json({ message: 'title must be at most 200 characters' });
    }
    if (description !== undefined && description !== null && description.length > 5000) {
      return res.status(400).json({ message: 'description must be at most 5000 characters' });
    }
    for (const [field, value] of [['effects', effects], ['tags', tags]]) {
      if (value === undefined || value === null) continue;
      if (!Array.isArray(value) || value.length > 20
        || value.some((item) => typeof item !== 'string' || item.length > 50)) {
        return res.status(400).json({ message: `${field} must be an array of at most 20 strings of at most 50 characters` });
      }
    }

    const listing = await Listing.findById(listingId);
    if (!listing || ['draft', 'deleted'].includes(listing.status)) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    if (listing.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'You can only create videos for your own listings' });
    }

    const video = await Video.create({
      listing: listingId,
      seller: req.user._id,
      videoUrl: videoUrl.trim(),
      thumbnailUrl: thumbnailUrl || '',
      duration: duration || 0,
      title: (title && title.trim()) || listing.title,
      description: description || '',
      effects: effects || [],
      tags: tags || [],
      status: 'processing'
    });

    res.status(201).json(video);
  } catch (error) {
    res.status(500).json({ message: 'Failed to upload video' });
  }
});

// GET /api/video-shopping/:id - Get single video
router.get('/:id', auth, async (req, res) => {
  try {
    const video = await Video.findById(req.params.id)
      .populate('listing', 'title price currency images')
      .populate('seller', 'name avatar');
    
    if (!video) {
      return res.status(404).json({ message: 'Video not found' });
    }

    // Unlisted and not-yet-approved videos are owner-only: a signed-in
    // stranger used to be able to read any video by id.
    const ownerId = video.seller && video.seller._id ? String(video.seller._id) : String(video.seller);
    if (ownerId !== String(req.user._id) && (!video.isPublic || video.status !== 'active')) {
      return res.status(404).json({ message: 'Video not found' });
    }

    // Atomic counter: read-modify-write lost concurrent views and could throw
    // a VersionError (500) when two reads saved the same document.
    await Video.updateOne({ _id: video._id }, { $inc: { 'analytics.views': 1 } });
    video.analytics.views = (Number(video.analytics.views) || 0) + 1;

    res.json(video);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch video' });
  }
});

// PUT /api/video-shopping/:id - Update video
router.put('/:id', auth, async (req, res) => {
  try {
    // Hostile-input guard. The raw body was previously passed straight into
    // findOneAndUpdate(), which (a) allowed a client to overwrite ANY field
    // (seller, status, analytics), and (b) crashed: `title: {}` fails casting,
    // and an ARRAY body is interpreted by Mongoose as an aggregation pipeline
    // and rejected by the server ("Each element of the 'pipeline' array must be
    // an object"). Only owner-editable fields are accepted, each type-checked.
    if (Array.isArray(req.body) || req.body === null || typeof req.body !== 'object') {
      return res.status(400).json({ message: 'Invalid request body' });
    }
    const update = {};
    for (const field of ['title', 'description', 'thumbnailUrl']) {
      const value = req.body[field];
      if (value === undefined) continue;
      if (typeof value !== 'string') {
        return res.status(400).json({ message: `${field} must be a string` });
      }
      // Bounds and URL shape: a `javascript:` thumbnail was stored verbatim
      // and an arbitrarily long title/description was accepted.
      if (field === 'title' && value.length > 200) {
        return res.status(400).json({ message: 'title must be at most 200 characters' });
      }
      if (field === 'description' && value.length > 5000) {
        return res.status(400).json({ message: 'description must be at most 5000 characters' });
      }
      if (field === 'thumbnailUrl' && value !== '' && !isHttpUrl(value)) {
        return res.status(400).json({ message: 'thumbnailUrl must be a valid http(s) URL' });
      }
      update[field] = value;
    }
    for (const field of ['effects', 'tags']) {
      const value = req.body[field];
      if (value === undefined) continue;
      if (!Array.isArray(value) || value.length > 20
        || value.some((item) => typeof item !== 'string' || item.length > 50)) {
        return res.status(400).json({ message: `${field} must be an array of at most 20 strings of at most 50 characters` });
      }
      update[field] = value;
    }
    if (req.body.isPublic !== undefined) {
      if (typeof req.body.isPublic !== 'boolean') {
        return res.status(400).json({ message: 'isPublic must be a boolean' });
      }
      update.isPublic = req.body.isPublic;
    }
    if (req.body.duration !== undefined) {
      if (typeof req.body.duration !== 'number' || !Number.isFinite(req.body.duration)
        || req.body.duration < 0 || req.body.duration > 86400) {
        return res.status(400).json({ message: 'duration must be a number between 0 and 86400 seconds' });
      }
      update.duration = req.body.duration;
    }

    const video = await Video.findOneAndUpdate(
      { _id: req.params.id, seller: req.user._id },
      update,
      { new: true }
    );

    if (!video) {
      return res.status(404).json({ message: 'Video not found or not authorized' });
    }

    res.json(video);
  } catch (error) {
    res.status(500).json({ message: 'Failed to update video' });
  }
});

// DELETE /api/video-shopping/:id - Delete video
router.delete('/:id', auth, async (req, res) => {
  try {
    const video = await Video.findOneAndDelete({ _id: req.params.id, seller: req.user._id });
    
    if (!video) {
      return res.status(404).json({ message: 'Video not found or not authorized' });
    }

    res.json({ message: 'Video deleted' });
  } catch (error) {
    res.status(500).json({ message: 'Failed to delete video' });
  }
});

// POST /api/video-shopping/:id/like - Like a video (one like per account)
router.post('/:id/like', auth, async (req, res) => {
  try {
    // Atomic and idempotent: the old read-increment-save let one account like
    // the same clip on every tap, and two simultaneous likes both wrote the
    // same number so one was lost.
    const liked = await Video.findOneAndUpdate(
      { _id: req.params.id, likedBy: { $ne: req.user._id } },
      { $addToSet: { likedBy: req.user._id }, $inc: { 'analytics.likes': 1 } },
      { new: true },
    ).select('analytics');
    if (liked) {
      return res.json({ likes: liked.analytics.likes, liked: true });
    }

    const video = await Video.findById(req.params.id).select('analytics');
    if (!video) {
      return res.status(404).json({ message: 'Video not found' });
    }
    res.json({ likes: video.analytics.likes, liked: false });
  } catch (error) {
    res.status(500).json({ message: 'Failed to like video' });
  }
});

// POST /api/video-shopping/:id/share - Share a video
router.post('/:id/share', auth, async (req, res) => {
  try {
    // $inc is one atomic write; the old load-then-save lost simultaneous shares.
    const video = await Video.findOneAndUpdate(
      { _id: req.params.id },
      { $inc: { 'analytics.shares': 1 } },
      { new: true },
    ).select('analytics');
    if (!video) {
      return res.status(404).json({ message: 'Video not found' });
    }

    res.json({ shares: video.analytics.shares });
  } catch (error) {
    res.status(500).json({ message: 'Failed to share video' });
  }
});

// GET /api/video-shopping/analytics/:id - Get video analytics
router.get('/analytics/:id', auth, async (req, res) => {
  try {
    const video = await Video.findOne({ _id: req.params.id, seller: req.user._id });
    
    if (!video) {
      return res.status(404).json({ message: 'Video not found' });
    }

    res.json(video.analytics);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch analytics' });
  }
});

module.exports = router;