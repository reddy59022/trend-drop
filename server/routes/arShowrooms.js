const express = require('express');
const router = express.Router();
const { auth, optionalAuth } = require('../middleware/auth');
const { asNumber, isValidObjectId } = require('../utils/validators');
const ARShowroom = require('../models/ARShowroom');
const Listing = require('../models/Listing');

const ROOM_TYPES = ['bedroom', 'living_room', 'closet', 'storefront', 'custom'];
const isText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;
const isHttpUrl = (value) => typeof value === 'string' && /^https?:\/\//i.test(value) && value.length <= 2000;
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const badRequest = (res, message) => res.status(400).json({ message });

// An item whose listing was deleted or unpublished has no live page and its
// photos must stop appearing in a public showroom.
const VISIBLE_ITEM_MATCH = { status: { $nin: ['draft', 'deleted'] } };
const withVisibleItems = (showroom) => {
  const obj = showroom && typeof showroom.toObject === 'function' ? showroom.toObject() : showroom;
  if (!obj) return obj;
  obj.items = (obj.items || []).filter((item) => item && item.listing);
  return obj;
};

// Shared guard for create and update: a field that is present must be usable.
const validateShowroomFields = (body) => {
  if (body.name !== undefined && !isText(body.name, 100)) {
    return 'name must be between 1 and 100 characters';
  }
  if (body.description !== undefined && (typeof body.description !== 'string' || body.description.length > 500)) {
    return 'description must be a string of at most 500 characters';
  }
  if (body.roomType !== undefined && !ROOM_TYPES.includes(body.roomType)) {
    return `roomType must be one of: ${ROOM_TYPES.join(', ')}`;
  }
  if (body.isPublic !== undefined && typeof body.isPublic !== 'boolean') {
    return 'isPublic must be a boolean';
  }
  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags) || body.tags.length > 20
      || body.tags.some((tag) => typeof tag !== 'string' || tag.trim().length === 0 || tag.length > 50)) {
      return 'tags must be up to 20 strings of at most 50 characters';
    }
  }
  for (const field of ['floorPlanImage', 'thumbnail']) {
    const value = body[field];
    if (value !== undefined && value !== null && value !== '' && !isHttpUrl(value)) {
      return `${field} must be an http(s) URL`;
    }
  }
  if (body.dimensions !== undefined) {
    if (!isPlainObject(body.dimensions)) return 'dimensions must be an object';
    for (const axis of ['width', 'length', 'height']) {
      const value = body.dimensions[axis];
      if (value !== undefined && (!isFiniteNumber(value) || value <= 0 || value > 100)) {
        return `dimensions.${axis} must be a number between 0 and 100`;
      }
    }
  }
  return null;
};

const validatePlacement = (value, axisList, label) => {
  if (value === undefined) return null;
  if (!isPlainObject(value)) return `${label} must be an object`;
  for (const axis of axisList) {
    if (value[axis] !== undefined && !isFiniteNumber(value[axis])) {
      return `${label}.${axis} must be a number`;
    }
  }
  return null;
};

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
      .populate({ path: 'items.listing', select: 'title images price', match: VISIBLE_ITEM_MATCH })
      .sort({ viewCount: -1 })
      .skip((page - 1) * limit)
      .limit(limit);
    
    const total = await ARShowroom.countDocuments(query);
    
    res.json({
      showrooms: showrooms.map(withVisibleItems),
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
      .populate({ path: 'items.listing', select: 'title images price', match: VISIBLE_ITEM_MATCH })
      .sort({ createdAt: -1 });
    
    res.json(showrooms.map(withVisibleItems));
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch seller showrooms' });
  }
});

// GET /api/ar-showrooms/:id - Get single showroom details
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const showroom = await ARShowroom.findById(req.params.id);
    
    if (!showroom) {
      return res.status(404).json({ message: 'Showroom not found' });
    }
    const isOwner = req.user && String(showroom.seller) === String(req.user._id);
    if (showroom.isPublic === false && !isOwner) {
      return res.status(404).json({ message: 'Showroom not found' });
    }
    
    // Atomic counter: read-increment-save lost views under parallel opens
    // (and the public ranking is derived from this number).
    const updated = await ARShowroom.findOneAndUpdate(
      { _id: showroom._id },
      { $inc: { viewCount: 1 } },
      { new: true },
    )
      .populate('seller', 'name avatar')
      .populate({ path: 'items.listing', select: 'title images price category', match: VISIBLE_ITEM_MATCH });
    if (!updated) {
      return res.status(404).json({ message: 'Showroom not found' });
    }
    
    res.json(withVisibleItems(updated));
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch showroom' });
  }
});

// POST /api/ar-showrooms - Create a showroom
router.post('/', auth, async (req, res) => {
  try {
    const { name, description, roomType, dimensions, floorPlanImage, tags } = req.body;
    if (!isText(name, 100)) {
      return badRequest(res, 'name must be between 1 and 100 characters');
    }
    const invalid = validateShowroomFields(req.body);
    if (invalid) return badRequest(res, invalid);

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
    if (!isValidObjectId(listingId)) {
      return badRequest(res, 'Invalid listing ID');
    }
    const placementError = validatePlacement(position, ['x', 'y', 'z', 'rotation'], 'position')
      || validatePlacement(scale, ['x', 'y', 'z'], 'scale');
    if (placementError) return badRequest(res, placementError);
    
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
    // A deleted or unpublished listing has no live detail page, so placing it
    // in a showroom produced a dead item that could not be bought.
    if (listing.status !== 'active' || listing.deletedAt) {
      return badRequest(res, 'Only active listings can be placed in a showroom');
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
    // An array (or any non-object) has no fields to update, so the old route
    // answered 200 while changing nothing — a silent lost write.
    if (updates === null || typeof updates !== 'object' || Array.isArray(updates)) {
      return badRequest(res, 'Invalid request body');
    }
    const invalid = validateShowroomFields(updates);
    if (invalid) return badRequest(res, invalid);
    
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
      {
        _id: req.params.id,
        // A private room has no public page, so it must not collect likes
        // (its ranking signal) from anyone but its owner.
        $or: [{ isPublic: { $ne: false } }, { seller: req.user._id }],
        likedBy: { $ne: req.user._id },
      },
      { $addToSet: { likedBy: req.user._id }, $inc: { likeCount: 1 } },
      { new: true },
    ).select('likeCount');
    if (liked) {
      return res.json({ likeCount: liked.likeCount });
    }

    const showroom = await ARShowroom.findById(req.params.id).select('likeCount isPublic seller');
    if (!showroom || (showroom.isPublic === false && String(showroom.seller) !== String(req.user._id))) {
      return res.status(404).json({ message: 'Showroom not found' });
    }
    return res.json({ likeCount: showroom.likeCount });
  } catch (error) {
    res.status(500).json({ message: 'Failed to like showroom' });
  }
});

module.exports = router;