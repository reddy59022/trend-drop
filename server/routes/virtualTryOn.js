const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const VirtualTryOn = require('../models/VirtualTryOn');
const Listing = require('../models/Listing');
const User = require('../models/User');
const { isValidObjectId } = require('../utils/validators');

// GET /api/virtual-try-on - Get user's try-on history
router.get('/', auth, async (req, res) => {
  try {
    const tryOns = await VirtualTryOn.find({ userId: req.user._id })
      .populate('listingId', 'title images price category')
      .sort({ createdAt: -1 })
      .limit(50);
    
    res.json(tryOns);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch try-on history' });
  }
});

// GET /api/virtual-try-on/settings - Get virtual try-on feature settings
router.get('/settings', async (req, res) => {
  try {
    res.json({
      enabled: true,
      arSupported: true,
      cameraSupported: true,
      uploadSupported: true,
      supportedCategories: ['Women', 'Men', 'Kids', 'Shoes'],
      maxSizeFileSizeMB: 10,
      maxImageDimension: 2048,
      cameraResolution: { width: 1080, height: 1920 },
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch settings' });
  }
});

// POST /api/virtual-try-on/session - Create a virtual try-on session
router.post('/session', auth, async (req, res) => {
  try {
    const { listingId, sessionType, measurements } = req.body;
    const MEASUREMENT_RANGES = { bust: [20, 300], waist: [15, 300], hip: [20, 300], inseam: [10, 150], height: [50, 300] };
    
    if (!listingId) {
      return res.status(400).json({ message: 'Listing ID is required' });
    }
    
    // Hostile-input guards. A malformed listingId would CastError inside
    // findById, a non-object `measurements` would CastError on create, and an
    // unknown sessionType would fail the model enum — all three used to 500.
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listing ID' });
    }
    const SESSION_TYPES = ['camera', 'upload', 'ar'];
    if (sessionType !== undefined && !SESSION_TYPES.includes(sessionType)) {
      return res.status(400).json({ message: 'sessionType must be one of: camera, upload, ar' });
    }
    if (measurements !== undefined && measurements !== null) {
      if (typeof measurements !== 'object' || Array.isArray(measurements)) {
        return res.status(400).json({ message: 'measurements must be an object' });
      }
      for (const field of ['bust', 'waist', 'hip', 'inseam', 'height']) {
        const value = measurements[field];
        if (value === undefined || value === null) continue;
        const [min, max] = MEASUREMENT_RANGES[field];
        // Any finite number used to be accepted, so bust -5 (or 1e6) produced
        // a confident-looking size recommendation.
        if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
          return res.status(400).json({ message: `measurements.${field} must be a number between ${min} and ${max}` });
        }
      }
    }

    const listing = await Listing.findById(listingId);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    // A deleted/draft listing has no live detail page; a try-on session for it
    // is dead weight that also leaks an unpublished item's photos.
    if (listing.status !== 'active' || listing.deletedAt) {
      return res.status(400).json({ message: 'Try-on is only available for active listings' });
    }
    
    // Calculate fit analysis based on measurements and listing category
    let recommendedSize = 'M';
    let confidenceScore = 75;
    let fitNotes = [];
    
    if (measurements) {
      const { bust, waist, hip } = measurements;
      const avg = (parseFloat(bust || 0) + parseFloat(waist || 0) + parseFloat(hip || 0)) / 3;
      if (avg < 34) recommendedSize = 'S';
      else if (avg > 38) recommendedSize = 'L';
      if (waist && parseFloat(waist) < 26) recommendedSize = 'XS';
      else if (waist && parseFloat(waist) > 34) {
        recommendedSize = recommendedSize === 'L' ? 'XL' : 'L';
      }
      
      fitNotes = [`Size ${recommendedSize} recommended based on your measurements`];
      if (!bust || !waist || !hip) {
        confidenceScore = 50;
        fitNotes.push('Add more measurements for better accuracy');
      }
    }
    
    // Check if session already exists
    let tryOn = await VirtualTryOn.findOne({ userId: req.user._id, listingId });
    
    if (tryOn) {
      tryOn.sessionType = sessionType || 'ar';
      tryOn.measurements = measurements || tryOn.measurements;
      tryOn.fitAnalysis = { recommendedSize, confidenceScore, fitNotes };
      tryOn.viewedAt = new Date();
      await tryOn.save();
    } else {
      tryOn = await VirtualTryOn.create({
        userId: req.user._id,
        listingId,
        sessionType: sessionType || 'ar',
        measurements,
        fitAnalysis: { recommendedSize, confidenceScore, fitNotes },
      });
    }
    
    const populated = await VirtualTryOn.findById(tryOn._id)
      .populate('listingId', 'title images price category');
    
    res.json(populated);
  } catch (error) {
    res.status(500).json({ message: 'Failed to create try-on session' });
  }
});

