const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { isValidObjectId } = require('../utils/validators');
const AIStylist = require('../models/AIStylist');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');

// GET /api/ai-stylist/preferences - Get user preferences
router.get('/preferences', auth, async (req, res) => {
  try {
    let stylist = await AIStylist.findOne({ user: req.user._id }).populate('recommendations.listing');
    if (!stylist) {
      stylist = await AIStylist.create({ user: req.user._id });
    }
    res.json(stylist.preferences || {});
  } catch (error) {
    res.status(500).json({ message: 'Failed to get preferences' });
  }
});

// PUT /api/ai-stylist/preferences - Update user preferences
//
// Preferences feed the recommendation query, so they are validated at the
// boundary: the update used to store anything (an unknown category bypassed the
// schema enum because no validators ran, and a non-object payload replaced the
// whole subdocument).
const STYLIST_CATEGORIES = ['Women', 'Men', 'Kids', 'Electronics', 'Home', 'Beauty', 'Accessories'];
router.put('/preferences', auth, async (req, res) => {
  try {
    const { preferences } = req.body || {};
    if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) {
      return res.status(400).json({ message: 'preferences must be an object' });
    }

    const next = { ...preferences };
    if (next.categories !== undefined) {
      if (!Array.isArray(next.categories) || next.categories.length > STYLIST_CATEGORIES.length
        || next.categories.some((category) => !STYLIST_CATEGORIES.includes(category))) {
        return res.status(400).json({ message: `categories must be drawn from ${STYLIST_CATEGORIES.join(', ')}` });
      }
    }
    for (const field of ['brands', 'colors']) {
      if (next[field] !== undefined) {
        const value = next[field];
        if (!Array.isArray(value) || value.length > 20
          || value.some((entry) => typeof entry !== 'string' || !entry.trim() || entry.trim().length > 40)) {
          return res.status(400).json({ message: `${field} must be an array of at most 20 names` });
        }
        next[field] = [...new Set(value.map((entry) => entry.trim()))];
      }
    }
    if (next.sizes !== undefined) {
      const sizes = next.sizes;
      if (!sizes || typeof sizes !== 'object' || Array.isArray(sizes)
        || ['women', 'men', 'kids'].some((key) => sizes[key] !== undefined
          && (typeof sizes[key] !== 'string' || sizes[key].length > 20))) {
        return res.status(400).json({ message: 'sizes must be an object with women, men and kids strings' });
      }
    }
    if (next.priceRange !== undefined) {
      const range = next.priceRange;
      const validBound = (value) => value === undefined
        || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
      if (!range || typeof range !== 'object' || Array.isArray(range)
        || !validBound(range.min) || !validBound(range.max)
        || (range.min !== undefined && range.max !== undefined && range.min > range.max)) {
        return res.status(400).json({ message: 'priceRange must be { min, max } with 0 <= min <= max' });
      }
    }

    const stylist = await AIStylist.findOneAndUpdate(
      { user: req.user._id },
      { $set: { preferences: next, lastUpdated: new Date() } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    );
    res.json(stylist.preferences);
  } catch (error) {
    if (error?.name === 'ValidationError') {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: 'Failed to update preferences' });
  }
});

// GET /api/ai-stylist/recommendations - Get personalized recommendations
router.get('/recommendations', auth, async (req, res) => {
  try {
    const stylist = await AIStylist.findOne({ user: req.user._id }).populate('recommendations.listing');
    if (!stylist) {
      const stylistNew = await AIStylist.create({ user: req.user._id });
      return res.json([]);
    }
    // A saved recommendation can outlive the listing; never serve a draft or
    // deleted item from it.
    res.json((stylist.recommendations || []).filter((r) => r.listing
      && !['draft', 'deleted'].includes(r.listing.status)
      && r.listing.available && !r.listing.sold));
  } catch (error) {
    res.status(500).json({ message: 'Failed to get recommendations' });
  }
});

