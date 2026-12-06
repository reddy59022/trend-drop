const express = require('express');
const router = express.Router();
const { isValidObjectId, asNumber, escapeRegex } = require('../utils/validators');
const { formatMoney } = require('../utils/money');
const { priceRangeClauses } = require('../utils/priceFilter');
const { paginateByUsdPrice } = require('../utils/usdPriceSort');
const { currencies, countryCurrencyMap, toUsdAmount, getCurrencyByCountry } = require('../config/currencies');

// Platform catalog floor, denominated in USD (the platform's settlement
// currency). A listing priced in another currency must clear the USD value of
// this amount, never the raw figure.
const MIN_LISTING_PRICE_USD = 5;
const minPriceMessage = `Minimum listing price is USD ${MIN_LISTING_PRICE_USD.toFixed(2)}`;
const belowMinPrice = (amount, currency) =>
  toUsdAmount(amount, currency || 'USD') < MIN_LISTING_PRICE_USD;
const Listing = require('../models/Listing');
const User = require('../models/User');
const Auction = require('../models/Auction');
const { auth, optionalAuth } = require('../middleware/auth');
const upload = require('../middleware/upload');
const { validateUploadedImages } = require('../middleware/upload');
const { paginate } = require('../utils/pagination');
const { isInternationalShippingEnabled } = require('../config/features');
const {
  normalizeCountry,
  visibilityCountry,
  withCountryVisibility,
  withCountryMatch,
  marketScope,
} = require('../utils/listingVisibility');
const { hasActiveShopBoost, applyShopBoostToSeller } = require('../services/shopBoostService');
const { parseAutoRespondBody, buildAutoRespondForCreate } = require('../services/autoRespondService');
const { getWishlistUserIds, notifyWishlisters } = require('../services/wishlistAlerts');
const {
  requireSellerReady,
  blockFlaggedSeller,
  loadSellerReadiness,
  sendSellerNotReady,
  markFirstListingComplete,
} = require('../utils/sellerReadiness');

const LISTING_LIST_FIELDS = 'title price currency originalPrice images videoUrl seller category brand size condition likes sold createdAt status boost shipsFrom';
// The edit route writes straight through findByIdAndUpdate, which runs no
// schema validators: an out-of-enum category/condition was persisted (the item
// then disappeared from every category page) and over-long text bypassed the
// schema maxlengths. Same values the schema accepts.
const LISTING_CATEGORIES = ['Women', 'Men', 'Kids', 'Electronics', 'Home', 'Beauty', 'Accessories', 'Clothing'];
const LISTING_CONDITIONS = ['New with tags', 'New without tags', 'Good', 'Fair', 'Poor'];
const TITLE_MAX = 150;
const DESCRIPTION_MAX = 2000;
const WEIGHT_UNITS = ['kg', 'lb', 'oz'];
// Comments live inside the listing document, which Mongo caps at 16MB, and
// every listing read populates them. Without a per-listing cap any account
// could grow a single document until writes failed.
const MAX_COMMENTS_PER_LISTING = 500;
const USER_PUBLIC_FIELDS = 'name avatar';

// Feature 3 — expose a computed `boosted` boolean on catalog docs so cards
// can render the boost badge (works for individual + shop-boosted items).
// Aggregation-backed pagination for the price sorts: an explicit projection so
// seller-only settings on the listing never leak, and ordering by USD value so
// mixed currencies sort by what items actually cost.
const LISTING_AGG_PROJECT = Object.fromEntries(
  LISTING_LIST_FIELDS.split(' ').map((field) => [field, 1]),
);

const markBoosted = (doc) => {
  if (doc && typeof doc === 'object') {
    doc.boosted = doc.boost && doc.boost.active === true;
  }
  return doc;
};

// Listing image uploads.
// In test mode (or when Cloudinary credentials are absent) files are NOT
// uploaded to Cloudinary — a deterministic local placeholder URL is stored
// instead so listing creation works offline and in CI without network or
// secrets. Production still uploads to Cloudinary.
const uploadListingImages = async (files) => {
  const imageUrls = [];
  if (!files || files.length === 0) return imageUrls;
  const cloudConfigured = process.env.CLOUDINARY_CLOUD_NAME
    && process.env.CLOUDINARY_API_KEY
    && process.env.CLOUDINARY_API_SECRET;
  // Local and E2E environments carry the three variable names with placeholder
  // values; calling Cloudinary with those fails, so treat them as unset.
  const placeholderCreds = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']
    .some((key) => /placeholder|changeme|your[-_ ]?key/i.test(process.env[key] || ''));
  const useMock = process.env.NODE_ENV === 'test' || !cloudConfigured || placeholderCreds;
  if (useMock) {
    for (const file of files) {
      imageUrls.push(`test://listing-image/${Date.now()}-${file.originalname || 'image.png'}`);
    }
    return imageUrls;
  }
  const { cloudinary } = require('../config/cloudinary');
  for (const file of files) {
    const b64 = Buffer.from(file.buffer).toString('base64');
    const dataURI = `data:${file.mimetype};base64,${b64}`;
    const result = await cloudinary.uploader.upload(dataURI, {
      folder: 'trend-drop/listings',
      transformation: [{ width: 800, height: 800, crop: 'limit' }],
    });
    imageUrls.push(result.secure_url);
  }
  return imageUrls;
};

