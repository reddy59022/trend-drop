const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { adminAuth } = require('../middleware/admin');
const { asNumber } = require('../utils/validators');
const TrendForecast = require('../models/TrendForecast');
const TrendAlert = require('../models/TrendAlert');
const Listing = require('../models/Listing');

// GET /api/trend-forecast - Get trend forecasts for all categories
router.get('/', auth, async (req, res) => {
  try {
    // Bounded like every other catalog list: the collection can hold one row
    // per category per regeneration, and the public response was unbounded.
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 50), 50));
    const forecasts = await TrendForecast.find({ isActive: true })
      .populate('trendingItems.listing', 'title price images category')
      .sort({ confidence: -1, lastUpdated: -1 })
      .limit(limit);

    res.json(forecasts);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch trend forecasts' });
  }
});

// GET /api/trend-forecast/personalized - Get personalized trend recommendations
router.get('/personalized', auth, async (req, res) => {
  try {
    const user = req.user;
    
    // Get user's past listing categories to personalize recommendations. A
    // distinct projection avoids loading every listing (and every field of it)
    // a high-volume seller ever created, just to build a Set of categories.
    const userCategories = (await Listing.distinct('category', { seller: user._id }))
      .filter((category) => typeof category === 'string' && category.trim());

    // Bounded like GET /trend-forecast: the collection holds one row per
    // category per regeneration, and this response was unbounded.
    const forecasts = await TrendForecast.find({
      category: { $in: userCategories.length > 0 ? userCategories : ['Women', 'Men', 'Kids'] },
      isActive: true
    })
      .sort({ confidence: -1, lastUpdated: -1 })
      .limit(50)
      .populate('trendingItems.listing', 'title price images category');

    res.json(forecasts);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch personalized trends' });
  }
});

// GET /api/trend-forecast/alerts - Get saved alert preferences (must be before
// the category catch-all so "alerts" is not treated as a category name).
router.get('/alerts', auth, async (req, res) => {
  try {
    const alert = await TrendAlert.findOne({ user: req.user._id });
    res.json(alert || { categories: [], notificationType: 'email', isActive: false });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch trend alerts' });
  }
});

// GET /api/trend-forecast/:category - Get forecast for specific category
router.get('/:category', auth, async (req, res) => {
  try {
    const forecast = await TrendForecast.findOne({
      category: req.params.category,
      isActive: true
    }).populate('trendingItems.listing', 'title price images category');

    if (!forecast) {
      return res.status(404).json({ message: 'No forecast found for this category' });
    }

    res.json(forecast);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch category forecast' });
  }
});

// GET /api/trend-forecast/:category/trending - Get trending items for category
router.get('/:category/trending', auth, async (req, res) => {
  try {
    const forecast = await TrendForecast.findOne({
      category: req.params.category,
      isActive: true
    }).populate('trendingItems.listing', 'title price images category');

    if (!forecast) {
      return res.status(404).json({ message: 'No forecast found for this category' });
    }

    res.json(forecast.trendingItems || []);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch trending items' });
  }
});

// A forecast is global catalog data. Input is validated first (a missing or
// object-typed category used to reach Mongoose and answer 500), so a malformed
// request is a 400 for everyone; only then does the administrator gate apply.
const validateGenerateBody = (req, res, next) => {
  const { category, timeframe = 'weekly' } = req.body || {};
  if (typeof category !== 'string' || !category.trim() || category.trim().length > 50) {
    return res.status(400).json({ message: 'category is required' });
  }
  if (!['daily', 'weekly', 'monthly', 'seasonal'].includes(timeframe)) {
    return res.status(400).json({ message: 'timeframe must be daily, weekly, monthly or seasonal' });
  }
  req.forecastRequest = { categoryName: category.trim(), timeframe };
  return next();
};

// POST /api/trend-forecast/generate - Generate new forecast data
router.post('/generate', auth, validateGenerateBody, adminAuth, async (req, res) => {
  try {
    const { categoryName, timeframe } = req.forecastRequest;

    // Get listings for the category to analyze (only the ids are needed, and
    // the scan is bounded: ten items are kept out of it).
    const listings = await Listing.find({
      category: categoryName,
      status: 'active'
    }).select('_id').sort({ createdAt: -1 }).limit(500);

    // Simple ML simulation - calculate demand based on recent views/sales
    const forecast = {
      category: categoryName,
      predictedDemand: Math.floor(Math.random() * 50) + 20, // 20-70% predicted growth
      confidence: Math.floor(Math.random() * 30) + 70, // 70-99% confidence
      timeframe,
      trendingItems: listings.slice(0, 10).map(listing => ({
        listing: listing._id,
        trendScore: Math.floor(Math.random() * 100) + 1
      })),
      isActive: true
    };

    const savedForecast = await TrendForecast.findOneAndUpdate(
      { category: categoryName, isActive: true },
      forecast,
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    );

    res.json(savedForecast);
  } catch (error) {
    res.status(500).json({ message: 'Failed to generate forecast' });
  }
});

// POST /api/trend-forecast/alerts - Set up trend alerts
router.post('/alerts', auth, async (req, res) => {
  try {
    const { categories, notificationType = 'email' } = req.body;

    if (!Array.isArray(categories) || categories.length === 0 || categories.length > 20
      || categories.some((category) => typeof category !== 'string' || !category.trim())) {
      return res.status(400).json({ message: 'categories must be a non-empty array of names' });
    }
    // Each name was unbounded, so a single client could store a megabyte
    // category string that is then echoed by GET /alerts.
    if (categories.some((category) => category.trim().length > 50)) {
      return res.status(400).json({ message: 'each category must be at most 50 characters' });
    }
    if (!['email', 'push'].includes(notificationType)) {
      return res.status(400).json({ message: 'notificationType must be email or push' });
    }

    const uniqueCategories = [...new Set(categories.map((category) => category.trim()))];
    const alert = await TrendAlert.findOneAndUpdate(
      { user: req.user._id },
      {
        $set: {
          categories: uniqueCategories,
          notificationType,
          isActive: true,
        },
        $setOnInsert: { user: req.user._id },
      },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    );

    // Preserve the existing client contract (a list of active alert rows)
    // while the persisted preference is the source of truth.
    const forecasts = await TrendForecast.find({
      category: { $in: uniqueCategories },
      isActive: true
    });

    res.json({
      alert,
      alerts: forecasts.map(f => ({
        category: f.category,
        predictedDemand: f.predictedDemand,
        alertActive: true
      }))
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to set up alerts' });
  }
});

module.exports = router;