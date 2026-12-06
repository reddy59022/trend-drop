const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const Listing = require('../models/Listing');
const { sortByUsdPrice } = require('../utils/usdPriceSort');
const { escapeRegex } = require('../utils/validators');

// ===================== PRICE SUGGESTION AI =====================
// ML-based price recommendations based on market data

// Condition multipliers. The keys must cover what the Listing schema actually
// accepts ('New with tags', 'New without tags', …): the table only knew
// 'New'/'Like New', so the most common real condition fell through to the 1.0
// default and was suggested at the same price as a brand-new tagged item.
const CONDITION_MULTIPLIERS = {
  'New with tags': 1.0,
  'New without tags': 0.9,
  New: 1.0,
  'Like New': 0.85,
  Good: 0.7,
  Fair: 0.5,
  Poor: 0.3,
};

// Prototype-safe map: the key is user-controlled (from request data).
// A plain object literal inherits Object.prototype, so a key like
// 'constructor'/'__proto__'/'toString' returns a truthy inherited member and
// bypasses the `|| default` fallback -> NaN money math. A null-prototype
// object makes any non-configured key fall back exactly like an unknown key.
Object.setPrototypeOf(CONDITION_MULTIPLIERS, null);

// Brand multipliers (premium brands)
const BRAND_MULTIPLIERS = {
  'Louis Vuitton': 3.0,
  Gucci: 2.8,
  Chanel: 3.2,
  Hermes: 4.0,
  Rolex: 2.5,
  Nike: 0.9,
  Adidas: 0.85,
  Apple: 1.2,
  Samsung: 1.0,
};

// Prototype-safe map: the key is user-controlled (from request data).
// A plain object literal inherits Object.prototype, so a key like
// 'constructor'/'__proto__'/'toString' returns a truthy inherited member and
// bypasses the `|| default` fallback -> NaN money math. A null-prototype
// object makes any non-configured key fall back exactly like an unknown key.
Object.setPrototypeOf(BRAND_MULTIPLIERS, null);

// Category base prices
const CATEGORY_BASE_PRICES = {
  Men: 50,
  Women: 60,
  Kids: 30,
  Electronics: 100,
  Home: 40,
  Sports: 35,
};

// Prototype-safe map: the key is user-controlled (from request data).
// A plain object literal inherits Object.prototype, so a key like
// 'constructor'/'__proto__'/'toString' returns a truthy inherited member and
// bypasses the `|| default` fallback -> NaN money math. A null-prototype
// object makes any non-configured key fall back exactly like an unknown key.
Object.setPrototypeOf(CATEGORY_BASE_PRICES, null);

// GET /api/price-suggestions/settings - Get price suggestion configuration
router.get('/settings', (req, res) => {
  res.json({
    seasonalityMultiplier: 1.1, // 10% boost during peak seasons
    conditionMultipliers: CONDITION_MULTIPLIERS,
    brandMultipliers: Object.keys(BRAND_MULTIPLIERS),
    basePrices: CATEGORY_BASE_PRICES,
  });
});

