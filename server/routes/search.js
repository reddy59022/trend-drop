const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');
const { visibilityCountry, withCountryMatch } = require('../utils/listingVisibility');

// GET /api/search/brands - Get popular brands autocomplete
router.get('/brands', async (req, res) => {
  try {
    // Facets are counts of the catalog the viewer can actually see, so they
    // take the same domestic-only scope as the listing endpoints.
    const country = await visibilityCountry(req);
    // Same scope as GET /api/listings: an out-of-stock item is not
    // browsable, so it must not inflate a facet count (clicking the facet
    // then returned an empty list).
    const brands = await Listing.aggregate([
      {
        // A listing without a brand must not compete for one of the 50 facet
        // slots: its null group sorted into the top 50 and was then dropped by
        // the response filter, so 50 real brands came back as 49.
        $match: withCountryMatch({
          available: true, sold: false, status: 'active', quantity: { $gt: 0 },
          brand: { $nin: [null, ''] },
        }, country),
      },
      // Sellers spell the same brand inconsistently ('Nike' / 'nike'), and the
      // raw field grouped those spellings separately: each duplicate took one
      // of the 50 slots and split the brand's inventory between them. Group on
      // the normalised value and keep the readable spelling for the label.
      { $addFields: { _brandKey: { $toLower: { $trim: { input: '$brand' } } } } },
      { $match: { _brandKey: { $ne: '' } } },
      { $group: { _id: '$_brandKey', count: { $sum: 1 }, brand: { $first: { $trim: { input: '$brand' } } } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 50 },
      { $project: { _id: 0, brand: 1, count: 1 } },
    ]);
    
    res.json(brands.filter(b => b.brand));
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch brands' });
  }
});

// GET /api/search/colors - Get available colors by category
router.get('/colors', async (req, res) => {
  try {
    const { category } = req.query;
    // Express parses ?category[$ne]=x into an object. Copying it into the
    // aggregation $match turned it into a query operator (filter bypass /
    // arbitrary selector), so only a plain string is accepted.
    if (category !== undefined && typeof category !== 'string') {
      return res.status(400).json({ message: 'category must be a string' });
    }
    if (typeof category === 'string' && category.trim().length > 100) {
      return res.status(400).json({ message: 'category must be at most 100 characters' });
    }
    // Trim before matching: supertest/form clients routinely pad a value, and
    // ' Men ' must select the same facet values as 'Men'. The untrimmed value
    // matched nothing (exact equality), so the facet silently came back empty.
    const categoryFilter = typeof category === 'string' ? category.trim() : '';
    const match = withCountryMatch(
      {
        available: true, sold: false, status: 'active', quantity: { $gt: 0 },
        // See /brands: an attribute-less group must not consume a facet slot.
        color: { $nin: [null, ''] },
      },
      await visibilityCountry(req),
    );
    if (categoryFilter) match.category = categoryFilter;
    
    const colors = await Listing.aggregate([
      { $match: match },
      // Same normalisation as the brand facet: 'Red' and 'red' are one colour,
      // not two half-count facet entries competing for the 30 slots.
      { $addFields: { _colorKey: { $toLower: { $trim: { input: '$color' } } } } },
      { $match: { _colorKey: { $ne: '' } } },
      { $group: { _id: '$_colorKey', count: { $sum: 1 }, color: { $first: { $trim: { input: '$color' } } } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 30 },
      { $project: { _id: 0, color: 1, count: 1 } },
    ]);
    
    res.json(colors.filter(c => c.color));
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch colors' });
  }
});

// GET /api/search/sizes - Get available sizes by category
router.get('/sizes', async (req, res) => {
  try {
    const { category } = req.query;
    if (category !== undefined && typeof category !== 'string') {
      return res.status(400).json({ message: 'category must be a string' });
    }
    if (typeof category === 'string' && category.trim().length > 100) {
      return res.status(400).json({ message: 'category must be at most 100 characters' });
    }
    const categoryFilter = typeof category === 'string' ? category.trim() : '';
    const match = withCountryMatch(
      {
        available: true, sold: false, status: 'active', quantity: { $gt: 0 },
        // See /brands: an attribute-less group must not consume a facet slot.
        size: { $nin: [null, ''] },
      },
      await visibilityCountry(req),
    );
    if (categoryFilter) match.category = categoryFilter;
    
    const sizes = await Listing.aggregate([
      { $match: match },
      { $group: { _id: '$size', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 50 },
      { $project: { size: '$_id', count: 1, _id: 0 } },
    ]);
    
    res.json(sizes.filter(s => s.size));
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch sizes' });
  }
});

const MAX_SAVED_QUERY_LENGTH = 300;
const MAX_SAVED_NAME_LENGTH = 100;
const MAX_FILTER_VALUE_LENGTH = 100;

// POST /api/search/save - Save a search for later
router.post('/save', auth, async (req, res) => {
  try {
    const { query, filters, name } = req.body;

    // Hostile-input guard. This handler dereferenced `filters.category` while
    // building the default name, so a missing non-object `filters` threw a
    // TypeError, and `query` is a REQUIRED String path (absent/wrong-typed query
    // was a ValidationError). Both surfaced as 500s.
    if (typeof query !== 'string' || !query.trim()) {
      return res.status(400).json({ message: 'query is required' });
    }
    if (filters !== undefined && filters !== null && (typeof filters !== 'object' || Array.isArray(filters))) {
      return res.status(400).json({ message: 'filters must be an object' });
    }
    if (name !== undefined && name !== null && typeof name !== 'string') {
      return res.status(400).json({ message: 'name must be a string' });
    }
    // The model stores free text with no length limit and a user may save 50 of
    // them, so an unbounded query/name is a client error, not a stored row.
    if (query.trim().length > MAX_SAVED_QUERY_LENGTH) {
      return res.status(400).json({ message: `query must be at most ${MAX_SAVED_QUERY_LENGTH} characters` });
    }
    if (typeof name === 'string' && name.trim().length > MAX_SAVED_NAME_LENGTH) {
      return res.status(400).json({ message: `name must be at most ${MAX_SAVED_NAME_LENGTH} characters` });
    }
    const safeFilters = filters || {};
    // Only the documented filter keys are persisted. The object is stored as
    // written and replayed by clients, so an unknown key (e.g. {"price":
    // {"$gt": 0}}) would smuggle a raw query operator into a saved search.
    const allowedFilterKeys = new Set([
      'category', 'brand', 'size', 'condition', 'color', 'location', 'minPrice', 'maxPrice',
    ]);
    const unknownFilterKey = Object.keys(safeFilters).find((key) => !allowedFilterKeys.has(key));
    if (unknownFilterKey) {
      return res.status(400).json({ message: `Unknown filter: ${unknownFilterKey}` });
    }
    for (const field of ['category', 'brand', 'size', 'condition', 'color', 'location']) {
      const value = safeFilters[field];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        return res.status(400).json({ message: `filters.${field} must be a string` });
      }
    }
    for (const field of ['minPrice', 'maxPrice']) {
      const value = safeFilters[field];
      if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
        return res.status(400).json({ message: `filters.${field} must be a number` });
      }
    }
    // Filter values are stored and replayed on the results endpoint, so they
    // share the query's bounds: an unbounded string would be persisted and
    // then used to build a regex, and a range that can never match is a client
    // error rather than a saved row.
    for (const field of ['category', 'brand', 'size', 'condition', 'color', 'location']) {
      const value = safeFilters[field];
      if (typeof value === 'string' && value.trim().length > MAX_FILTER_VALUE_LENGTH) {
        return res.status(400).json({ message: `filters.${field} must be at most ${MAX_FILTER_VALUE_LENGTH} characters` });
      }
    }
    for (const field of ['minPrice', 'maxPrice']) {
      if (typeof safeFilters[field] === 'number' && safeFilters[field] < 0) {
        return res.status(400).json({ message: `filters.${field} must not be negative` });
      }
    }
    if (typeof safeFilters.minPrice === 'number' && typeof safeFilters.maxPrice === 'number'
      && safeFilters.minPrice > safeFilters.maxPrice) {
      return res.status(400).json({ message: 'filters.minPrice must not exceed filters.maxPrice' });
    }

    // This older alias writes to the same table as POST /api/saved-searches,
    // which caps a user at 50 rows. Without the same cap one client could
    // grow the table without limit (resource exhaustion).
    const AdvancedSearch = require('../models/AdvancedSearch');
    const count = await AdvancedSearch.countDocuments({ userId: req.user._id, saved: true });
    if (count >= 50) {
      return res.status(400).json({ message: 'Maximum of 50 saved searches reached' });
    }
    const search = await AdvancedSearch.create({
      userId: req.user._id,
      query,
      filters: safeFilters,
      name: name || `${safeFilters.category || 'All'} search`,
      saved: true,
    });
    
    res.json(search);
  } catch (error) {
    res.status(500).json({ message: 'Failed to save search' });
  }
});

// GET /api/search/saved - Get user's saved searches
router.get('/saved', auth, async (req, res) => {
  try {
    const AdvancedSearch = require('../models/AdvancedSearch');
    const searches = await AdvancedSearch.find({ userId: req.user._id, saved: true })
      .sort({ updatedAt: -1 });
    
    res.json(searches);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch saved searches' });
  }
});

module.exports = router;