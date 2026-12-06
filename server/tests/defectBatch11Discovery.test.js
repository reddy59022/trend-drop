/**
 * Defect batch 11 — discovery: search facets, the trends provider and saved
 * searches.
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
const Trend = require('../models/Trend');
const AdvancedSearch = require('../models/AdvancedSearch');
const SavedSearch = require('../models/SavedSearch');
const { fetchTrends } = require('../services/xService');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b11d_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

const brandSeed = Array.from({ length: 50 }, (_, i) => `Zz11Brand${String(i).padStart(2, '0')}${RUN}`);
const colorSeed = Array.from({ length: 30 }, (_, i) => `Zz11Color${String(i).padStart(2, '0')}${RUN}`);
const sizeSeed = Array.from({ length: 50 }, (_, i) => `Zz11Size${String(i).padStart(2, '0')}${RUN}`);

let seller;
let sellerToken;
const listingIds = [];
const userIds = [];
const savedSearchIds = [];

const mkListing = (extra = {}) => ({
  seller: seller._id,
  title: `B11 discovery ${RUN} ${Math.random().toString(36).slice(2, 8)}`,
  description: 'Defect batch 11 fixture',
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

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await User.create({
    name: 'B11 Discovery Seller',
    email: `b11d_seller_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  userIds.push(seller._id);
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });

  // 1 listing per facet value, plus TWO listings that carry none of the three
  // attributes. The attribute-less group outranks every single-listing facet
  // value, so it is the first group the aggregation sorts into the top N.
  const docs = [
    ...brandSeed.map((brand) => mkListing({ brand })),
    ...colorSeed.map((color) => mkListing({ color })),
    ...sizeSeed.map((size) => mkListing({ size })),
    mkListing(),
    mkListing(),
  ];
  const inserted = await Listing.insertMany(docs);
  inserted.forEach((doc) => listingIds.push(doc._id));
});

afterAll(async () => {
  await Promise.all([
    Listing.deleteMany({ _id: { $in: listingIds } }),
    AdvancedSearch.deleteMany({ userId: { $in: userIds } }),
    SavedSearch.deleteMany({ _id: { $in: savedSearchIds } }),
    Trend.deleteMany({ postId: { $regex: `^${RUN}` } }),
  ]);
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('Defect batch 11 — search facets', () => {
  test('B11D.1 the brand facet limit is not consumed by listings without a brand', async () => {
    // Defect: the aggregation grouped on `$brand` BEFORE the `$limit 50`, so a
    // single null-brand group (however large) took one of the 50 slots and was
    // then dropped by the response filter — 50 real brands came back as 49.
    const res = await request(app).get('/api/search/brands');
    expect(res.status).toBe(200);
    const brands = res.body.map((b) => b.brand);
    expect(brands).toHaveLength(50);
    expect(brands).toEqual(expect.arrayContaining(brandSeed));
  });

  test('B11D.2 the colour facet limit is not consumed by listings without a colour', async () => {
    // Same defect on GET /api/search/colors (limit 30): the null group ate a
    // slot and 30 colours came back as 29.
    const res = await request(app).get('/api/search/colors');
    expect(res.status).toBe(200);
    const colors = res.body.map((c) => c.color);
    expect(colors).toHaveLength(30);
    expect(colors).toEqual(expect.arrayContaining(colorSeed));
  });

  test('B11D.3 the size facet limit is not consumed by listings without a size', async () => {
    // Same defect on GET /api/search/sizes (limit 50).
    const res = await request(app).get('/api/search/sizes');
    expect(res.status).toBe(200);
    const sizes = res.body.map((s) => s.size);
    expect(sizes).toHaveLength(50);
    expect(sizes).toEqual(expect.arrayContaining(sizeSeed));
  });
});

describe('Defect batch 11 — trends', () => {
  test('B11D.4 a whitespace-padded category still returns its facet values', async () => {
    // Defect: the category was length-checked trimmed but matched untrimmed, so
    // ' Men ' selected nothing and the colour facet came back empty.
    const res = await request(app)
      .get('/api/search/colors')
      .query({ category: ' Men ' });
    expect(res.status).toBe(200);
    expect(res.body.map((c) => c.color)).toEqual(expect.arrayContaining(colorSeed));
  });

  test('B11D.5 a failed provider refresh asks the client to retry soon, not in a minute', async () => {
    // Defect: the cooldown timestamp was written before the provider call, so
    // an upstream failure still told the caller to wait the full 60s even
    // though nothing had been refreshed. Nothing was cached, so a retry was
    // the only way to get data.
    axios.post.mockRejectedValueOnce(new Error('provider down'));
    const first = await request(app)
      .post('/api/trends/refresh')
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(first.status).toBe(200);
    expect(first.body.stale).toBe(true);

    const second = await request(app)
      .post('/api/trends/refresh')
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(second.status).toBe(429);
    expect(Number(second.headers['retry-after'])).toBeLessThanOrEqual(5);
    expect(second.body.retryAfterMs).toBeLessThanOrEqual(5000);
  });

  test('B11D.6 a provider post with an unparseable timestamp cannot lose the valid posts', async () => {
    // Defect: `new Date(post.timestamp)` on junk produced an Invalid Date,
    // which failed the required-Date cast and aborted the WHOLE bulkWrite.
    // One malformed provider row discarded every other fetched trend.
    const goodId = `${RUN}_good`;
    const badId = `${RUN}_bad`;
    axios.post.mockResolvedValueOnce({
      data: {
        posts: [
          { id: goodId, text: 'good trend', author: 'alice', timestamp: '2026-01-01T00:00:00Z', likes: 5 },
          { id: badId, text: 'bad trend', author: 'bob', timestamp: 'not-a-date', likes: 5 },
        ],
      },
    });

    const result = await fetchTrends();
    expect(result.map((t) => t.postId)).toEqual([goodId]);

    const stored = await Trend.find({ postId: { $in: [goodId, badId] } }).lean();
    expect(stored.map((t) => t.postId)).toEqual([goodId]);
  });
});

describe('Defect batch 11 — saving a search', () => {
  test('B11D.7 an over-long filter value is rejected instead of stored', async () => {
    // Defect: the route capped the query and name but copied filter strings
    // into the document unbounded, so a single save could persist megabytes.
    const res = await request(app)
      .post('/api/search/save')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ query: 'oversized filter', filters: { category: 'x'.repeat(5000) } });
    expect(res.status).toBe(400);
  });

  test('B11D.8 an inverted price range is rejected', async () => {
    // Defect: minPrice/maxPrice were only checked for being finite numbers, so
    // min > max was persisted as a search that can never match anything.
    const res = await request(app)
      .post('/api/search/save')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ query: 'inverted range', filters: { minPrice: 100, maxPrice: 10 } });
    expect(res.status).toBe(400);
  });

  test('B11D.9 a negative price bound is rejected', async () => {
    // Defect: a negative bound was accepted even though prices are non-negative,
    // producing a stored search whose bounds can never be satisfied.
    const res = await request(app)
      .post('/api/search/save')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ query: 'negative bound', filters: { minPrice: -5 } });
    expect(res.status).toBe(400);
  });
});

describe('Defect batch 11 — saved searches', () => {
  const createSaved = async (payload) => {
    const res = await request(app)
      .post('/api/saved-searches')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send(payload);
    if (res.body && res.body._id) savedSearchIds.push(res.body._id);
    return res;
  };

  test('B11D.10 an over-long stored query is rejected', async () => {
    // Defect: `query` had no maxlength, unlike the /api/search/save alias, so
    // a 5,000-character query was persisted and replayed on every results call.
    const res = await createSaved({ name: 'Long query', query: 'q'.repeat(5000) });
    expect(res.status).toBe(400);
  });

  test('B11D.11 an over-long filter value is rejected', async () => {
    // Defect: filter strings were only type-checked; a 5,000-character brand
    // was stored and then used to build a regex on every re-execution.
    const res = await createSaved({ name: 'Long brand', query: '', filters: { brand: 'b'.repeat(5000) } });
    expect(res.status).toBe(400);
  });

  test('B11D.12 a failed lastChecked stamp does not fail the results request', async () => {
    // Defect: GET re-execution called `savedSearch.save()` for bookkeeping; a
    // VersionError under concurrent reads (or any write failure) made the read
    // itself answer 500.
    const created = await createSaved({ name: 'Stamp failure', query: 'stamp' });
    expect(created.status).toBe(201);

    const spy = jest.spyOn(SavedSearch.prototype, 'save')
      .mockRejectedValueOnce(new Error('VersionError: No matching document found'));
    try {
      const res = await request(app)
        .get(`/api/saved-searches/${created.body._id}/results`)
        .set('Authorization', `Bearer ${sellerToken}`);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.listings)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
