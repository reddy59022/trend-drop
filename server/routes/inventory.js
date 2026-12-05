const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { auth } = require('../middleware/auth');
const Inventory = require('../models/Inventory');
const Listing = require('../models/Listing');
const { isValidInventoryQuantity, isValidAutoReorderPatch } = require('../criticalRules');
const { asNumber, isValidObjectId } = require('../utils/validators');

// GET /api/inventory - Get all inventory items for seller
router.get('/', auth, async (req, res) => {
  try {
    // Clamped like every other list endpoint: without a limit the seller
    // downloaded their whole inventory table on every page view (a shop with
    // thousands of SKUs transferred thousands of rows per navigation).
    // asNumber already substitutes the default for missing/garbage values, so
    // no extra `|| default` guard is needed here (Math.max handles 0/negatives).
    const page = Math.max(1, Math.min(asNumber(req.query.page, 1), 100));
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20), 50));
    const inventory = await Inventory.find({ seller: req.user._id })
      .limit(limit)
      .skip((page - 1) * limit)
      .sort({ lastSync: -1 })
      .populate('listing', 'title price currency images');
    res.json(inventory);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch inventory' });
  }
});

// GET /api/inventory/:id - Get single inventory item
router.get('/:id', auth, async (req, res) => {
  try {
    const item = await Inventory.findOne({ _id: req.params.id, seller: req.user._id })
      .populate('listing', 'title price currency images');
    
    if (!item) {
      return res.status(404).json({ message: 'Inventory item not found' });
    }

    res.json(item);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch inventory item' });
  }
});

// POST /api/inventory/sync - Sync inventory with warehouse
router.post('/sync', auth, async (req, res) => {
  try {
    const { warehouse, items } = req.body;

    // Input validation: reject malformed sync payloads with 400 instead of
    // crashing with 500. items must be a non-empty array of well-formed rows.
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'items must be a non-empty array' });
    }
    const isOptionalString = (value, maxLength = 100) =>
      value === undefined || value === null || (typeof value === 'string' && value.length <= maxLength);
    if (!isOptionalString(warehouse)) {
      return res.status(400).json({ message: 'warehouse must be a string of at most 100 characters' });
    }
    for (const item of items) {
      // mongoose.Types.ObjectId.isValid also accepts numbers and 12-character
      // strings, which Listing.find cannot cast (CastError -> 500).
      if (!item || !item.listingId || !isValidObjectId(item.listingId)) {
        return res.status(400).json({ message: 'Each item needs a valid listingId' });
      }
      if (!isOptionalString(item.location) || !isOptionalString(item.sku)) {
        return res.status(400).json({ message: 'location and sku must be strings of at most 100 characters' });
      }
      const qty = item.quantity === undefined || item.quantity === null ? 0 : Number(item.quantity);
      if (!isValidInventoryQuantity(qty)) {
        return res.status(400).json({ message: 'quantity must be a number between 0 and 1000000' });
      }
    }

    // Ownership check: a seller may only sync inventory for their own
    // listings — otherwise inventory rows could reference other sellers'
    // listings and corrupt stock data across the marketplace.
    const listingIds = [...new Set(items.map((it) => it.listingId))];
    const ownListings = await Listing.find({ _id: { $in: listingIds }, seller: req.user._id }).select('_id');
    const ownIdSet = new Set(ownListings.map((l) => l._id.toString()));
    for (const id of listingIds) {
      if (!ownIdSet.has(id.toString())) {
        return res.status(403).json({ message: 'You can only sync inventory for your own listings' });
      }
    }

    // Simulate inventory sync
    const syncedItems = [];
    for (const item of items) {
      const inventory = await Inventory.findOneAndUpdate(
        { seller: req.user._id, listing: item.listingId },
        {
          seller: req.user._id,
          listing: item.listingId,
          warehouse,
          quantity: item.quantity === undefined || item.quantity === null ? 0 : Number(item.quantity),
          location: item.location,
          sku: item.sku,
          lastSync: new Date()
        },
        { upsert: true, new: true }
      );
      syncedItems.push(inventory);
    }

    res.json(syncedItems);
  } catch (error) {
    console.error('Inventory sync error:', error);
    res.status(500).json({ message: 'Failed to sync inventory' });
  }
});

// POST /api/inventory/alerts - Set low stock alert
router.post('/alerts', auth, async (req, res) => {
  try {
    const lowStockItems = await Inventory.find({
      seller: req.user._id,
      $expr: { $lte: ['$quantity', '$lowStockThreshold'] }
    }).populate('listing', 'title');

    res.json({
      alerts: lowStockItems.map(item => ({
        listing: item.listing,
        quantity: item.quantity,
        threshold: item.lowStockThreshold
      }))
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to check stock alerts' });
  }
});

// PUT /api/inventory/:id/auto-reorder - Configure auto reorder
router.put('/:id/auto-reorder', auth, async (req, res) => {
  try {
    const { enabled, quantity, supplier } = req.body;

    // Hostile-input guard: quantity is a Number path ("five" threw "Cast to
    // Number failed" -> 500), enabled a Boolean path, supplier a String path.
    // A reorder quantity is a positive whole number: -5 or 1.5 would order
    // nonsense from the supplier.
    if (isValidAutoReorderPatch({ enabled, quantity, supplier })
      && quantity !== undefined
      && (!Number.isInteger(quantity) || quantity < 0)) {
      return res.status(400).json({ message: 'quantity must be a non-negative whole number' });
    }
    if (!isValidAutoReorderPatch({ enabled, quantity, supplier })) {
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        return res.status(400).json({ message: 'enabled must be a boolean' });
      }
      if (quantity !== undefined && (typeof quantity !== 'number' || !Number.isFinite(quantity))) {
        return res.status(400).json({ message: 'quantity must be a number' });
      }
      return res.status(400).json({ message: 'supplier must be a string' });
    }

    // A PATCH-less payload must not replace the whole subdocument: sending only
    // `quantity` used to reset `enabled` to its default and erase the supplier
    // the seller had configured, silently turning reordering off.
    const patch = {};
    if (enabled !== undefined) patch['autoReorder.enabled'] = enabled;
    if (quantity !== undefined) patch['autoReorder.quantity'] = quantity;
    if (supplier !== undefined) patch['autoReorder.supplier'] = supplier;
    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ message: 'Provide enabled, quantity or supplier' });
    }

    const item = await Inventory.findOneAndUpdate(
      { _id: req.params.id, seller: req.user._id },
      { $set: patch },
      { new: true }
    );

    if (!item) {
      return res.status(404).json({ message: 'Inventory item not found' });
    }

    res.json(item);
  } catch (error) {
    res.status(500).json({ message: 'Failed to update auto reorder' });
  }
});

module.exports = router;