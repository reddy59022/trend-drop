const express = require('express');
const router = express.Router();
const SavedSearch = require('../models/SavedSearch');
const Listing = require('../models/Listing');
const { auth } = require('../middleware/auth');
const { escapeRegex } = require('../utils/validators');
const { visibilityCountry, withCountryVisibility } = require('../utils/listingVisibility');
const { priceRangeClauses } = require('../utils/priceFilter');
const { currencies, countryCurrencyMap } = require('../config/currencies');
const { paginate } = require('../utils/pagination');
const { paginateByUsdPrice } = require('../utils/usdPriceSort');

const NOTIFY_FREQUENCIES = ['instant', 'daily', 'weekly', 'never'];
// Every filter the results endpoint knows how to replay. An unknown key used to
// be accepted with 201 and then dropped by the schema's strict subdocument, so
// the client believed it had saved a filter that was silently discarded (the
// /api/search/save alias already rejects unknown keys).
const ALLOWED_FILTER_KEYS = ['category', 'brand', 'size', 'condition', 'sort', 'minPrice', 'maxPrice'];
// The results endpoint only honours these; anything else fell back to
// newest-first, so a typo produced confidently wrong ordering.
const SORT_VALUES = ['newest', 'price_low', 'price_high', 'popular'];
// Fields the saved-search result card renders, plus the sort keys.
const RESULT_FIELDS = {
  title: 1, price: 1, currency: 1, images: 1, category: 1, brand: 1, size: 1,
  condition: 1, likesCount: 1, sold: 1, available: 1, quantity: 1,
  shipsFrom: 1, createdAt: 1,
};
// Both values are stored and replayed on every results request (the brand
// becomes a regex), so they share the bounds of the /api/search/save alias.
const MAX_QUERY_LENGTH = 300;
const MAX_FILTER_VALUE_LENGTH = 100;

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
  if (query && query.length > MAX_QUERY_LENGTH) {
    return `query must be at most ${MAX_QUERY_LENGTH} characters`;
  }
  if (filters !== undefined && filters !== null && (typeof filters !== 'object' || Array.isArray(filters))) {
    return 'filters must be an object';
  }
  if (filters) {
    const unknownKey = Object.keys(filters).find((key) => !ALLOWED_FILTER_KEYS.includes(key));
    if (unknownKey) return `Unknown filter: ${unknownKey}`;
    for (const field of ['category', 'brand', 'size', 'condition', 'sort']) {
      const value = filters[field];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        return `filters.${field} must be a string`;
      }
      if (typeof value === 'string' && value.trim().length > MAX_FILTER_VALUE_LENGTH) {
        return `filters.${field} must be at most ${MAX_FILTER_VALUE_LENGTH} characters`;
      }
    }
    for (const field of ['minPrice', 'maxPrice']) {
      const value = filters[field];
      if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
        return `filters.${field} must be a number`;
      }
    }
    if (typeof filters.sort === 'string' && filters.sort && !SORT_VALUES.includes(filters.sort)) {
      return `filters.sort must be one of ${SORT_VALUES.join(', ')}`;
    }
    // Both bounds are stored and replayed on every results call: a negative or
    // inverted range is a saved search that can never match anything, which is
    // a client error rather than a row that notifies forever.
    if (typeof filters.minPrice === 'number' && filters.minPrice < 0) {
      return 'filters.minPrice must not be negative';
    }
    if (typeof filters.maxPrice === 'number' && filters.maxPrice < 0) {
      return 'filters.maxPrice must not be negative';
    }
    if (typeof filters.minPrice === 'number' && typeof filters.maxPrice === 'number'
      && filters.minPrice > filters.maxPrice) {
      return 'filters.minPrice must not exceed filters.maxPrice';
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
    const country = await visibilityCountry(req);

    if (filters.category) query.category = filters.category;
    if (filters.brand) query.brand = { $regex: escapeRegex(filters.brand), $options: 'i' };
    if (filters.size) query.size = filters.size;
    if (filters.condition) query.condition = filters.condition;
    // A price filter is typed in the shopper's display currency while each
    // listing stores its seller's currency; comparing the raw numbers mixed
    // currencies exactly as the old catalog did. Use the catalog's per-currency
    // USD clauses instead.
    if (filters.minPrice != null || filters.maxPrice != null) {
      const viewerCurrency = currencies[String(req.user?.currency || '').toUpperCase()]
        ? String(req.user.currency).toUpperCase()
        : (countryCurrencyMap[country] || 'USD');
      const priceClauses = priceRangeClauses({
        minPrice: filters.minPrice,
        maxPrice: filters.maxPrice,
        currency: viewerCurrency,
      });
      if (priceClauses.length) {
        query.$and = [...(query.$and || []), { $or: priceClauses }];
      }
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
    // Price order compares what the items actually cost: sorting the raw
    // `price` put a €50 listing (≈$54) below a $52 one in "lowest first". The
    // catalog already orders by USD value; shared searches do the same.
    let usdDirection = null;
    if (filters.sort === 'price_low') usdDirection = 1;
    else if (filters.sort === 'price_high') usdDirection = -1;
    // Listing has no 'likes.length' path — the maintained counter is
    // likesCount (what the catalog and closet sort on). `_id` breaks ties so a
    // paged read of equally-liked results cannot repeat or skip a row.
    else if (filters.sort === 'popular') sortOption = { likesCount: -1, _id: 1 };

    // The route hard-limited to 50 rows and reported `total: listings.length`,
    // so a search with more matches advertised 50 and the rest were
    // unreachable. Return real pagination like every other list endpoint.
    const result = usdDirection
      ? await paginateByUsdPrice(Listing, {
        page: Number(req.query.page) || 1,
        limit: Number(req.query.limit) || 20,
        direction: usdDirection,
        filter: withCountryVisibility(query, country),
        project: RESULT_FIELDS,
      })
      : await paginate(Listing, {
        page: Number(req.query.page) || 1,
        limit: Number(req.query.limit) || 20,
        maxLimit: 50,
        sort: sortOption,
        filter: withCountryVisibility(query, country),
        select: Object.keys(RESULT_FIELDS).join(' '),
        populate: { path: 'seller', select: 'name avatar' },
        lean: true,
      });

    // Stamp lastChecked without making the read depend on a write. The old
    // `savedSearch.save()` threw a VersionError under concurrent reads (and
    // any other write error), turning a GET into a 500 and losing the results.
    const checkedAt = new Date();
    try {
      await SavedSearch.updateOne({ _id: savedSearch._id }, { $set: { lastChecked: checkedAt } });
    } catch (saveError) {
      console.error('Update saved search lastChecked error:', saveError.message);
    }
    savedSearch.lastChecked = checkedAt;

    res.json({ listings: result.docs, ...result.pagination, savedSearch });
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

    // The guard above treats null as "not provided"; writing it through
    // blanked the stored name/query/filters on a partial update.
    const updates = {};
    if (name !== undefined && name !== null) updates.name = name;
    if (query !== undefined && query !== null) updates.query = query;
    if (filters !== undefined && filters !== null) updates.filters = filters;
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