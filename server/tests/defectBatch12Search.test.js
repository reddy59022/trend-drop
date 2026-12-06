/**
 * Defect batch 12 — discovery: facet grouping, saved-search filters/sorting,
 * trend forecasts, price suggestions and the trends provider.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents (see each test's comment for the defect).
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('axios');
const axios = require('axios');

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const SavedSearch = require('../models/SavedSearch');
const Trend = require('../models/Trend');
const TrendForecast = require('../models/TrendForecast');
const { fetchTrends } = require('../services/xService');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b12s_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

let seller;
let sellerToken;
let admin;
let adminToken;

const listingIds = [];
const userIds = [];
const savedSearchIds = [];
const forecastIds = [];

const BRAND_MARK = `Zz12Sort${RUN}`;
const BRAND_CASE = `Zz12Case${RUN}`;
const COLOR_CASE = `Zz12Color${RUN}`;
const BRAND_SIMILAR = `Zz12Sim${RUN}`;
const CAT_FORECAST = `Zz12Fc${RUN}`;
const CAT_TRENDING = `Zz12Tr${RUN}`;
const CAT_LIST = `Zz12Lst${RUN}`;

const mkListing = (extra = {}) => ({
  seller: seller._id,
  title: `B12 discovery ${RUN} ${Math.random().toString(36).slice(2, 8)}`,
  description: 'Defect batch 12 fixture',
  price: 10,
  category: 'Men',
  condition: 'Good',
  quantity: 1,
  status: 'active',
  available: true,
  sold: false,
  shipsFrom: 'US',
  ...extra,
});

const seed = async (docs) => {
  const inserted = await Listing.insertMany(docs);
  inserted.forEach((doc) => listingIds.push(doc._id));
  return inserted;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await User.create({
    name: 'B12 Discovery Seller',
    email: `b12s_seller_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  userIds.push(seller._id);
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });

  admin = await User.create({
    name: 'B12 Discovery Admin',
    email: `b12s_admin_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    role: 'admin',
    country: 'US',
    currency: 'USD',
  });
  userIds.push(admin._id);
  adminToken = jwt.sign({ id: admin._id }, SECRET, { expiresIn: '30d' });
});

afterAll(async () => {
  await Promise.all([
    Listing.deleteMany({ _id: { $in: listingIds } }),
    SavedSearch.deleteMany({ _id: { $in: savedSearchIds } }),
    TrendForecast.deleteMany({ _id: { $in: forecastIds } }),
    Trend.deleteMany({ postId: { $regex: `^${RUN}` } }),
  ]);
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('Defect batch 12 — saved search price ordering', () => {
  test('B12S.1 a mixed-currency saved search sorts by real value, not the raw number', async () => {
    // Defect: results sorted on the stored `price` field, so a €50 listing
    // (≈$54.35) sorted below a $52 listing in "lowest price first". Sorting
    // must compare the USD value, like the catalog does.
    const [usd, eur] = await seed([
      mkListing({ brand: BRAND_MARK, price: 52, currency: 'USD' }),
      mkListing({ brand: BRAND_MARK, price: 50, currency: 'EUR' }),
    ]);

    const created = await request(app)
      .post('/api/saved-searches')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ name: 'mixed currency sort', query: '', filters: { brand: BRAND_MARK, sort: 'price_low' } });
    expect(created.status).toBe(201);
    savedSearchIds.push(created.body._id);

    const res = await request(app)
      .get(`/api/saved-searches/${created.body._id}/results?limit=20`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.listings.map((l) => String(l._id))).toEqual([
      String(usd._id),
      String(eur._id),
    ]);
    // The card's currency travels with the row so the client can format it.
    expect(res.body.listings[0].currency).toBe('USD');
    expect(res.body.listings[1].currency).toBe('EUR');
  });
});

describe('Defect batch 12 — saved search filter validation', () => {
  const create = (filters) => request(app)
    .post('/api/saved-searches')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ name: `invalid ${RUN}`, query: 'invalid', filters });

  test('B12S.2 an inverted price range is rejected instead of stored', async () => {
    // Defect: the saved-search route type-checked the bounds but never compared
    // them, so min > max persisted as a search that can never match anything.
    const res = await create({ minPrice: 100, maxPrice: 10 });
    expect(res.status).toBe(400);
  });

  test('B12S.3 a negative price bound is rejected', async () => {
    // Defect: a negative bound was stored even though prices are non-negative.
    const res = await create({ maxPrice: -1 });
    expect(res.status).toBe(400);
  });

  test('B12S.4 an unknown filter key is rejected instead of silently dropped', async () => {
    // Defect: the schema strips unknown filter paths, so `{ price: … }` was
    // accepted with 201 and then discarded — the client believed the filter
    // was saved. The /api/search/save alias already rejects unknown keys.
    const res = await create({ price: 25 });
    expect(res.status).toBe(400);
  });

  test('B12S.5 an unknown sort value is rejected instead of silently ignored', async () => {
    // Defect: any sort string was accepted; the results endpoint only honours
    // three of them, so a typo ('cheapest') returned newest-first results.
    const res = await create({ sort: 'cheapest' });
    expect(res.status).toBe(400);
  });

  test('B12S.6 the update route applies the same filter validation', async () => {
    // Defect: PUT shared the type checks only, so an existing saved search
    // could be edited into the same impossible range POST now refuses.
    const created = await request(app)
      .post('/api/saved-searches')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ name: 'update me', query: 'update me', filters: { sort: 'price_low' } });
    expect(created.status).toBe(201);
    savedSearchIds.push(created.body._id);

    const res = await request(app)
      .put(`/api/saved-searches/${created.body._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ filters: { minPrice: 100, maxPrice: 10 } });
    expect(res.status).toBe(400);
  });
});

describe('Defect batch 12 — facet grouping', () => {
  test('B12S.7 the brand facet merges spellings that differ only by case', async () => {
    // Defect: the aggregation grouped on the raw `brand`, so 'Nike' and 'nike'
    // became two half-count facets. The duplicate consumed one of the 50 slots
    // and each entry under-reported the brand's real inventory.
    await seed([
      mkListing({ brand: BRAND_CASE }),
      mkListing({ brand: BRAND_CASE }),
      mkListing({ brand: BRAND_CASE.toLowerCase() }),
      mkListing({ brand: BRAND_CASE.toLowerCase() }),
    ]);

    const res = await request(app).get('/api/search/brands');
    expect(res.status).toBe(200);
    const matches = res.body.filter((b) => String(b.brand).toLowerCase() === BRAND_CASE.toLowerCase());
    expect(matches).toHaveLength(1);
    expect(matches[0].count).toBeGreaterThanOrEqual(4);
  });

  test('B12S.8 the colour facet merges spellings that differ only by case', async () => {
    // Same defect on GET /api/search/colors (limit 30).
    await seed([
      mkListing({ color: COLOR_CASE }),
      mkListing({ color: COLOR_CASE.toLowerCase() }),
    ]);

    const res = await request(app).get('/api/search/colors');
    expect(res.status).toBe(200);
    const matches = res.body.filter((c) => String(c.color).toLowerCase() === COLOR_CASE.toLowerCase());
    expect(matches).toHaveLength(1);
    expect(matches[0].count).toBeGreaterThanOrEqual(2);
  });
});

describe('Defect batch 12 — trend forecasts', () => {
  test('B12S.10 a padded category still resolves its forecast', async () => {
    // Defect: the category path segment was used untrimmed, so the same value
    // padded by a client answered 404 "no forecast" for an existing row.
    const forecast = await TrendForecast.create({ category: CAT_FORECAST, predictedDemand: 12, confidence: 80 });
    forecastIds.push(forecast._id);

    const res = await request(app)
      .get(`/api/trend-forecast/${encodeURIComponent(`  ${CAT_FORECAST}  `)}`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.category).toBe(CAT_FORECAST);
  });

  test('B12S.11 generated forecasts never promote a sold-out listing', async () => {
    // Defect: /generate selected on `status: 'active'` alone, so a listing that
    // had sold out (or was hidden from the catalog for having no stock) could be
    // featured as a trending item with no way to buy it.
    const [live, soldOut] = await seed([
      mkListing({ category: 'Men', brand: `Zz12Gen${RUN}`, available: true, sold: false, quantity: 3 }),
      mkListing({ category: 'Men', brand: `Zz12Gen${RUN}`, available: false, sold: true, quantity: 0 }),
    ]);

    const res = await request(app)
      .post('/api/trend-forecast/generate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ category: 'Men', timeframe: 'weekly' });
    expect(res.status).toBe(200);
    if (res.body && res.body._id) forecastIds.push(res.body._id);

    const itemIds = (res.body.trendingItems || []).map((item) => String(item.listing));
    expect(itemIds).not.toContain(String(soldOut._id));
    expect(itemIds).toContain(String(live._id));
  });

  test('B12S.12 trending items drop listings that no longer exist or cannot be bought', async () => {
    // Defect: `trendingItems` were returned verbatim. A deleted listing
    // populated to `null` (rendered as an empty card) and a sold-out listing
    // were both served as "trending".
    const [dead, soldOut, live] = await seed([
      mkListing(),
      mkListing({ available: false, sold: true, quantity: 0 }),
      mkListing(),
    ]);
    await Listing.deleteOne({ _id: dead._id });

    const forecast = await TrendForecast.create({
      category: CAT_TRENDING,
      trendingItems: [
        { listing: dead._id, trendScore: 90 },
        { listing: soldOut._id, trendScore: 80 },
        { listing: live._id, trendScore: 70 },
      ],
    });
    forecastIds.push(forecast._id);

    const res = await request(app)
      .get(`/api/trend-forecast/${CAT_TRENDING}/trending`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.map((item) => String(item.listing._id))).toEqual([String(live._id)]);
  });
});

describe('Defect batch 12 — price suggestions', () => {
  test('B12S.15 a padded / differently-cased brand still finds comparables', async () => {
    // Defect: the sold-comparables query matched `brand` exactly, so the same
    // brand typed with different case or padding returned "no comparables".
    const [comp] = await seed([
      mkListing({ brand: BRAND_SIMILAR, category: 'Men', price: 120, currency: 'USD', sold: true, available: false, quantity: 0 }),
    ]);

    const res = await request(app)
      .post('/api/price-suggestions/similar')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ title: 'similar', category: 'Men', brand: `  ${BRAND_SIMILAR.toLowerCase()}  ` });
    expect(res.status).toBe(200);
    expect(res.body.similar.map((l) => String(l._id))).toEqual([String(comp._id)]);
  });

  test('B12S.16 the market trends endpoint honours its category filter', async () => {
    // Defect: `category` was read from the query and never used, so asking for
    // one category returned every category's trend.
    const res = await request(app)
      .get('/api/price-suggestions/trends')
      .query({ category: 'electronics' });
    expect(res.status).toBe(200);
    expect(res.body.trendingCategories.map((c) => c.category)).toEqual(['Electronics']);
  });
});

describe('Defect batch 12 — forecast listing hygiene', () => {
  test('B12S.18 the forecast list drops trending listings that can no longer be bought', async () => {
    // Defect: GET /trend-forecast returned `trendingItems` verbatim, so a
    // deleted listing (populated to null) or a sold-out one was advertised as a
    // trending pick on every forecast card.
    const [dead, live] = await seed([
      mkListing(),
      mkListing(),
    ]);
    await Listing.deleteOne({ _id: dead._id });

    const forecast = await TrendForecast.create({
      category: CAT_LIST,
      trendingItems: [
        { listing: dead._id, trendScore: 90 },
        { listing: live._id, trendScore: 70 },
      ],
    });
    forecastIds.push(forecast._id);

    const res = await request(app)
      .get('/api/trend-forecast')
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    const row = res.body.find((f) => f.category === CAT_LIST);
    expect(row).toBeTruthy();
    expect(row.trendingItems.map((item) => String(item.listing._id))).toEqual([String(live._id)]);
  });
});

describe('Defect batch 12 — condition pricing', () => {
  test('B12S.19 a real catalog condition value is actually priced', async () => {
    // Defect: the multiplier table only knew 'New'/'Like New', which are not
    // values the Listing schema accepts. 'New without tags' — the most common
    // real condition — fell through to the 1.0 default and was suggested at the
    // same price as a brand-new tagged item.
    const suggest = (condition) => request(app)
      .post('/api/price-suggestions/suggest')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ title: 'condition check', category: 'Men', condition });

    const tagged = await suggest('New with tags');
    const untagged = await suggest('New without tags');
    expect(tagged.status).toBe(200);
    expect(untagged.status).toBe(200);
    expect(untagged.body.breakdown.conditionMultiplier).toBeLessThan(1);
    expect(untagged.body.suggestedPrice).toBeLessThan(tagged.body.suggestedPrice);
  });
});

describe('Defect batch 12 — trends provider', () => {
  test('B12S.20 a future-dated provider post cannot pin the trend feed', async () => {
    // Defect: the timeframes filtered only a lower bound, so a post whose
    // timestamp was ahead of our clock (provider skew, bad data) stayed pinned
    // at the top of every feed — including "today" — indefinitely.
    const futureId = `${RUN}_future`;
    const freshId = `${RUN}_fresh`;
    await Trend.create([
      { postId: futureId, text: 'future trend', author: 'alice', timestamp: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), likes: 5 },
      { postId: freshId, text: 'fresh trend', author: 'bob', timestamp: new Date(Date.now() - 60 * 1000), likes: 5 },
    ]);

    const res = await request(app)
      .get('/api/trends')
      .query({ timeframe: 'day', limit: 50 });
    expect(res.status).toBe(200);
    const ids = res.body.map((t) => t.postId);
    expect(ids).not.toContain(futureId);
    expect(ids).toContain(freshId);
  });

  test('B12S.17 a provider post with blank text is not stored as a trend', async () => {
    // Defect: any string text passed the filter, so a whitespace-only post was
    // upserted and then rendered as an empty trend card.
    const blankId = `${RUN}_blank`;
    const goodId = `${RUN}_good`;
    axios.post.mockResolvedValueOnce({
      data: {
        posts: [
          { id: blankId, text: '   ', author: 'alice', timestamp: '2026-01-01T00:00:00Z', likes: 5 },
          { id: goodId, text: 'real trend', author: 'bob', timestamp: '2026-01-01T00:00:00Z', likes: 5 },
        ],
      },
    });

    const result = await fetchTrends();
    expect(result.map((t) => t.postId)).toEqual([goodId]);

    const stored = await Trend.find({ postId: { $in: [blankId, goodId] } }).lean();
    expect(stored.map((t) => t.postId)).toEqual([goodId]);
  });
});