// PUT /api/virtual-try-on/:id - Update try-on session (e.g., add image URL)
router.put('/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const { imageUrl, thumbnailUrl, durationSeconds } = req.body;
    const isResultUrl = (value) => typeof value === 'string'
      && (/^https?:\/\//i.test(value) || /^data:image\//i.test(value))
      && value.length <= 5000;
    for (const [field, value] of [['imageUrl', imageUrl], ['thumbnailUrl', thumbnailUrl]]) {
      if (value !== undefined && value !== null && !isResultUrl(value)) {
        return res.status(400).json({ message: `${field} must be an http(s) or data image URL` });
      }
    }
    if (durationSeconds !== undefined && durationSeconds !== null
      && (!Number.isInteger(durationSeconds) || durationSeconds < 0 || durationSeconds > 86400)) {
      return res.status(400).json({ message: 'durationSeconds must be a whole number between 0 and 86400' });
    }
    
    const tryOn = await VirtualTryOn.findOne({ _id: id, userId: req.user._id });
    if (!tryOn) {
      return res.status(404).json({ message: 'Try-on session not found' });
    }
    
    if (imageUrl !== undefined && imageUrl !== null) tryOn.imageUrl = imageUrl;
    if (thumbnailUrl !== undefined && thumbnailUrl !== null) tryOn.thumbnailUrl = thumbnailUrl;
    if (durationSeconds !== undefined && durationSeconds !== null) tryOn.durationSeconds = durationSeconds;
    
    await tryOn.save();
    
    const updated = await VirtualTryOn.findById(tryOn._id)
      .populate('listingId', 'title images price category');
    
    res.json(updated);
  } catch (error) {
    res.status(500).json({ message: 'Failed to update try-on session' });
  }
});

// DELETE /api/virtual-try-on/:id - Delete a try-on session
router.delete('/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    
    const tryOn = await VirtualTryOn.findOneAndDelete({ _id: id, userId: req.user._id });
    if (!tryOn) {
      return res.status(404).json({ message: 'Try-on session not found' });
    }
    
    res.json({ message: 'Try-on session deleted' });
  } catch (error) {
    res.status(500).json({ message: 'Failed to delete try-on session' });
  }
});

// GET /api/virtual-try-on/:listingId - Get try-on session for a specific listing
// GET /api/virtual-try-on/status - client feature-probe (unauthenticated).
// The mobile/web clients probe this on launch. MUST be registered BEFORE
// /:listingId or Express matches "status" as a listingId and the lookup
// 500s on CastError — that was the live 500 seen in production probing.
router.get('/status', async (req, res) => {
  res.json({ enabled: true, arSupported: true, cameraSupported: true, uploadSupported: true });
});

router.get('/:listingId', auth, async (req, res) => {
  // Defensive: if routing ever lands here with a non-ObjectId (e.g. a new
  // probe path added to the client), answer 404 — never let Mongoose
  // CastError bubble into a 500.
  if (!/^[0-9a-fA-F]{24}$/.test(req.params.listingId)) {
    return res.status(404).json({ message: 'No try-on session found for this listing' });
  }
  try {
    const { listingId } = req.params;
    
    const tryOn = await VirtualTryOn.findOne({ userId: req.user._id, listingId })
      .populate('listingId', 'title images price category');
    
    if (!tryOn) {
      return res.status(404).json({ message: 'No try-on session found for this listing' });
    }
    
    res.json(tryOn);
  } catch (error) {
    console.error('VirtualTryOn GET /:listingId failed:', error.message);
    res.status(500).json({ message: 'Failed to fetch try-on session' });
  }
});

module.exports = router;