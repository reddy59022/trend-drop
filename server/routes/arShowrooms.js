const express = require('express');
const router = express.Router();
const { auth, optionalAuth } = require('../middleware/auth');
const { asNumber } = require('../utils/validators');
const ARShowroom = require('../models/ARShowroom');
const Listing = require('../models/Listing');

// GET /api/ar-showrooms - List all public showrooms (with pagination)
router.get('/', async (req, res) => {
  try {
    const { roomType } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));
    const query = { isPublic: true };
    
    if (roomType) query.roomType = roomType;
    
    const showrooms = await ARShowroom.find(query)
      .populate('seller', 'name avatar')
      .populate('items.listing', 'title images price')
      .sort({ viewCount: -1 })
      .skip((page - 1) * limit)
      .limit(limit);
    
    const total = await ARShowroom.countDocuments(query);
    
    res.json({
      showrooms,
      pagination: {
        total,
        totalPages: Math.ceil(total / limit),
        currentPage: Number(page),
      },
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch showrooms' });
  }
});

// GET /api/ar-showrooms/seller/:sellerId - Get showrooms by seller
// Private showrooms belong only to their owner; the public seller page must not
// expose a room the seller chose to hide.
router.get('/seller/:sellerId', optionalAuth, async (req, res) => {
  try {
    const isOwner = req.user && String(req.user._id) === String(req.params.sellerId);
    const showrooms = await ARShowroom.find({
      seller: req.params.sellerId,
      ...(isOwner ? {} : { isPublic: true }),
    })
      .populate('items.listing', 'title images price')
      .sort({ createdAt: -1 });
    
    res.json(showrooms);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch seller showrooms' });
  }
});

// GET /api/ar-showrooms/:id - Get single showroom details
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const showroom = await ARShowroom.findById(req.params.id)
      .populate('seller', 'name avatar')
      .populate('items.listing', 'title images price category');
    
    if (!showroom) {
      return res.status(404).json({ message: 'Showroom not found' });
    }
    const isOwner = req.user && String(showroom.seller?._id || showroom.seller) === String(req.user._id);
    if (showroom.isPublic === false && !isOwner) {
      return res.status(404).json({ message: 'Showroom not found' });
    }
    
    // Increment view count
    showroom.viewCount += 1;
    await showroom.save();
    
    res.json(showroom);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch showroom' });
  }
});

// POST /api/ar-showrooms - Create a showroom
router.post('/', auth, async (req, res) => {
  try {
    const { name, description, roomType, dimensions, floorPlanImage, tags } = req.body;
    
    const showroom = await ARShowroom.create({
      seller: req.user._id,
      name,
      description,
      roomType: roomType || 'custom',
      dimensions: dimensions || {},
      floorPlanImage,
      tags: tags || [],
    });
    
    res.status(201).json(showroom);
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: 'Failed to create showroom' });
  }
});

// POST /api/ar-showrooms/:id/items - Add item to showroom
router.post('/:id/items', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const { listingId, position, scale } = req.body;
    
    const showroom = await ARShowroom.findById(id);
    if (!showroom) {
      return res.status(404).json({ message: 'Showroom not found' });
    }
    
    // Verify ownership
    if (showroom.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized to modify this showroom' });
    }
    
    // Verify listing exists and belongs to the showroom owner. A seller must
    // not be able to showcase another seller's inventory in their storefront.
    const listing = await Listing.findById(listingId);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    if (listing.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'You can only add your own listings' });
    }
    
    // The same listing framed twice is a duplicate, not a second placement.
    if ((showroom.items || []).some((item) => String(item.listing) === String(listingId))) {
      const existing = await ARShowroom.findById(id).populate('items.listing', 'title images price');
      return res.json(existing);
    }
    // Bounded like every other owned collection: an unbounded item array grows
    // the document (and every public showroom payload) without limit.
    if ((showroom.items || []).length >= 50) {
      return res.status(400).json({ message: 'A showroom can hold at most 50 items.' });
    }

    showroom.items.push({
      listing: listingId,
      position: position || { x: 0, y: 0, z: 0, rotation: 0 },
      scale: scale || { x: 1, y: 1, z: 1 },
    });
    
    await showroom.save();
    
    const updated = await ARShowroom.findById(id)
      .populate('items.listing', 'title images price');
    
    res.json(updated);
  } catch (error) {
    res.status(500).json({ message: 'Failed to add item to showroom' });
  }
});

// PUT /api/ar-showrooms/:id - Update showroom
router.put('/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body;
    
    const showroom = await ARShowroom.findOne({ _id: id, seller: req.user._id });
    if (!showroom) {
      return res.status(404).json({ message: 'Showroom not found' });
    }
    
    // Allow-list, not deny-list: copying every remaining key let the owner
    // write viewCount/likeCount (the public ranking) and anything else the
    // schema happened to expose.
    const EDITABLE_FIELDS = ['name', 'description', 'roomType', 'dimensions', 'floorPlanImage', 'thumbnail', 'isPublic', 'tags'];
    EDITABLE_FIELDS.forEach((key) => {
      if (updates[key] !== undefined) showroom[key] = updates[key];
    });
    
    await showroom.save();
    
    res.json(showroom);
  } catch (error) {
    res.status(500).json({ message: 'Failed to update showroom' });
  }
});

// DELETE /api/ar-showrooms/:id - Delete showroom
router.delete('/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    
    const showroom = await ARShowroom.findOneAndDelete({ _id: id, seller: req.user._id });
    if (!showroom) {
      return res.status(404).json({ message: 'Showroom not found' });
    }
    
    res.json({ message: 'Showroom deleted' });
  } catch (error) {
    res.status(500).json({ message: 'Failed to delete showroom' });
  }
});

// POST /api/ar-showrooms/:id/like - Like a showroom
router.post('/:id/like', auth, async (req, res) => {
  try {
    // Atomic one-like-per-account: the filter only matches when this user has
    // not liked before, so repeats (double click, retry, script) are idempotent
    // and cannot inflate the ranking signal.
    const liked = await ARShowroom.findOneAndUpdate(
      { _id: req.params.id, likedBy: { $ne: req.user._id } },
      { $addToSet: { likedBy: req.user._id }, $inc: { likeCount: 1 } },
      { new: true },
    ).select('likeCount');
    if (liked) {
      return res.json({ likeCount: liked.likeCount });
    }

    const showroom = await ARShowroom.findById(req.params.id).select('likeCount');
    if (!showroom) {
      return res.status(404).json({ message: 'Showroom not found' });
    }
    return res.json({ likeCount: showroom.likeCount });
  } catch (error) {
    res.status(500).json({ message: 'Failed to like showroom' });
  }
});

module.exports = router;