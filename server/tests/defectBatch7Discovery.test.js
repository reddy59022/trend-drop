/**
 * Defect batch 7 — discovery: search facets, trends, forecasts, price history,
 * recently viewed, marketplace status and the USD price sort.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents (see each test's comment for the defect).
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Trend = require('../models/Trend');
const TrendForecast = require('../models/TrendForecast');
const PriceHistory = require('../models/PriceHistory');
const RecentlyViewed = require('../models/RecentlyViewed');
const { sortByUsdPrice } = require('../utils/usdPriceSort');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b7d_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

let seller;
let viewer;
let sellerToken;
let viewerToken;
let listing;
const createdListings = [];
const createdForecasts = [];

const mkUser = async (name) => User.create({
  name,
  email: `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}_${RUN}@test.com`,
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await mkUser('B7 Discovery Seller');
  viewer = await mkUser('B7 Discovery Viewer');
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });
  viewerToken = jwt.sign({ id: viewer._id }, SECRET, { expiresIn: '30d' });

  listing = await Listing.create({
    title: `B7 discovery item ${RUN}`,
    description: 'For defect batch 7',
    price: 100,
    category: 'Men',
    color: `B7Color${RUN}`,
    size: `B7Size${RUN}`,
    condition: 'Good',
    image: 'https://example.com/b7.jpg',
    seller: seller._id,
    quantity: 1,
    status: 'active',
    available: true,
  });
  createdListings.push(listing._id);
});

afterAll(async () => {
  await Promise.all([
    PriceHistory.deleteMany({ listing: { $in: createdListings } }),
    Listing.deleteMany({ _id: { $in: createdListings } }),
    RecentlyViewed.deleteMany({ userId: { $in: [viewer._id, seller._id] } }),
    Trend.deleteMany({ postId: { $regex: `^${RUN}` } }),
    TrendForecast.deleteMany({ _id: { $in: createdForecasts } }),
  ]);
  await User.deleteMany({ _id: { $in: [seller._id, viewer._id] } });
});

describe('Defect batch 7 — discovery', () => {
  test('B7D.1 price history is refused for a draft listing', async () => {
    // Defect: the route only checked ownership, so a seller could write
    // buyer-facing "price drop" history on a draft that GET then 404s.
    const draft = await Listing.create({
      title: `B7 draft ${RUN}`,
      description: 'draft',
      price: 90,
      category: 'Men',
      condition: 'Good',
      images: ['https://example.com/b7draft.jpg'],
      seller: seller._id,
      quantity: 1,
      status: 'draft',
      available: false,
    });
    createdListings.push(draft._id);

    const res = await request(app)
      .post('/api/pricehistory')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: draft._id, price: 80 });
    expect(res.status).toBe(400);
  });

  test('B7D.2 one account refreshing trends does not lock every other account out', async () => {
    // Defect: the provider cooldown was a single process-wide timestamp, so
    // the first caller blocked every other user for the full minute.
    const first = await request(app)
      .post('/api/trends/refresh')
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/api/trends/refresh')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(second.status).toBe(200);
  });

  test('B7D.3 saving a search rejects filter keys the route does not define', async () => {
    // Defect: only the known keys were type-checked, then `filters` was
    // stored verbatim, so a client could persist arbitrary operators
    // ({"price": {"$gt": 0}}) inside a saved search.
    const res = await request(app)
      .post('/api/search/save')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ query: 'b7 injected', filters: { category: 'Men', price: { $gt: 0 } }, name: 'inject' });
    expect(res.status).toBe(400);
  });

  test('B7D.4 an unknown trends timeframe is rejected instead of meaning all-time', async () => {
    // Defect: any string other than day/week/month fell into `default:
    // new Date(0)`, so a typo silently returned the entire trend history.
    const res = await request(app).get('/api/trends?timeframe=decade');
    expect(res.status).toBe(400);
  });

  test('B7D.5 a trends failure does not echo the internal error message', async () => {
    // Defect: the catch blocks answered 500 with error.message, leaking
    // driver/stack detail to anonymous callers.
    const spy = jest.spyOn(Trend, 'find').mockImplementation(() => {
      throw new Error('SECRET_INTERNAL_LEAK');
    });
    try {
      const res = await request(app).get('/api/trends');
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain('SECRET_INTERNAL_LEAK');
    } finally {
      spy.mockRestore();
    }
  });

  test('B7D.6 an over-long alert category is rejected instead of stored', async () => {
    // Defect: POST /trend-forecast/alerts bounded the number of categories
    // but not each string, so a client could store megabyte category names.
    const res = await request(app)
      .post('/api/trend-forecast/alerts')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ categories: ['x'.repeat(300)] });
    expect(res.status).toBe(400);
  });

  test('B7D.7 personalized forecasts are bounded like every other list', async () => {
    // Defect: /personalized had no .limit(), unlike GET /, so it returned
    // every active forecast row (and loaded every seller listing to build
    // the category set).
    const personalListing = await Listing.create({
      title: `B7 personal item ${RUN}`,
      description: 'For defect batch 7',
      price: 50,
      category: 'Men',
      condition: 'Good',
      image: 'https://example.com/b7p.jpg',
      seller: viewer._id,
      quantity: 1,
      status: 'active',
      available: true,
    });
    createdListings.push(personalListing._id);
    const docs = Array.from({ length: 60 }, (_, i) => ({
      category: 'Men',
      predictedDemand: 20 + i,
      confidence: 70,
      timeframe: 'weekly',
      isActive: true,
    }));
    const inserted = await TrendForecast.insertMany(docs);
    inserted.forEach((doc) => createdForecasts.push(doc._id));

    const res = await request(app)
      .get('/api/trend-forecast/personalized')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeLessThanOrEqual(50);
  });

  test('B7D.8 a boolean price is rejected instead of recording a fake $1 drop', async () => {
    // Defect: Number(true) === 1 passed the >= 1 check, storing a price
    // history row nobody asked for.
    const res = await request(app)
      .post('/api/pricehistory')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: listing._id, price: true });
    expect(res.status).toBe(400);
    const rows = await PriceHistory.countDocuments({ listing: listing._id });
    expect(rows).toBe(0);
  });

  test('B7D.9 a malformed listing id on the price history read is a 400, not a 500', async () => {
    // Defect: the route called Listing.findById with the raw param and its
    // own catch turned the CastError into a 500.
    const res = await request(app).get('/api/pricehistory/not-a-valid-id');
    expect(res.status).toBe(400);
  });

  test('B7D.10 price history per listing is capped instead of growing without bound', async () => {
    for (let i = 0; i < 105; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app)
        .post('/api/pricehistory')
        .set('Authorization', `Bearer ${sellerToken}`)
        .send({ listingId: listing._id, price: 100 + i });
      expect(res.status).toBe(201);
    }
    const rows = await PriceHistory.countDocuments({ listing: listing._id });
    expect(rows).toBeLessThanOrEqual(100);
  });

  test('B7D.11 a malformed listing id when removing a viewed item is a 400, not a 500', async () => {
    // Defect: DELETE /recently-viewed/:listingId handed the raw string to
    // deleteOne, whose CastError was caught as a 500.
    const res = await request(app)
      .delete('/api/recently-viewed/not-a-valid-id')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(res.status).toBe(400);
  });

  test('B7D.12 view history is capped per user instead of growing without bound', async () => {
    await RecentlyViewed.deleteMany({ userId: viewer._id });
    const filler = Array.from({ length: 200 }, (_, i) => ({
      userId: viewer._id,
      listingId: new mongoose.Types.ObjectId(),
      viewedAt: new Date(Date.now() - (i + 1) * 1000),
    }));
    await RecentlyViewed.insertMany(filler);

    const res = await request(app)
      .post(`/api/recently-viewed/${listing._id}`)
      .set('Authorization', `Bearer ${viewerToken}`);
    expect([200, 201]).toContain(res.status);

    const rows = await RecentlyViewed.countDocuments({ userId: viewer._id });
    expect(rows).toBeLessThanOrEqual(200);
    const newest = await RecentlyViewed.findOne({ userId: viewer._id, listingId: listing._id });
    expect(newest).not.toBeNull();
  });

  test('B7D.13 the USD price sort normalizes an invalid direction instead of erroring', async () => {
    // Defect: direction flowed into a $sort stage unchecked, so 0/"asc"
    // produced an aggregation error (500) instead of the default order.
    const docs = await sortByUsdPrice(Listing, {
      filter: { seller: seller._id },
      direction: 0,
      limit: 10,
    });
    expect(Array.isArray(docs)).toBe(true);
    expect(docs.length).toBeGreaterThan(0);
  });

  test('B7D.14 a repeated/array country hint cannot turn into a bogus country code', async () => {
    // Defect: String(req.query.country) concatenated repeated params, so
    // ?country=US&country=FR answered with country "US,FR".
    const res = await request(app).get('/api/marketplace/status?country=US&country=FR');
    expect(res.status).toBe(200);
    expect(res.body.country).toBe('US');
  });
});
