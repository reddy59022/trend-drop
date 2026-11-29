const express = require('express');
const router = express.Router();
const SavedSearch = require('../models/SavedSearch');
const Listing = require('../models/Listing');
const { auth } = require('../middleware/auth');
const { escapeRegex } = require('../utils/validators');
const { visibilityCountry, withCountryVisibility } = require('../utils/listingVisibility');

const NOTIFY_FREQUENCIES = ['instant', 'daily', 'weekly', 'never'];

/**
 * Shared hostile-input guard for create AND update. Both endpoints write
 * straight into the schema, so a wrong-typed value either throws
 * "Cast to string failed" (500) or persists an out-of-enum value
 * (findOneAndUpdate does not run validators by default). Returns an error
 * message, or null when the payload is acceptable.
 */
const validateSavedSearchInput = ({ name, query, filters, notifyFrequency, emailNotify, pushNotify }) => {
  if (name !== undefined && name !== null && typeof name !== 'string') {
    return 'name must be a string';
  }
  if (name && name.length > 100) {
    return 'name must be at most 100 characters';
  }
  if (query !== undefined && query !== null && typeof query !== 'string') {
    return 'query must be a string';
  }
  if (filters !== undefined && filters !== null && (typeof filters !== 'object' || Array.isArray(filters))) {
    return 'filters must be an object';
  }
  if (filters) {
    for (const field of ['category', 'brand', 'size', 'condition', 'sort']) {
      const value = filters[field];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        return `filters.${field} must be a string`;
      }
    }
    for (const field of ['minPrice', 'maxPrice']) {
      const value = filters[field];
      if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
        return `filters.${field} must be a number`;
      }
    }
  }
  if (notifyFrequency !== undefined && !NOTIFY_FREQUENCIES.includes(notifyFrequency)) {
    return 'notifyFrequency must be one of instant, daily, weekly, never';
  }
  if (emailNotify !== undefined && typeof emailNotify !== 'boolean') {
    return 'emailNotify must be a boolean';
  }
  if (pushNotify !== undefined && typeof pushNotify !== 'boolean') {
    return 'pushNotify must be a boolean';
  }
  return null;
};

// POST /api/saved-searches - Save a search
router.post('/', auth, async (req, res) => {
  try {
    const { name, query, filters, notifyFrequency, emailNotify, pushNotify } = req.body;

    // Hostile-input guard. Every value below is written straight into the
    // schema, so a wrong-typed value either throws "Cast to string failed" or
    // trips a schema maxlength/enum — both surfaced as a 500.
    const validationError = validateSavedSearchInput({
      name, query, filters, notifyFrequency, emailNotify, pushNotify,
    });
    if (validationError) {
      return res.status(400).json({ message: validationError });
    }

    // Limit saved searches per user
    const count = await SavedSearch.countDocuments({ user: req.user._id });
    if (count >= 50) {
      return res.status(400).json({ message: 'Maximum of 50 saved searches reached' });
    }

    const savedSearch = await SavedSearch.create({
      user: req.user._id,
      name: name || query || '',
      query: query || '',
      filters: filters || {},
      notifyFrequency: notifyFrequency || 'daily',
      emailNotify: emailNotify || false,
      pushNotify: pushNotify !== false,
    });

    res.status(201).json(savedSearch);
  } catch (error) {
    console.error('Save search error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/saved-searches - Get all saved searches
router.get('/', auth, async (req, res) => {
  try {
    const searches = await SavedSearch.find({ user: req.user._id })
      .sort({ createdAt: -1 });
    res.json(searches);
  } catch (error) {
    console.error('Get saved searches error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/saved-searches/:id/results - Get current results for a saved search
router.get('/:id/results', auth, async (req, res) => {
  try {
    const savedSearch = await SavedSearch.findOne({
      _id: req.params.id,
      user: req.user._id,
    });

    if (!savedSearch) {
      return res.status(404).json({ message: 'Saved search not found' });
    }

    // Build query from saved search filters. Only ACTIVE listings are
    // visible: draft listings are hidden from the catalog (GET /api/listings
    // filters on status) and must never leak through a saved search either.
    const query = { available: true, sold: false, quantity: { $gt: 0 }, status: 'active' };
    const filters = savedSearch.filters || {};

    if (filters.category) query.category = filters.category;
    if (filters.brand) query.brand = { $regex: escapeRegex(filters.brand), $options: 'i' };
    if (filters.size) query.size = filters.size;
    if (filters.condition) query.condition = filters.condition;
    if (filters.minPrice || filters.maxPrice) {
      query.price = {};
      if (filters.minPrice) query.price.$gte = Number(filters.minPrice);
      if (filters.maxPrice) query.price.$lte = Number(filters.maxPrice);
    }
    if (savedSearch.query) {
      const safe = escapeRegex(savedSearch.query);
      query.$or = [
        { title: { $regex: safe, $options: 'i' } },
        { brand: { $regex: safe, $options: 'i' } },
        { description: { $regex: safe, $options: 'i' } },
      ];
    }

    let sortOption = { createdAt: -1 };
    if (filters.sort === 'price_low') sortOption = { price: 1 };
    else if (filters.sort === 'price_high') sortOption = { price: -1 };
    // Listing has no 'likes.length' path — the maintained counter is
    // likesCount (what the catalog and closet sort on).
    else if (filters.sort === 'popular') sortOption = { likesCount: -1 };

    // Saved-search results obey the same domestic-only scope as live search.
    const listings = await Listing.find(withCountryVisibility(query, await visibilityCountry(req)))
      .populate('seller', 'name avatar')
      .sort(sortOption)
      .limit(50)
      .lean();

    // Update last checked
    savedSearch.lastChecked = new Date();
    await savedSearch.save();

    res.json({ listings, total: listings.length, savedSearch });
  } catch (error) {
    console.error('Get saved search results error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/saved-searches/:id - Update saved search
router.put('/:id', auth, async (req, res) => {
  try {
    const { name, query, filters, notifyFrequency, emailNotify, pushNotify } = req.body;
    const validationError = validateSavedSearchInput({
      name, query, filters, notifyFrequency, emailNotify, pushNotify,
    });
    if (validationError) {
      return res.status(400).json({ message: validationError });
    }

    const updates = {};
    if (name !== undefined) updates.name = name;
    if (query !== undefined) updates.query = query;
    if (filters !== undefined) updates.filters = filters;
    if (notifyFrequency !== undefined) updates.notifyFrequency = notifyFrequency;
    if (emailNotify !== undefined) updates.emailNotify = emailNotify;
    if (pushNotify !== undefined) updates.pushNotify = pushNotify;

    const savedSearch = await SavedSearch.findOneAndUpdate(
      { _id: req.params.id, user: req.user._id },
      { $set: updates },
      { new: true }
    );

    if (!savedSearch) return res.status(404).json({ message: 'Saved search not found' });
    res.json(savedSearch);
  } catch (error) {
    console.error('Update saved search error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /api/saved-searches/:id - Delete saved search
router.delete('/:id', auth, async (req, res) => {
  try {
    const savedSearch = await SavedSearch.findOneAndDelete({
      _id: req.params.id,
      user: req.user._id,
    });

    if (!savedSearch) return res.status(404).json({ message: 'Saved search not found' });
    res.json({ message: 'Saved search removed' });
  } catch (error) {
    console.error('Delete saved search error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;