// POST /api/ai-stylist/generate - Generate new recommendations
router.post('/generate', auth, async (req, res) => {
  try {
    let stylist = await AIStylist.findOne({ user: req.user._id });
    if (!stylist) {
      stylist = await AIStylist.create({ user: req.user._id });
    }

    // Get user's purchase history for similar item recommendations
    const transactions = await Transaction.find({ buyer: req.user._id }).populate('listing');
    const purchasedCategories = [...new Set(transactions.map(t => t.listing?.category).filter(Boolean))];
    const purchasedBrands = [...new Set(transactions.map(t => t.listing?.brand).filter(Boolean))];

    // Build query for recommendations
    const query = {
      available: true,
      sold: false,
      status: 'active',
    };

    if (stylist.preferences?.categories?.length > 0) {
      query.category = { $in: stylist.preferences.categories };
    } else if (purchasedCategories.length > 0) {
      query.category = { $in: purchasedCategories };
    }

    if (stylist.preferences?.brands?.length > 0) {
      query.brand = { $in: stylist.preferences.brands };
    }

    // Get available listings
    const allListings = await Listing.find(query).sort({ createdAt: -1 }).limit(20);
    
    // Filter trending (most likes)
    const trending = allListings.filter(l => (l.likes?.length || 0) >= 5);
    const brandMatches = purchasedBrands.length > 0 
      ? allListings.filter(l => purchasedBrands.includes(l.brand)).filter(l => !trending.find(t => t._id.equals(l._id)))
      : [];

    // Combine and score
    const recommendations = [];
    const seen = new Set();

    for (const listing of [...trending, ...brandMatches]) {
      if (!seen.has(listing._id.toString())) {
        recommendations.push({
          listing: listing._id,
          score: trending.find(t => t._id.equals(listing._id)) ? 90 : 75,
          reason: trending.find(t => t._id.equals(listing._id)) ? 'trending' : 'brand_match',
          generatedAt: new Date(),
        });
        seen.add(listing._id.toString());
      }
    }

    // If no recommendations, just use all available listings
    if (recommendations.length === 0) {
      for (const listing of allListings) {
        recommendations.push({
          listing: listing._id,
          score: 80,
          reason: 'available',
          generatedAt: new Date(),
        });
      }
    }

    await AIStylist.findOneAndUpdate(
      { user: req.user._id },
      { recommendations, lastUpdated: new Date() },
      { upsert: true }
    );

    res.json(recommendations.slice(0, 20));
  } catch (error) {
    console.error('Generate recommendations error:', error);
    res.status(500).json({ message: 'Failed to generate recommendations' });
  }
});

// POST /api/ai-stylist/outfits - Create an outfit
router.post('/outfits', auth, async (req, res) => {
  try {
    const { name, items } = req.body;

    // Hostile-input guard: `items` is an array of listing refs (a non-array such
    // as the string "nope" threw "Cast to embedded failed" -> 500) and each
    // entry must be a real ObjectId (a number passed the old truthiness checks
    // and failed on cast). `name` goes to a String path.
    if (name !== undefined && name !== null && typeof name !== 'string') {
      return res.status(400).json({ message: 'name must be a string' });
    }
    if (items !== undefined && items !== null && !Array.isArray(items)) {
      return res.status(400).json({ message: 'items must be an array' });
    }
    const outfitItems = Array.isArray(items) ? items : [];
    // Both are persisted on the user's stylist document and returned in full
    // on every read; an unbounded name or item list grew the document forever.
    if (name && name.trim().length > 100) {
      return res.status(400).json({ message: 'name must be at most 100 characters' });
    }
    if (outfitItems.length > 20) {
      return res.status(400).json({ message: 'An outfit can contain at most 20 items' });
    }
    for (const item of outfitItems) {
      if (!isValidObjectId(item)) {
        return res.status(400).json({ message: 'items must contain valid listing ids' });
      }
    }

    const stylist = await AIStylist.findOne({ user: req.user._id });
    if (!stylist) {
      const stylistNew = await AIStylist.create({ user: req.user._id });
    }

    // A saved outfit list grows forever otherwise (the document has a 16MB
    // ceiling and the list is returned in full on every read).
    const existingStylist = await AIStylist.findOne({ user: req.user._id }).select('outfits');
    if ((existingStylist?.outfits?.length || 0) >= 50) {
      return res.status(400).json({ message: 'You can save at most 50 outfits. Delete one to add another.' });
    }

    const outfit = {
      name: name || 'My Outfit',
      items: outfitItems,
      createdAt: new Date(),
    };

    const updated = await AIStylist.findOneAndUpdate(
      { user: req.user._id },
      { $push: { outfits: outfit } },
      { upsert: true, new: true }
    );

    // Return the stored subdocument so clients receive its generated _id and
    // can delete/edit the outfit without an extra round trip.
    const saved = updated?.outfits?.[updated.outfits.length - 1];
    res.json(saved || outfit);
  } catch (error) {
    res.status(500).json({ message: 'Failed to create outfit' });
  }
});