// POST /api/price-suggestions/suggest - Get AI price suggestion
router.post('/suggest', auth, async (req, res) => {
  try {
    const { title, category, brand, condition } = req.body;
    
    // Calculate base price
    let suggestedPrice = CATEGORY_BASE_PRICES[category] || 50;
    
    // Apply brand multiplier
    if (brand && BRAND_MULTIPLIERS[brand]) {
      suggestedPrice *= BRAND_MULTIPLIERS[brand];
    }
    
    // Apply condition multiplier
    if (condition && CONDITION_MULTIPLIERS[condition]) {
      suggestedPrice *= CONDITION_MULTIPLIERS[condition];
    }
    
    // Apply seasonality (placeholder - would integrate with actual seasonal data)
    const month = new Date().getMonth();
    const isHolidaySeason = [10, 11, 0].includes(month); // Nov, Dec, Jan
    if (isHolidaySeason) {
      suggestedPrice *= 1.1;
    }
    
    // Round to nearest dollar
    suggestedPrice = Math.round(suggestedPrice);
    
    // Generate price range
    const priceRange = {
      min: Math.max(5, Math.round(suggestedPrice * 0.7)),
      max: Math.round(suggestedPrice * 1.3),
    };
    
    res.json({
      suggestedPrice,
      priceRange,
      breakdown: {
        basePrice: CATEGORY_BASE_PRICES[category] || 50,
        brandMultiplier: BRAND_MULTIPLIERS[brand] || 1,
        conditionMultiplier: CONDITION_MULTIPLIERS[condition] || 1,
        seasonality: isHolidaySeason ? 1.1 : 1,
      },
    });
  } catch (error) {
    console.error('Price suggestion error:', error);
    res.status(500).json({ message: 'Failed to generate price suggestion' });
  }
});

// POST /api/price-suggestions/similar - Find similar sold listings
router.post('/similar', auth, async (req, res) => {
  try {
    const { title, category, brand } = req.body;

    // Body values become query fields. An operator object (`{$ne: null}`,
    // `{$regex: ...}`) would be executed as part of the filter, letting the
    // caller search outside the comparable they asked for. They must be plain
    // short strings or absent.
    const isOptionalString = (value, max = 120) => value === undefined
      || value === null
      || (typeof value === 'string' && value.length <= max);
    if (!isOptionalString(title) || !isOptionalString(category) || !isOptionalString(brand)) {
      return res.status(400).json({ message: 'title, category and brand must be strings' });
    }
    
    // Search for similar sold listings
    const searchQuery = {
      sold: true,
      available: false,
    };
    
    // Category and brand are stored as typed by the seller, so an exact match
    // missed the same value padded or in different case — a comparable that
    // exists returned "no comparables". Brand is a regex here: escape it.
    const trimmedCategory = typeof category === 'string' ? category.trim() : '';
    const trimmedBrand = typeof brand === 'string' ? brand.trim() : '';
    if (trimmedCategory) searchQuery.category = trimmedCategory;
    if (trimmedBrand) {
      searchQuery.brand = { $regex: escapeRegex(trimmedBrand), $options: 'i' };
    }
    
    // Ranked by USD value: sorting the raw numbers listed a ¥25000 ($167) sale
    // above a $200 one. Seller is not populated here; callers only render the
    // comparable item's own fields.
    const listings = await sortByUsdPrice(Listing, {
      filter: searchQuery,
      direction: -1,
      limit: 10,
      populateSeller: false,
    });
    
    res.json({ similar: listings });
  } catch (error) {
    console.error('Similar listings error:', error);
    res.status(500).json({ message: 'Failed to find similar listings' });
  }
});

// GET /api/price-suggestions/trends - Get market trends data
router.get('/trends', async (req, res) => {
  try {
    const { category } = req.query;
    if (category !== undefined && typeof category !== 'string') {
      return res.status(400).json({ message: 'category must be a string' });
    }
    
    // Placeholder for actual trend data (would integrate with analytics service)
    const allCategories = [
      { category: 'Electronics', trend: 'up', changePercent: 15 },
      { category: 'Sneakers', trend: 'up', changePercent: 22 },
      { category: 'Designer', trend: 'stable', changePercent: 2 },
      { category: 'Vintage', trend: 'up', changePercent: 8 },
    ];
    // `category` was destructured and then never used, so asking for one
    // category returned every category's trend.
    const wanted = typeof category === 'string' ? category.trim().toLowerCase() : '';
    const trendingCategories = wanted
      ? allCategories.filter((entry) => entry.category.toLowerCase() === wanted)
      : allCategories;
    
    res.json({ trendingCategories });
  } catch (error) {
    console.error('Trends error:', error);
    res.status(500).json({ message: 'Failed to fetch trends' });
  }
});

module.exports = router;