router.get('/', optionalAuth, async (req, res) => {
  try {
    const { asText, asNumber } = require('../utils/validators');
    // Query values arrive as objects/arrays for hostile inputs like
    // ?minPrice[$gt]=1 or ?brand[]=x; coerce to scalars so Mongoose never
    // sees an object where it casts (CastError -> 500).
    const category = asText(req.query.category);
    const brand = asText(req.query.brand);
    const size = asText(req.query.size);
    const condition = asText(req.query.condition);
    const search = asText(req.query.search);
    const sort = asText(req.query.sort);
    const minPrice = asNumber(req.query.minPrice, undefined);
    const maxPrice = asNumber(req.query.maxPrice, undefined);
    const priceCurrency = asText(req.query.priceCurrency);
    const page = asNumber(req.query.page, 1);
    const limit = asNumber(req.query.limit, 20);
    const pageNum = Math.max(1, Math.min(page || 1, 100));
    const limitNum = Math.max(1, Math.min(limit || 20, 50));

    let query = { available: true, sold: false, quantity: { $gt: 0 }, status: 'active' };

    if (category) query.category = category;
    // Escape metacharacters: a brand typed as "[" or "(" would otherwise be
    // an invalid MongoDB pattern (500) and "\\.*" would match everything.
    if (brand) query.brand = { $regex: escapeRegex(brand), $options: 'i' };
    if (size) query.size = size;
    if (condition) query.condition = condition;
    // Domestic-only market: the catalog is the viewer's own origin country.
    // Applied to the FILTER (not post-fetch) so pagination totals/counts match
    // exactly what is visible — every own-country listing, nothing foreign.
    const country = await visibilityCountry(req);

    // A price filter is entered in the shopper's display currency, but a listing
    // stores the seller's currency; comparing the raw numbers mixed them.
    const requestedCurrency = String(priceCurrency || '').toUpperCase();
    const userCurrency = String(req.user?.currency || '').toUpperCase();
    const viewerCurrency = currencies[requestedCurrency]
      ? requestedCurrency
      : currencies[userCurrency]
        ? userCurrency
        : (countryCurrencyMap[country] || 'USD');
    const priceClauses = priceRangeClauses({ minPrice, maxPrice, currency: viewerCurrency });
    if (priceClauses.length) {
      query.$and = [...(query.$and || []), { $or: priceClauses }];
    }
    if (search) {
      const safeSearch = escapeRegex(search);
      // $and keeps the text search compatible with the price clauses above,
      // which also need a top-level $or.
      query.$and = [...(query.$and || []), {
        $or: [
          { title: { $regex: safeSearch, $options: 'i' } },
          { brand: { $regex: safeSearch, $options: 'i' } },
          { description: { $regex: safeSearch, $options: 'i' } },
        ],
      }];
    }

    let sortOption = { 'boost.priorityScore': -1, createdAt: -1 }; // Feature 3: boosted first
    if (sort === 'price_low') sortOption = { price: 1 };
    else if (sort === 'price_high') sortOption = { price: -1 };
    else if (sort === 'popular') sortOption = { likesCount: -1 };
    else if (sort === 'newest') sortOption = { createdAt: -1 };

    const listFilter = withCountryVisibility(query, country);
    const result = (sort === 'price_low' || sort === 'price_high')
      ? await paginateByUsdPrice(Listing, {
        filter: listFilter,
        page: pageNum,
        limit: limitNum,
        direction: sort === 'price_low' ? 1 : -1,
        project: LISTING_AGG_PROJECT,
      })
      : await paginate(Listing, {
        page: pageNum,
        limit: limitNum,
        maxLimit: 50,
        sort: sortOption,
        filter: listFilter,
        select: LISTING_LIST_FIELDS,
        populate: { path: 'seller', select: USER_PUBLIC_FIELDS },
        lean: true,
      });

    if (Array.isArray(result.docs)) result.docs.forEach(markBoosted);

    res.json({ listings: result.docs, ...result.pagination, marketScope: marketScope(country) });
  } catch (error) {
    console.error(error);
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// GET /api/listings/marketplace-stats - Public, real marketplace numbers
// ============================================================
// The landing page used to render hard-coded figures ("1M+ Items Listed",
// "50K+ Active Sellers", per-category counts) that nothing ever measured.
// Fabricated social proof is misleading advertising on a live marketplace, so
// these numbers now come from the same filter the catalog uses: active,
// available, unsold, in stock. Aggregations are cached briefly because the
// home page asks on every visit.
const marketStatsCache = require('../services/marketplaceStatsCache');

router.get('/marketplace-stats', async (req, res) => {
  try {
    // Same scope the catalog list uses, so the tiles can only advertise what the
    // visitor can actually browse. Keyed by market: one shared entry would let
    // the first visitor's country decide the headline for everyone else.
    const country = await visibilityCountry(req);
    const cacheKey = country || 'ALL';
    const cached = marketStatsCache.get(cacheKey);
    if (cached) {
      return res.json(cached);
    }

    const liveListing = withCountryMatch(
      { status: 'active', available: true, sold: false, quantity: { $gt: 0 } },
      country,
    );
    const [facets] = await Listing.aggregate([
      { $match: liveListing },
      {
        $facet: {
          total: [{ $count: 'n' }],
          sellers: [{ $group: { _id: '$seller' } }, { $count: 'n' }],
          categories: [{ $group: { _id: '$category', count: { $sum: 1 } } }],
        },
      },
    ]);

    const { getSupportedCountries } = require('../config/marketplace');
    const categories = (facets.categories || [])
      .filter((c) => c._id)
      .map((c) => ({ name: String(c._id), count: c.count }))
      .sort((a, b) => b.count - a.count);

    const body = {
      totalListings: (facets.total[0] || {}).n || 0,
      totalSellers: (facets.sellers[0] || {}).n || 0,
      totalCountries: getSupportedCountries().length,
      categories,
      marketScope: marketScope(country),
      generatedAt: new Date().toISOString(),
    };

    marketStatsCache.set(cacheKey, body);
    res.json(body);
  } catch (error) {
    console.error('Marketplace stats error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/search', optionalAuth, async (req, res) => {
  try {
    const { asText, asNumber, escapeRegex } = require('../utils/validators');
    const search = asText(req.query.q);
    const pageNum = Math.max(1, Math.min(asNumber(req.query.page, 1) || 1, 100));
    const limitNum = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));

    let query = { available: true, sold: false, quantity: { $gt: 0 }, status: 'active' };
    if (search) {
      const safe = escapeRegex(search);
      query.$or = [
        { title: { $regex: safe, $options: 'i' } },
        { brand: { $regex: safe, $options: 'i' } },
        { description: { $regex: safe, $options: 'i' } },
      ];
    }

    const country = await visibilityCountry(req);

    const result = await paginate(Listing, {
      page: pageNum,
      limit: limitNum,
      maxLimit: 50,
      sort: { 'boost.priorityScore': -1, createdAt: -1 },
      filter: withCountryVisibility(query, country),
      select: LISTING_LIST_FIELDS,
      populate: { path: 'seller', select: USER_PUBLIC_FIELDS },
      lean: true,
    });

    if (Array.isArray(result.docs)) result.docs.forEach(markBoosted);
    res.json({ listings: result.docs, ...result.pagination, marketScope: marketScope(country) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/user/:userId', optionalAuth, async (req, res) => {
  try {
    const { sort } = req.query;
    // Clamp page >=1 and limit to [1,50]: unbounded ?limit dumps the whole
    // seller catalog (DoS) and a non-numeric ?page NaNs the skip.
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));
    let sortOption = { createdAt: -1 };
    if (sort === 'price_low') sortOption = { price: 1 };
    else if (sort === 'price_high') sortOption = { price: -1 };
    // The closet's sort control offers Most Popular; without this mapping the
    // selection silently returned the newest-first list.
    else if (sort === 'popular') sortOption = { likesCount: -1, createdAt: -1 };

    // This endpoint backs the PUBLIC profile closet, but the seller dashboard
    // also reads it to manage drafts. Everyone else must see exactly what the
    // catalog shows (active + available + in stock); only the owner (or an
    // admin) may see unpublished/paused listings.
    const isOwner = req.user && String(req.user._id) === String(req.params.userId);
    const isAdmin = req.user && req.user.role === 'admin';
    let filter = { seller: req.params.userId, sold: false };
    if (!isOwner && !isAdmin) {
      filter.status = 'active';
      filter.available = true;
      filter.quantity = { $gt: 0 };
      // A domestic-only market also scopes public closets: a foreign seller's
      // items are not discoverable from here.
      filter = withCountryVisibility(filter, await visibilityCountry(req));
    }

    // A price sort must compare what items actually cost: ordering the raw
    // numbers put a JPY 100 item (≈ $0.67) below a $1 item. The catalog
    // already orders by USD value; the closet does the same here.
    const priceSorted = sort === 'price_low' || sort === 'price_high';
    // An aggregation `$match` does NOT cast: the route param is a string, so
    // `seller: '24-hex'` matched nothing and the closet rendered empty.
    const aggFilter = priceSorted
      ? { ...filter, seller: new (require('mongoose').Types.ObjectId)(String(req.params.userId)) }
      : filter;
    const result = priceSorted
      ? await paginateByUsdPrice(Listing, {
        filter: aggFilter,
        page,
        limit,
        direction: sort === 'price_low' ? 1 : -1,
        project: LISTING_AGG_PROJECT,
      })
      : await paginate(Listing, {
        page,
        limit,
        maxLimit: 50,
        sort: sortOption,
        filter,
        select: LISTING_LIST_FIELDS,
        populate: { path: 'seller', select: USER_PUBLIC_FIELDS },
        lean: true,
      });

    res.json({
      listings: result.docs.map(markBoosted),
      totalPages: result.pagination.totalPages,
      currentPage: result.pagination.currentPage,
      total: result.pagination.total,
    });
  } catch (error) {
    console.error(error);
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: 'Server error' });
  }
});

// PATCH /api/listings/bulk/auto-respond (Feature 4)
// Bulk auto-respond toggle for ALL of the seller's unsold listings.
// Bulk-enable stamps each listing with minPrice derived from percentOff:
//   - percentOff provided → minPrice = price × (1 - percentOff/100) (rounded to cents)
//   - percentOff omitted  → minPrice = price ("auto-accept offers at or above list price")
// Bulk-disable turns autoRespond off while preserving minPrice/autoOfferToLikers settings.
// percentOff must be a number between 0 and 100 (inclusive) when provided.
// autoOfferToLikers (boolean, optional): whether likers automatically receive
// an accepted offer at minPrice. Defaults to TRUE on bulk-enable — enabling
// auto-respond across the shop implies likers get instant offers (the
// per-listing "📨 auto-offer to likers" badge). Bulk-disable preserves it.
//
// IMPLEMENTATION NOTE: the update runs as an atomic aggregation-pipeline
// updateMany instead of per-listing save(). Document.save() runs FULL-document
// validation, and seeded/legacy listings can carry schema-invalid legacy
// fields (e.g. weight < 0.1 from the original seed data) — a full save on
// those docs throws ValidationError and 500s the whole bulk update. Pipeline
// updates only touch the autoRespond path, skip full-document validation,
// and complete in a single DB round trip for any number of listings.
// Registered before /:id routes so "bulk" is never parsed as an id.
router.patch('/bulk/auto-respond', auth, async (req, res) => {
  try {
    const { enabled, percentOff, autoOfferToLikers } = req.body;
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ message: 'enabled (boolean) is required' });
    }

    // Validate percentOff when provided (must be a number 0..100).
    let percentOffValue = null;
    if (percentOff !== undefined && percentOff !== null && percentOff !== '') {
      const parsed = Number(percentOff);
      if (isNaN(parsed) || parsed < 0 || parsed > 100) {
        return res.status(400).json({ message: 'percentOff must be a number between 0 and 100' });
      }
      percentOffValue = parsed;
    }

    // autoOfferToLikers: optional boolean; default TRUE on bulk-enable.
    let likersBool;
    if (autoOfferToLikers !== undefined && autoOfferToLikers !== null && autoOfferToLikers !== '') {
      likersBool = (autoOfferToLikers === true || autoOfferToLikers === 'true');
    } else {
      likersBool = true; // bulk-enable implies likers get auto offers
    }

    const filter = { seller: req.user._id, sold: false };

    if (enabled) {
      // Per-listing minPrice in one atomic pass (MongoDB ≥ 4.2 pipeline update):
      //   minPrice = price × (100 - percentOff) / 100, rounded to 2 decimals.
      // Legacy behavior (percentOff omitted) → factor 1 → minPrice = price.
      const keepFactor = percentOffValue !== null ? (100 - percentOffValue) / 100 : 1;
      await Listing.updateMany(filter, [
        {
          $set: {
            autoRespond: {
              enabled: true,
              minPrice: { $round: [{ $multiply: [{ $ifNull: ['$price', 0] }, keepFactor] }, 2] },
              currency: { $ifNull: ['$currency', 'USD'] },
              autoOfferToLikers: { $literal: likersBool },
              message: { $ifNull: ['$autoRespond.message', ''] },
            },
          },
        },
      ]);
    } else {
      // Bulk-disable: turn OFF while preserving minPrice/autoOfferToLikers/message.
      await Listing.updateMany(filter, { $set: { 'autoRespond.enabled': false } });
    }

    const updatedListings = await Listing.find(filter).select('_id autoRespond');
    const updated = updatedListings.length;
    const suffix = enabled ? ` (${percentOffValue !== null ? `${percentOffValue}% off` : 'at list price'}${likersBool ? ', auto-offer to likers' : ''})` : '';
    res.json({
      message: `Auto-respond ${enabled ? 'enabled' : 'disabled'} for ${updated} listing${updated === 1 ? '' : 's'}${suffix}`,
      updated,
      percentOff: percentOffValue,
      autoOfferToLikers: enabled ? likersBool : undefined,
      listings: updatedListings.map((l) => ({ _id: l._id, autoRespond: l.autoRespond })),
    });
  } catch (error) {
    console.error('Bulk auto-respond error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/listings/my - Get current user's unsold listings (for auction creation)
router.get('/my', auth, async (req, res) => {
  try {
    // Parse query params as strings (Express query parser returns strings)
    const soldStr = req.query.sold;
    const availableStr = req.query.available;
    const status = req.query.status;

    const VALID_STATUSES = ['draft', 'active', 'sold'];
    if (status !== undefined && !VALID_STATUSES.includes(status)) {
      return res.status(400).json({
        message: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}`,
      });
    }

    let query = { seller: req.user._id };

    if (status !== undefined) {
      // Explicit status filter: honor it exactly. Do NOT also apply the
      // unsold/available defaults — drafts live at available=false, so those
      // defaults would silently hide the very listings the caller asked for.
      query.status = status;
      if (soldStr !== undefined) query.sold = soldStr === 'true';
      if (availableStr !== undefined) query.available = availableStr === 'true';
    } else {
      // Default to unsold, available, active listings
      if (soldStr !== undefined) query.sold = soldStr === 'true';
      else query.sold = false;

      if (availableStr !== undefined) query.available = availableStr === 'true';
      else query.available = true;

      query.status = 'active';
    }

    const listings = await Listing.find(query)
      .populate('seller', 'name avatar')
      .sort({ createdAt: -1 });

    res.json({ listings });
  } catch (error) {
    console.error(error);
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/:id', optionalAuth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid listing ID' });
    }
    const listing = await Listing.findById(req.params.id)
      .populate('seller', 'name avatar bio location closetName followers following')
      .populate('comments.user', 'name avatar');

    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // The seller document can be gone (an account removed outside the
    // anonymize path). `listing.seller._id` then threw a TypeError for every
    // signed-in viewer, so the item's page 500'd instead of 404ing.
    if (!listing.seller) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // Drafts are visible only to their owner. Soft-deleted listings (written
    // by account deletion) must never be served again — they were previously
    // still publicly readable by id.
    const isOwner = req.user && listing.seller._id.toString() === req.user._id.toString();
    const isAdmin = req.user && req.user.role === 'admin';
    if (listing.status === 'deleted' || (listing.status === 'draft' && !isOwner)) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // Domestic-only market: a foreign item is not viewable even by direct
    // link, so a search result never exposes what checkout would refuse. The
    // owner (their own closet) and admins keep full access.
    const country = await visibilityCountry(req);
    if (country && !isOwner && !isAdmin
      && normalizeCountry(listing.shipsFrom) !== country) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // Same visibility scope as the catalog: an out-of-stock item is not
    // browsable, so it must not be offered as a "similar item" either.
    const similar = await Listing.find(withCountryVisibility({
      _id: { $ne: listing._id },
      category: listing.category,
      available: true,
      sold: false,
      status: 'active',
      quantity: { $gt: 0 },
    }, country))
      .populate('seller', 'name avatar')
      .limit(6);

    res.json({ listing, similar, marketScope: marketScope(country) });
  } catch (error) {
    console.error(error);
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/', auth, requireSellerReady, upload.array('images', 10), validateUploadedImages, async (req, res) => {
  try {
    const {
      title, description, price, originalPrice,
      category, brand, size, condition, color,
      weight, weightUnit, shipsFrom, currency,
      domesticShipping, internationalShipping, freeShipping, shippingCost,
      quantity, videoUrl, status,
      boostTier, boostDuration,
    } = req.body;

    const imageUrls = await uploadListingImages(req.files);

    // Catalog integrity guards (TDD gap audit GA-1): the min-price guard alone
    // let garbage through — NaN < 5 is false, fractional/negative quantities
    // corrupted inventory math, non-ISO currency codes broke the
    // multi-currency contract, and originalPrice below price produced
    // negative discount math in the UI.
    const numericPrice = Number(price);
    if (!Number.isFinite(numericPrice)) {
      return res.status(400).json({ message: 'Price must be a valid number' });
    }
    // A listing created without an explicit currency is priced in the money of
    // the country it ships from, not USD. Defaulting to USD put dollar prices
    // on Italian and Australian listings from API/mobile clients that relied on
    // the server's country resolution.
    const listingCountry = String(shipsFrom || req.user.country || 'US').toUpperCase();
    const requestedCurrency = currency
      ? String(currency).toUpperCase()
      : (countryCurrencyMap[listingCountry] || 'USD');

    // The floor is USD 5: a €4 or ¥600 item is below it even though the raw
    // number is not.
    if (belowMinPrice(numericPrice, requestedCurrency)) {
      return res.status(400).json({ message: minPriceMessage });
    }

    if (quantity !== undefined && quantity !== '') {
      const numericQuantity = Number(quantity);
      if (!Number.isInteger(numericQuantity) || numericQuantity <= 0) {
        return res.status(400).json({ message: 'Quantity must be a positive whole number' });
      }
    }

    let normalizedCurrency = requestedCurrency;
    if (currency) {
      const { getAllCurrencyCodes } = require('../config/currencies');
      normalizedCurrency = String(currency).toUpperCase();
      if (!getAllCurrencyCodes().includes(normalizedCurrency)) {
        return res.status(400).json({ message: 'Unsupported currency code' });
      }
    }

    if (originalPrice !== undefined && originalPrice !== null && originalPrice !== '') {
      const numericOriginal = Number(originalPrice);
      if (!Number.isFinite(numericOriginal) || numericOriginal < numericPrice) {
        return res.status(400).json({ message: 'Original price must be greater than or equal to the listing price' });
      }
    }

    // Feature 2 — international shipping flag: when disabled, listings may
    // NOT declare cross-country shipping.
    const wantsInternational = internationalShipping === 'true' || internationalShipping === true;
    if (wantsInternational && !isInternationalShippingEnabled()) {
      return res.status(400).json({
        message: "International shipping is currently disabled. This listing can only ship within the seller's country.",
      });
    }

    let boostData = { active: false, tier: '', durationDays: 14, fee: 0, priorityScore: 0 };

    if (boostTier && ['standard', 'premium', 'elite'].includes(boostTier)) {
      const { calculateBoostFee } = require('../config/boost');
      const duration = boostDuration ? Number(boostDuration) : 14;
      const boostInfo = calculateBoostFee(Number(price), boostTier, duration);
      boostData = {
        active: true,
        tier: boostTier,
        startDate: new Date(),
        endDate: new Date(Date.now() + duration * 24 * 60 * 60 * 1000),
        durationDays: duration,
        fee: boostInfo.fee,
        priorityScore: boostInfo.priorityScore,
      };
    }

    const isDraft = status === 'draft';

    // Feature 4 — auto-respond / enterprise auto-offer at creation.
    const arParsed = parseAutoRespondBody(req.body);
    const arBuild = buildAutoRespondForCreate(arParsed, { price: Number(price), currency: currency || 'USD' });
    if (arBuild.error) {
      return res.status(400).json({ message: arBuild.error });
    }

    const listing = await Listing.create({
      seller: req.user._id,
      title,
      description,
      price: numericPrice,
      originalPrice: originalPrice ? Number(originalPrice) : undefined,
      currency: normalizedCurrency,
      images: imageUrls,
      videoUrl: videoUrl || '',
      category,
      brand,
      size,
      condition,
      color,
      weight: weight ? Number(weight) : 0.5,
      weightUnit: weightUnit || 'kg',
      shipsFrom: shipsFrom || 'US',
      shipping: {
        domestic: domesticShipping !== 'false' && domesticShipping !== false,
        international: internationalShipping === 'true' || internationalShipping === true,
        freeShipping: freeShipping === 'true' || freeShipping === true,
        shippingCost: shippingCost ? Number(shippingCost) : 0,
      },
      status: isDraft ? 'draft' : 'active',
      available: !isDraft,
      quantity: quantity ? Number(quantity) : 1,
      boost: boostData,
      autoRespond: arBuild.autoRespond,
    });

    await markFirstListingComplete(req.user._id);

    // Feature 3 — if the seller has an active shop boost, the new listing
    // joins the shop boost (basic tier, highest priority) automatically.
    if (await hasActiveShopBoost(req.user._id)) {
      await applyShopBoostToSeller(req.user._id);
    }

    const savedListing = await Listing.findById(listing._id).populate('seller', 'name avatar');
    res.status(201).json({ listing: savedListing });
  } catch (error) {
    console.error(error);
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: 'Server error' });
  }
});

// Helper to process the PUT request body handling both multipart and JSON
router.put('/:id', auth, blockFlaggedSeller, (req, res, next) => {
  // Check if content type is multipart/form-data (has file uploads)
  if (req.headers['content-type'] && req.headers['content-type'].includes('multipart/form-data')) {
    upload.array('images', 10)(req, res, (err) => {
      if (err) return res.status(400).json({ message: err.message });
      return validateUploadedImages(req, res, next);
    });
  } else {
    // JSON body - skip multer
    next();
  }
}, async (req, res) => {
  try {
    let listing = await Listing.findById(req.params.id);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    if (listing.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const {
      title, description, price, originalPrice,
      category, brand, size, condition, color,
      weight, weightUnit, shipsFrom, currency,
      domesticShipping, internationalShipping, freeShipping, shippingCost,
      quantity, videoUrl, status, available,
      boostTier, boostDuration, removeBoost,
      existingImages,
    } = req.body;

    // String-aware boolean coercion: multipart/form-data fields arrive as
    // strings ("true"/"false"), so Boolean("false") would incorrectly be true.
    const toBool = (v) => {
      if (typeof v === 'boolean') return v;
      if (v === 'true') return true;
      if (v === 'false') return false;
      return undefined;
    };

    // This route writes through findByIdAndUpdate, which runs no schema
    // validators: a non-string text field reached the cast layer as a
    // CastError (500), and "   " blanked the title of a live listing.
    for (const field of ['title', 'description', 'brand', 'size', 'color', 'videoUrl']) {
      const value = req.body[field];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        return res.status(400).json({ message: `${field} must be a string` });
      }
    }
    if (title !== undefined && title !== null && title.trim().length === 0) {
      return res.status(400).json({ message: 'Title must not be empty' });
    }

    const updateData = {};

    let imageUrls = [];
    if (existingImages) {
      try {
        const imagesToKeep = typeof existingImages === 'string' ? JSON.parse(existingImages) : existingImages;
        if (Array.isArray(imagesToKeep)) {
          imageUrls = [...imagesToKeep];
        }
      } catch (e) {
        // ignore parse error
      }
    }

    if (req.files && req.files.length > 0) {
      const uploaded = await uploadListingImages(req.files);
      imageUrls.push(...uploaded);
    }

    if (imageUrls.length > 0 || existingImages !== undefined) {
      updateData.images = imageUrls;
    }

    if (title) updateData.title = title.trim();
    if (description) updateData.description = description;
    if (category) updateData.category = category;
    if (brand !== undefined) updateData.brand = brand;
    if (size !== undefined) updateData.size = size;
    if (condition) updateData.condition = condition;
    if (color !== undefined) updateData.color = color;
    if (videoUrl !== undefined) updateData.videoUrl = videoUrl;
    if (quantity !== undefined && quantity !== '') {
      // GA-1h: fractional/negative quantities corrupt inventory math
      // ($inc quantity: -qty with qty=1.5 leaves half-units in stock).
      const numericQuantity = Number(quantity);
      if (!Number.isInteger(numericQuantity) || numericQuantity <= 0) {
        return res.status(400).json({ message: 'Quantity must be a positive whole number' });
      }
      updateData.quantity = numericQuantity;
    }
    if (status !== undefined && status !== null && status !== '') {
      // Sellers may only move a listing between draft and active. 'sold' is
      // written exclusively by the purchase flow (PATCH /:id/sold refuses it on
      // purpose) and 'deleted' only by account deletion/admin removal. Without
      // this whitelist a raw `{status:'sold'}` produced a sold-but-never-
      // purchased listing and `{status:'banana'}` hid the row from every
      // status:'active' query, since findByIdAndUpdate runs no validators.
      if (!['draft', 'active'].includes(String(status))) {
        return res.status(400).json({ message: 'Status can only be set to draft or active' });
      }
      updateData.status = String(status);
      if (status === 'active') updateData.available = true;
      if (status === 'draft') updateData.available = false;
    }
    if (available !== undefined) {
      const b = toBool(available);
      if (b !== undefined) updateData.available = b;
    }

    // Stock is a promise: a listing with no units left must not be published
    // (or re-published from a draft). Without this a sold-out draft became an
    // active, "available" item every buyer clicked into a failed checkout.
    if (updateData.status === 'active' || updateData.available === true) {
      const effectiveQuantity = updateData.quantity !== undefined ? updateData.quantity : listing.quantity;
      if (Number(effectiveQuantity) <= 0) {
        return res.status(400).json({ message: 'A listing with no stock left cannot be published' });
      }
    }

    // A live auction is a promise to bidders: their card holds are binding and
    // the close job will crown a winner. Pausing or hiding the item mid-auction
    // left them bidding on something checkout could no longer sell (DELETE
    // /:id already refuses exactly this).
    if (updateData.status === 'draft' || updateData.available === false) {
      const liveAuction = await Auction.findOne({
        listing: listing._id,
        status: { $in: ['active', 'scheduled'] },
      }).select('_id');
      if (liveAuction) {
        return res.status(400).json({
          message: 'This listing has a live auction and cannot be paused. Cancel the auction first.',
        });
      }
    }

    // Publishing (edit or un-draft) goes through the same readiness gate as
    // creation: no live listing without onboarding and a real ship-from.
    if (updateData.status === 'active' || updateData.available === true) {
      const readiness = await loadSellerReadiness(req.user._id);
      if (!readiness.ready) return sendSellerNotReady(res, readiness);
    }

    if (price !== undefined && price !== null && price !== '') {
      // GA-1g: a non-numeric price must be a 400 client error, not a 500
      // CastError from $set (the old `NaN < 5` check never fired).
      const numericPrice = Number(price);
      if (!Number.isFinite(numericPrice)) {
        return res.status(400).json({ message: 'Price must be a valid number' });
      }
      if (belowMinPrice(numericPrice, currency ? String(currency).toUpperCase() : (listing?.currency || 'USD'))) {
        return res.status(400).json({ message: minPriceMessage });
      }
      updateData.price = numericPrice;
    }
    if (currency !== undefined && currency !== null && currency !== '') {
      // Currency switching is part of the listing edit contract. It used to be
      // dropped from this route entirely, so a seller who changed USD -> EUR
      // got a 200 response while the listing kept charging the old currency.
      const { getAllCurrencyCodes } = require('../config/currencies');
      const normalizedCurrency = String(currency).toUpperCase();
      if (!getAllCurrencyCodes().includes(normalizedCurrency)) {
        return res.status(400).json({ message: 'Unsupported currency code' });
      }
      updateData.currency = normalizedCurrency;
    }

    if (originalPrice !== undefined && originalPrice !== null && originalPrice !== '') {
      // GA-1f: originalPrice below price produces negative discount math in
      // the client (1 - price / originalPrice < 0).
      const numericOriginal = Number(originalPrice);
      if (!Number.isFinite(numericOriginal)) {
        return res.status(400).json({ message: 'Original price must be a valid number' });
      }
      const effectivePrice = updateData.price !== undefined ? updateData.price : listing.price;
      if (numericOriginal < effectivePrice) {
        return res.status(400).json({ message: 'Original price must be greater than or equal to the listing price' });
      }
      updateData.originalPrice = numericOriginal;
    }

    if (weight !== undefined && weight !== null && weight !== '') {
      // The schema's min: 0.1 never runs on this update path, so a negative or
      // non-numeric weight used to be stored (or 500 as a CastError).
      const numericWeight = Number(weight);
      if (!Number.isFinite(numericWeight) || numericWeight < 0.1) {
        return res.status(400).json({ message: 'Weight must be a number of at least 0.1' });
      }
      updateData.weight = numericWeight;
    }
    if (weightUnit !== undefined && weightUnit !== null && weightUnit !== '') {
      if (!WEIGHT_UNITS.includes(String(weightUnit))) {
        return res.status(400).json({ message: `Weight unit must be one of: ${WEIGHT_UNITS.join(', ')}` });
      }
      updateData.weightUnit = String(weightUnit);
    }
    if (shipsFrom !== undefined && shipsFrom !== null && shipsFrom !== '') {
      if (typeof shipsFrom !== 'string') {
        return res.status(400).json({ message: 'shipsFrom must be a country code' });
      }
      // Only a real market can be a ship-from: the market-visibility filter
      // compares this against real country codes, so 'ZZ' stored fine and made
      // the listing invisible in every market (the CSV importer already
      // rejected it).
      const normalizedShipsFrom = shipsFrom.trim().toUpperCase();
      const { getAllCountryCodes } = require('../config/countries');
      if (!getAllCountryCodes().includes(normalizedShipsFrom)) {
        return res.status(400).json({ message: 'shipsFrom must be a supported country code' });
      }
      updateData.shipsFrom = normalizedShipsFrom;
    }

    const shippingUpdate = {};
    if (domesticShipping !== undefined) shippingUpdate.domestic = domesticShipping === 'true' || domesticShipping === true;
    if (internationalShipping !== undefined) {
      shippingUpdate.international = internationalShipping === 'true' || internationalShipping === true;
      // Feature 2 — international shipping flag: when disabled, listings may
      // NOT switch on cross-country shipping.
      if (shippingUpdate.international && !isInternationalShippingEnabled()) {
        return res.status(400).json({
          message: "International shipping is currently disabled. This listing can only ship within the seller's country.",
        });
      }
    }
    if (freeShipping !== undefined) shippingUpdate.freeShipping = freeShipping === 'true' || freeShipping === true;
    if (shippingCost !== undefined && shippingCost !== null && shippingCost !== '') {
      // A negative cost becomes a discount funded by the platform, and Infinity
      // makes every downstream total Infinity; 'abc' used to 500 as a
      // CastError. Reject both as client errors before they reach the DB.
      const numericShipping = Number(shippingCost);
      if (!Number.isFinite(numericShipping) || numericShipping < 0) {
        return res.status(400).json({ message: 'Shipping cost must be a non-negative number' });
      }
      shippingUpdate.shippingCost = numericShipping;
    }
    
    if (Object.keys(shippingUpdate).length > 0) {
      updateData.shipping = { ...(listing.shipping ? listing.shipping.toObject() : {}), ...shippingUpdate };
    }

    // Boost handling
    if (removeBoost === 'true' || removeBoost === true) {
      updateData.boost = { active: false, tier: '', durationDays: 14, fee: 0, priorityScore: 0, individuallyBoosted: false };
    } else if (boostTier && ['standard', 'premium', 'elite'].includes(boostTier)) {
      const { calculateBoostFee } = require('../config/boost');
      const listingPrice = updateData.price || listing.price;
      const duration = boostDuration ? Number(boostDuration) : 14;
      const boostInfo = calculateBoostFee(listingPrice, boostTier, duration);
      updateData.boost = {
        active: true,
        tier: boostTier,
        startDate: new Date(),
        endDate: new Date(Date.now() + duration * 24 * 60 * 60 * 1000),
        durationDays: duration,
        fee: boostInfo.fee,
        priorityScore: boostInfo.priorityScore,
        individuallyBoosted: true, // Feature 3
      };
    } else if (updateData.price && listing.boost && listing.boost.active) {
      const { calculateBoostFee } = require('../config/boost');
      const boostInfo = calculateBoostFee(updateData.price, listing.boost.tier, listing.boost.durationDays || 14);
      const boostObj = listing.boost.toObject ? listing.boost.toObject() : listing.boost;
      updateData.boost = { ...boostObj, fee: boostInfo.fee };
    }

    // Feature 4 — auto-respond / enterprise auto-offer during edit.
    const { buildAutoRespondForUpdate } = require('../services/autoRespondService');
    const arParsedEdit = parseAutoRespondBody(req.body);
    if (arParsedEdit.provided) {
      const arBuildEdit = buildAutoRespondForUpdate(arParsedEdit, listing.autoRespond, {
        effectivePrice: updateData.price || listing.price,
        listingCurrency: listing.currency || 'USD',
      });
      if (arBuildEdit.error) {
        return res.status(400).json({ message: arBuildEdit.error });
      }
      if (arBuildEdit.autoRespond) {
        updateData.autoRespond = arBuildEdit.autoRespond;
      }
    }

    if (category !== undefined && !LISTING_CATEGORIES.includes(String(category))) {
      return res.status(400).json({ message: 'Unsupported category' });
    }
    if (condition !== undefined && !LISTING_CONDITIONS.includes(String(condition))) {
      return res.status(400).json({ message: 'Unsupported condition' });
    }
    if (typeof title === 'string' && title.length > TITLE_MAX) {
      return res.status(400).json({ message: `Title must be at most ${TITLE_MAX} characters` });
    }
    if (typeof description === 'string' && description.length > DESCRIPTION_MAX) {
      return res.status(400).json({ message: `Description must be at most ${DESCRIPTION_MAX} characters` });
    }

    const oldPrice = listing.price;

    listing = await Listing.findByIdAndUpdate(req.params.id, { $set: updateData }, { new: true }).populate('seller', 'name avatar');

    // Price drop notification & price history tracking
    if (updateData.price && listing.price < oldPrice) {
      const PriceHistory = require('../models/PriceHistory');
      const newPrice = listing.price;
      const priceDrop = oldPrice - newPrice;
      // Legacy rows can carry a price of 0 (the schema allows it), and
      // dividing by it produced "Infinity% off" in the alert.
      const dropPercent = oldPrice > 0 ? Math.round((priceDrop / oldPrice) * 100) : null;

      // Record price history
      try {
        await PriceHistory.create({
          listing: listing._id,
          price: newPrice,
          oldPrice,
          newPrice,
          changedBy: req.user._id,
          reason: 'price_drop',
        });
      } catch (histErr) {
        console.error('PriceHistory record error:', histErr);
      }

      // Notify likers AND wishlisters (excluding the seller). A user who did
      // both is deduped so they receive exactly one alert.
      const likers = listing.likes.filter(l => l.toString() !== req.user._id.toString());
      let wishlistUserIds = [];
      try {
        wishlistUserIds = await getWishlistUserIds(listing._id, req.user._id);
      } catch (watchErr) {
        console.error('Wishlist watcher lookup error:', watchErr);
      }
      const recipientIds = [...new Set([
        ...likers.map((id) => id.toString()),
        ...wishlistUserIds,
      ])];

      if (recipientIds.length > 0) {
        const message = `Price drop! "${listing.title}" is now ${formatMoney(newPrice, listing.currency)} (was ${formatMoney(oldPrice, listing.currency)}${dropPercent === null ? '' : `, ${dropPercent}% off`})`;
        const bulkOps = recipientIds.map(recipientId => ({
          updateOne: {
            filter: { _id: recipientId },
            update: {
              $push: {
                notifications: {
                  $each: [{
                    type: 'priceDrop',
                    from: req.user._id,
                    listing: listing._id,
                    message,
                    read: false,
                    createdAt: new Date(),
                  }],
                  $position: 0,
                },
              },
            },
          },
        }));
        try {
          await User.bulkWrite(bulkOps);

          // Update notified count on latest price history entry
          await PriceHistory.updateOne(
            { listing: listing._id, reason: 'price_drop', oldPrice },
            { $set: { notifiedLikers: likers.length } }
          );
        } catch (notifErr) {
          console.error('Price drop notification error:', notifErr);
        }
      }
    }

    // Feature 3 — if the seller has an active shop boost, keep the listing
    // joined (e.g. after disabling/enabling individual boost or repricing).
    if (await hasActiveShopBoost(listing.seller)) {
      await applyShopBoostToSeller(listing.seller);
      listing = await Listing.findById(listing._id).populate('seller', 'name avatar');
    }

    res.json({ listing });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.delete('/:id', auth, async (req, res) => {
  try {
    const listing = await Listing.findById(req.params.id);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    if (listing.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    // Data-integrity guard: a listing that has been sold (fully or partially)
    // is referenced by transactions, returns and payouts. Hard-deleting it
    // would corrupt order history, break refund/return flows and leave
    // auction winners holding a phantom win. Sellers should relist instead.
    if (listing.sold || (listing.quantitySold || 0) > 0) {
      return res.status(400).json({
        message: 'This listing has been sold and cannot be deleted — it is part of order history. Relist it instead.',
      });
    }

    // An auction that is live OR scheduled must be cancelled before its listing
    // can be removed. Blocking only 'active' let a seller delete the item a
    // scheduled auction was already advertising: the cron later activates an
    // auction with no listing, and bidders hold a win over a phantom item.
    const liveAuction = await Auction.findOne({
      listing: listing._id,
      status: { $in: ['active', 'scheduled'] },
    });
    if (liveAuction) {
      return res.status(400).json({
        message: 'This listing has an auction and cannot be deleted. Cancel the auction first.',
      });
    }

    if (listing.images && listing.images.length > 0) {
      try {
        const { cloudinary } = require('../config/cloudinary');
        for (const imageUrl of listing.images) {
          const parts = imageUrl.split('/');
          const folderIdx = parts.findIndex(p => p === 'trend-drop');
          if (folderIdx > -1) {
            const publicId = parts.slice(folderIdx).join('/').replace(/\.[^.]+$/, '');
            await cloudinary.uploader.destroy(publicId);
          }
        }
      } catch (imgErr) {
        console.error('Image cleanup error:', imgErr);
      }
    }

    await listing.deleteOne();
    res.json({ message: 'Listing and images removed' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/:id/boost', auth, async (req, res) => {
  try {
    const { tier, durationDays } = req.body;

    // The tier is an enum in the schema: an unknown value used to be written
    // verbatim, save() threw ValidationError and the seller got a 500 while
    // calculateBoostFee had quietly charged the standard fee instead.
    const BOOST_TIERS = ['standard', 'premium', 'elite'];
    if (tier !== undefined && tier !== null && !BOOST_TIERS.includes(String(tier))) {
      return res.status(400).json({ message: `Boost tier must be one of: ${BOOST_TIERS.join(', ')}` });
    }

    // Enforce the documented boost window (config: min 7 / max 30 days).
    // Without this, sellers could self-boost for years, use negative
    // durations (instantly expired but marked active) or corrupt the
    // record with non-numeric values.
    const { boostConfig } = require('../config/boost');
    const duration = durationDays === undefined || durationDays === null
      ? boostConfig.defaultDurationDays
      : Number(durationDays);
    if (!Number.isFinite(duration) || duration < boostConfig.minDurationDays || duration > boostConfig.maxDurationDays) {
      return res.status(400).json({
        message: `Boost duration must be between ${boostConfig.minDurationDays} and ${boostConfig.maxDurationDays} days`,
      });
    }

    const listing = await Listing.findById(req.params.id);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    if (listing.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    // Feature 3: a shop-boosted listing (source 'shop') may still be upgraded
    // with an individual boost; an already-individually-boosted listing can't.
    // A boost buys marketplace placement. A draft, sold or out-of-stock listing
    // cannot be seen, so boosting it charged the seller for nothing.
    if (listing.status !== 'active' || !listing.available || listing.sold) {
      return res.status(400).json({ message: 'Only an active, in-stock listing can be boosted' });
    }
    if (listing.boost?.active && (listing.boost.source || 'listing') !== 'shop') {
      return res.status(400).json({ message: 'Listing is already boosted' });
    }

    const { calculateBoostFee } = require('../config/boost');
    const boostInfo = calculateBoostFee(listing.price, tier || 'standard', duration);

    listing.boost = {
      active: true,
      tier: tier || 'standard',
      startDate: new Date(),
      endDate: new Date(Date.now() + duration * 24 * 60 * 60 * 1000),
      durationDays: duration,
      fee: boostInfo.fee,
      priorityScore: boostInfo.priorityScore,
      source: listing.boost?.source || 'listing',
      individuallyBoosted: true, // Feature 3: truthful individual-boost flag
    };
    await listing.save();

    // Feature 3: keep the listing joined to an active shop boost (bumps
    // priority to the shop-max level and marks the source 'both').
    if (await hasActiveShopBoost(listing.seller)) {
      await applyShopBoostToSeller(listing.seller);
    }

    const boosted = await Listing.findById(listing._id);

    res.json({
      message: `Listing boosted with ${boostInfo.tier}!`,
      boost: boosted.boost,
      fee: boostInfo.fee,
      features: boostInfo.features,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/:id/deactivate-boost', auth, async (req, res) => {
  try {
    const listing = await Listing.findById(req.params.id);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    if (listing.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    listing.boost = { active: false, tier: '', durationDays: 14, fee: 0, priorityScore: 0, source: listing.boost?.source || 'listing', individuallyBoosted: false };
    await listing.save();

    // Feature 3: if the seller's shop boost is active, the listing stays
    // boosted (all items are shop-boosted) — only the individual part is removed.
    if (await hasActiveShopBoost(listing.seller)) {
      await applyShopBoostToSeller(listing.seller);
    }

    res.json({ message: 'Boost deactivated' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/:id/like', auth, async (req, res) => {
  try {
    const listing = await Listing.findById(req.params.id);
    if (!listing || ['draft', 'deleted'].includes(listing.status)) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // A seller liking their own listing would inflate their own "popular"
    // ranking and drop their item into their own wishlist.
    if (String(listing.seller) === String(req.user._id)) {
      return res.status(400).json({ message: 'You cannot like your own listing' });
    }

    const Wishlist = require('../models/Wishlist');
    const userId = req.user._id;
    const alreadyLiked = (listing.likes || []).some((l) => l.toString() === userId.toString());
    const liked = !alreadyLiked;

    // NOTE: every write below is an ATOMIC update (no document.save()). A
    // full save() runs Mongoose full-document validation, and seeded/legacy
    // listings & users can carry schema-invalid legacy fields (e.g. weight
    // < 0.1 from the original simplified seed schema) — saving those docs
    // throws ValidationError and 500s the like flow.

    if (liked) {
      // Atomic like: append the user (dedup) and recompute likesCount from
      // the array itself (also heals any legacy count drift).
      const grown = { $setUnion: [{ $ifNull: ['$likes', []] }, [userId]] };
      await Listing.updateOne({ _id: listing._id }, [
        { $set: { likes: grown, likesCount: { $size: grown } } },
      ]);

      // Wishlist: ensure the document exists, then push only when absent.
      // A filtered upsert cannot be used here: when the user already
      // wishlisted this item the filter misses, so upsert tries to insert a
      // second document for the same user and hits the unique index (500).
      try {
        await Wishlist.updateOne(
          { user: userId },
          { $setOnInsert: { user: userId, items: [] } },
          { upsert: true }
        );
      } catch (error) {
        // Concurrent first-like requests can both upsert; one wins and the
        // other gets E11000, which is safe to ignore.
        if (error.code !== 11000) throw error;
      }
      await Wishlist.updateOne(
        { user: userId, 'items.listing': { $ne: listing._id } },
        { $push: { items: { listing: listing._id, addedAt: new Date() } } }
      );

      if (listing.seller.toString() !== userId.toString()) {
        // Atomic notification prepend ($position: 0 == unshift).
        await User.findByIdAndUpdate(listing.seller, {
          $push: {
            notifications: {
              $each: [{
                type: 'like',
                from: userId,
                listing: listing._id,
                message: `${req.user.name} liked your listing "${listing.title}"`,
              }],
              $position: 0,
            },
          },
        });
      }

      // Feature 4 — likers automatically receive an accepted offer at the
      // least price when the seller enabled auto-offer to likers.
      if (listing.autoRespond && listing.autoRespond.enabled === true
        && listing.autoRespond.autoOfferToLikers === true
        && Number(listing.autoRespond.minPrice) > 0
        && listing.seller.toString() !== userId.toString()) {
        const Offer = require('../models/Offer');
        const existingLikerOffer = await Offer.findOne({
          listing: listing._id,
          buyer: userId,
          status: { $in: ['pending', 'countered', 'buyer_countered', 'accepted'] },
        });
        if (!existingLikerOffer) {
          const least = Number(listing.autoRespond.minPrice);
          const likerOffer = await Offer.create({
            listing: listing._id,
            buyer: userId,
            seller: listing.seller,
            amount: least,
            currency: listing.currency || 'USD',
            status: 'accepted',
            acceptedPrice: least,
            acceptedAt: new Date(),
            acceptedBy: 'seller',
            acceptedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
            buyerMessage: 'Auto-offer to liker',
            counterHistory: [{ amount: least, counteredBy: 'seller', message: 'Auto-offer to liker' }],
            lastCounterBy: 'seller',
            autoResponded: true,
          });
          // Atomic notification prepend for the liker.
          await User.findByIdAndUpdate(userId, {
            $push: {
              notifications: {
                $each: [{
                  type: 'offer',
                  from: listing.seller,
                  listing: listing._id,
                  message: `Good news! The seller sent you an offer of ${likerOffer.currency} ${least} on "${listing.title}". Proceed to purchase.`,
                }],
                $position: 0,
              },
            },
          });
        }
      }
    } else {
      // Atomic unlike: remove the user and recompute likesCount.
      const remaining = {
        $filter: {
          input: { $ifNull: ['$likes', []] },
          as: 'l',
          cond: { $ne: ['$$l', userId] },
        },
      };
      await Listing.updateOne({ _id: listing._id }, [
        { $set: { likes: remaining, likesCount: { $size: remaining } } },
      ]);
      await Wishlist.updateOne(
        { user: userId },
        { $pull: { items: { listing: listing._id } } }
      );
    }

    const fresh = await Listing.findById(listing._id).select('likes');
    res.json({ likes: fresh ? fresh.likes : listing.likes, liked });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/:id/comment', auth, async (req, res) => {
  try {
    const { text } = req.body;
    // Type before trim: a non-string body used to be stored, and a
    // whitespace-only text rendered as a blank comment bubble.
    if (typeof text !== 'string' || text.trim().length === 0) {
      return res.status(400).json({ message: 'Comment text is required' });
    }
    const trimmedText = text.trim();
    if (trimmedText.length > 1000) {
      return res.status(400).json({ message: 'Comment text must be at most 1000 characters' });
    }

    const listing = await Listing.findById(req.params.id);
    if (!listing || ['draft', 'deleted'].includes(listing.status)) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    if ((listing.comments || []).length >= MAX_COMMENTS_PER_LISTING) {
      return res.status(400).json({
        message: `This listing has reached the maximum of ${MAX_COMMENTS_PER_LISTING} comments`,
      });
    }

    // ATOMIC COMMENT WRITE. `listing.comments.unshift()` + save() rewrote the
    // WHOLE document: two comments posted together lost one (last writer wins),
    // and a seeded listing whose fields no longer satisfy the schema (weight
    // below the minimum) threw ValidationError — after the comment was written
    // in memory — so commenting on it 500'd forever. One $push appends exactly
    // this comment and validates nothing else.
    await Listing.updateOne(
      { _id: listing._id },
      { $push: { comments: { $each: [{ user: req.user._id, text: trimmedText }], $position: 0 } } },
    );

    if (listing.seller.toString() !== req.user._id.toString()) {
      // Atomic prepend for the same reasons: unshift + save() dropped any
      // notification that arrived between the read and the write, and a legacy
      // seller document failed full-document validation (losing the notice and
      // 500ing a comment that was already stored).
      try {
        await User.updateOne(
          { _id: listing.seller },
          {
            $push: {
              notifications: {
                $each: [{
                  type: 'comment',
                  from: req.user._id,
                  listing: listing._id,
                  message: `${req.user.name} commented on "${listing.title}"`,
                }],
                $position: 0,
              },
            },
          },
        );
      } catch (notifyError) {
        console.error('Listing comment notification error:', notifyError.message);
      }
    }

    const populated = await Listing.findById(listing._id)
      .select('comments')
      .populate('comments.user', 'name avatar');

    res.json(populated ? populated.comments : []);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.delete('/:id/comments/:commentId', auth, async (req, res) => {
  try {
    const listing = await Listing.findById(req.params.id);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // DocumentArray#id() casts its argument, so a malformed comment id threw a
    // CastError that surfaced as a 500 instead of a 400.
    if (!isValidObjectId(req.params.commentId)) {
      return res.status(400).json({ message: 'Invalid comment ID' });
    }

    const comment = (listing.comments || []).find(
      (entry) => String(entry._id) === String(req.params.commentId),
    );
    if (!comment) {
      return res.status(404).json({ message: 'Comment not found' });
    }

    if (comment.user.toString() !== req.user._id.toString()
      && listing.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    // Atomic removal: save() re-validated the whole (possibly legacy) document
    // and could resurrect a comment a concurrent request had just deleted.
    await Listing.updateOne(
      { _id: listing._id },
      { $pull: { comments: { _id: req.params.commentId } } },
    );

    const fresh = await Listing.findById(listing._id).select('comments');
    res.json(fresh ? fresh.comments : []);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/:id/share', auth, async (req, res) => {
  try {
    // A hidden listing must not be shareable: the route answered 200 and
    // counted a share for a draft nobody could open. Only the owner may
    // share their own unpublished listing.
    const target = await Listing.findById(req.params.id).select('_id status seller').lean();
    if (!target) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    const isOwner = String(target.seller) === String(req.user._id);
    if (['draft', 'deleted'].includes(target.status) && !isOwner) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // Idempotent per buyer: $addToSet makes a double click (or two devices)
    // one share, and the read/check/push/save it replaces could race.
    const listing = await Listing.findByIdAndUpdate(
      req.params.id,
      { $addToSet: { shares: req.user._id } },
      { new: true, projection: { shares: 1 } },
    );
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    res.json({ shares: listing.shares.length });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.patch('/:id/sold', auth, async (req, res) => {
  return res.status(400).json({ message: 'Manual marking as sold is disabled. Sales are recorded via transaction flow.' });
});

// POST /api/listings/:id/relist - Seller relists a previously sold item (Poshmark "Reposh" style)
// POST /api/listings/:id/relist - Seller relists a previously sold item (Poshmark "Reposh" style)
router.post('/:id/relist', auth, requireSellerReady, async (req, res) => {
  try {
    const source = await Listing.findById(req.params.id);
    if (!source) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // Only the seller can relist
    if (source.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized to relist this item' });
    }

    // Only sold listings can be relisted.
    // NOTE: The purchase flow (confirm-batch) marks listings `sold: true`
    // but leaves `status: 'active'` for public-hiding semantics.
    // Guarding on `sold` alone is the canonical check, so reposh works
    // for every purchase path (single + batch) across platforms.
    if (!source.sold) {
      return res.status(400).json({ message: 'Only sold items can be relisted' });
    }

    const { price, description, title, brand, size, condition, category, images, originalPrice, currency, quantity } = req.body;

    // GA-4: a relist creates a NEW live listing, so it must honor the same
    // catalog integrity rules as create/edit (min price, finite number,
    // originalPrice >= price). The old route passed raw body values straight
    // into Listing.create — price:'abc' 500'd, price:2 slipped under the
    // $5 platform minimum, originalPrice below price broke discount math.
    if (price !== undefined && price !== null && price !== '') {
      const numericPrice = Number(price);
      if (!Number.isFinite(numericPrice)) {
        return res.status(400).json({ message: 'Price must be a valid number' });
      }
      if (belowMinPrice(numericPrice, currency ? String(currency).toUpperCase() : (source?.currency || 'USD'))) {
        return res.status(400).json({ message: minPriceMessage });
      }
    }
    if (originalPrice !== undefined && originalPrice !== null && originalPrice !== '') {
      const numericOriginal = Number(originalPrice);
      if (!Number.isFinite(numericOriginal)) {
        return res.status(400).json({ message: 'Original price must be a valid number' });
      }
      const effectivePrice = (price !== undefined && price !== null && price !== '') ? Number(price) : source.price;
      if (numericOriginal < effectivePrice) {
        return res.status(400).json({ message: 'originalPrice must be greater than or equal to price' });
      }
    }

    // R1: relist must also honor currency + quantity integrity (mirrors the
    // create/edit validators). Missing currency lets an unsupported ISO code
    // pass; a fractional/negative quantity corrupts inventory math.
    if (currency !== undefined && currency !== null && currency !== '') {
      const { getAllCurrencyCodes } = require('../config/currencies');
      const normCurrency = String(currency).toUpperCase();
      if (!getAllCurrencyCodes().includes(normCurrency)) {
        return res.status(400).json({ message: 'Unsupported currency code' });
      }
    }

    if (quantity !== undefined && quantity !== null && quantity !== '') {
      const numericQuantity = Number(quantity);
      if (!Number.isInteger(numericQuantity) || numericQuantity <= 0) {
        return res.status(400).json({ message: 'Quantity must be a positive integer' });
      }
    }

    // A relist creates a NEW live listing, so the create-time shape rules apply: the
    // old route let an over-long title, an unknown category or a non-string image
    // reach Listing.create, which answered with a ValidationError/CastError 500.
    if (title !== undefined && title !== null) {
      if (typeof title !== 'string' || !title.trim()) {
        return res.status(400).json({ message: 'Title must be a non-empty string' });
      }
      if (title.trim().length > TITLE_MAX) {
        return res.status(400).json({ message: `Title must be at most ${TITLE_MAX} characters` });
      }
    }
    if (category !== undefined && category !== null && !LISTING_CATEGORIES.includes(String(category))) {
      return res.status(400).json({ message: 'Unsupported category' });
    }
    if (condition !== undefined && condition !== null && !LISTING_CONDITIONS.includes(String(condition))) {
      return res.status(400).json({ message: 'Unsupported condition' });
    }
    if (images !== undefined && images !== null) {
      if (!Array.isArray(images) || images.some((img) => typeof img !== 'string' || !img.trim())) {
        return res.status(400).json({ message: 'images must be an array of image URLs' });
      }
    }

    const relisted = await Listing.create({
      seller: source.seller,
      title: title || source.title,
      description: description || source.description,
      price: price !== undefined ? price : source.price,
      originalPrice: originalPrice !== undefined ? originalPrice : source.originalPrice,
      currency: currency || source.currency,
      images: images && images.length ? images : source.images,
      videoUrl: source.videoUrl,
      category: category || source.category,
      brand: brand || source.brand,
      size: size || source.size,
      condition: condition || source.condition,
      color: source.color,
      weight: source.weight,
      weightUnit: source.weightUnit,
      dimensions: source.dimensions,
      shipping: source.shipping,
      shipsFrom: source.shipsFrom,
      available: true,
      sold: false,
      status: 'active',
      quantity: quantity !== undefined && quantity !== null && quantity !== '' ? Number(quantity) : (source.quantity > 0 ? source.quantity : 1),
      quantitySold: 0,
      reserved: 0,
    });

    // A relist is a restock: everyone who wishlisted the sold item is told
    // the item is available again, pointing at the new listing.
    try {
      await notifyWishlisters(source._id, {
        type: 'restock',
        message: `Back in stock! "${relisted.title}" has been relisted and is available again.`,
        excludeUserId: req.user._id,
        linkListingId: relisted._id,
      });
    } catch (notifyErr) {
      console.error('Relist wishlist notification error:', notifyErr.message);
    }

    // Return wrapped in { listing: ... } for client compatibility and use 200 status
    res.status(200).json({ listing: relisted });
  } catch (error) {
    console.error('Relist error:', error);
    res.status(500).json({ message: 'Failed to relist item' });
  }
});

module.exports = router;
module.exports.uploadListingImages = uploadListingImages;