// GET /api/ai-stylist/outfits - Get user's outfits
router.get('/outfits', auth, async (req, res) => {
  try {
    const stylist = await AIStylist.findOne({ user: req.user._id }).populate('outfits.items');
    // Items can be unpublished after the outfit was saved; drop hidden ones.
    const outfits = (stylist?.outfits || []).map((outfit) => ({
      ...outfit.toObject(),
      items: (outfit.items || []).filter((item) => item
        && !['draft', 'deleted'].includes(item.status)
        && item.available && !item.sold),
    }));
    res.json(outfits);
  } catch (error) {
    res.status(500).json({ message: 'Failed to get outfits' });
  }
});

// DELETE /api/ai-stylist/outfits/:outfitId - Delete an outfit
router.delete('/outfits/:outfitId', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.outfitId)) {
      return res.status(400).json({ message: 'Invalid outfit id' });
    }

    // The filter scopes the pull to this user's document, so an id belonging
    // to another account can never be deleted by guessing it.
    const stylist = await AIStylist.findOneAndUpdate(
      { user: req.user._id, 'outfits._id': req.params.outfitId },
      { $pull: { outfits: { _id: req.params.outfitId } } },
      { new: true }
    );

    if (!stylist) {
      return res.status(404).json({ message: 'Outfit not found' });
    }

    return res.json({ message: 'Outfit deleted' });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to delete outfit' });
  }
});

// GET /api/ai-stylist/trends - Get seasonal trends
router.get('/trends', async (req, res) => {
  try {
    // GLOBAL CURRENCY STANDARD: listings are priced in their own currency,
    // so averaging raw prices would mix units. Normalize every price to USD
    // (rates are quoted per USD, so USD value = price / rate) before the
    // average — the client converts USD → the user's preferred currency.
    const { currencies } = require('../config/currencies');
    const rateDivisor = {
      $switch: {
        branches: Object.keys(currencies).map((code) => ({
          case: { $eq: ['$currency', code] },
          then: currencies[code].rate || 1,
        })),
        default: 1, // missing/unknown currency → treated as USD
      },
    };
    const trends = await Listing.aggregate([
      { $match: { available: true, sold: false, status: 'active', createdAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } } },
      { $group: { _id: '$category', count: { $sum: 1 }, avgPrice: { $avg: { $divide: ['$price', rateDivisor] } } } },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ]);
    res.json(trends);
  } catch (error) {
    console.error('Trends error:', error);
    res.status(500).json({ message: 'Failed to get trends' });
  }
});

// POST /api/ai-stylist/outfit-suggestion - Get outfit suggestions
router.post('/outfit-suggestion', auth, async (req, res) => {
  try {
    const { category, color } = req.body || {};
    // Both are written into a query as String paths: an object reached Mongoose
    // as a cast error (500) instead of a rejected request.
    const isOptionalText = (value) => value === undefined || value === null
      || (typeof value === 'string' && value.trim().length <= 40);
    if (!isOptionalText(category) || !isOptionalText(color)) {
      return res.status(400).json({ message: 'category and color must be strings' });
    }
    // Build query for complementary items
    const query = {
      available: true,
      sold: false,
      status: 'active',
      category: { $ne: category },
    };

    if (color) {
      query.color = color;
    }

    const items = await Listing.find(query).sort({ createdAt: -1 }).limit(6);
    res.json({ suggestions: items, confidence: items.length >= 3 ? 'high' : 'medium' });
  } catch (error) {
    res.status(500).json({ message: 'Failed to get outfit suggestions' });
  }
});

module.exports = router;