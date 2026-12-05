/**
 * Defect batch 4 — auctions, discovery and the AI surfaces.
 *
 * Every test here failed on the code as it stood before the fix it documents.
 * The areas live in different routers, so each block names the rule it pins.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Auction = require('../models/Auction');
const AIStylist = require('../models/AIStylist');
const ARShowroom = require('../models/ARShowroom');
const TrendForecast = require('../models/TrendForecast');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const RUN = `b4_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const emailFor = (name) => `${name}_${RUN}@example.com`;

const address = {
  fullName: 'Batch Four',
  street1: '123 Main Street',
  city: 'Los Angeles',
  state: 'CA',
  postalCode: '90001',
  country: 'US',
  phone: '+13105550100',
};

const makeUser = async (name) => {
  const user = await User.create({
    name: `B4 ${name}`,
    email: emailFor(name.toLowerCase().replace(/[^a-z0-9]/g, '')),
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    shippingAddress: address,
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '1h' }) };
};

const makeListing = async (seller, overrides = {}) => Listing.create({
  title: `B4 item ${Math.random().toString(36).slice(2, 7)}`,
  description: 'batch four fixture',
  price: 100,
  currency: 'USD',
  category: 'Women',
  condition: 'New with tags',
  images: ['https://example.com/item.jpg'],
  seller,
  quantity: 1,
  status: 'active',
  ...overrides,
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

afterAll(async () => {
  const suffix = new RegExp(`_${RUN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@example\\.com$`);
  await User.deleteMany({ email: suffix });
  await Listing.deleteMany({ title: /^B4 item / });
  await Auction.deleteMany({});
  await AIStylist.deleteMany({});
  await ARShowroom.deleteMany({ name: /^B4 showroom/ });
  await TrendForecast.deleteMany({ category: new RegExp(`^${RUN}`) });
  await mongoose.connection.close();
});

// ---------------------------------------------------------------------------
// AI stylist preferences are stored in an enum-typed schema. The update ran
// with no validators, so any string category was persisted and the saved
// preferences disagreed with the schema the rest of the app reads.
// ---------------------------------------------------------------------------
describe('A1 — stored preferences obey the schema', () => {
  test('a category that is not in the catalog is refused', async () => {
    const { token } = await makeUser('prefcat');

    const res = await request(app)
      .put('/api/ai-stylist/preferences')
      .set('Authorization', `Bearer ${token}`)
      .send({ preferences: { categories: ['Weapons'] } });

    expect(res.status).toBe(400);
  });

  test('a preferences payload that is not an object is a 400, not a 500', async () => {
    const { token } = await makeUser('preftype');

    const res = await request(app)
      .put('/api/ai-stylist/preferences')
      .set('Authorization', `Bearer ${token}`)
      .send({ preferences: 'everything' });

    expect(res.status).toBe(400);
  });

  test('an outfit suggestion with a non-string colour is a 400, not a 500', async () => {
    const { token } = await makeUser('outfitcolor');

    const res = await request(app)
      .post('/api/ai-stylist/outfit-suggestion')
      .set('Authorization', `Bearer ${token}`)
      .send({ category: 'Women', color: { $ne: null } });

    expect(res.status).toBe(400);
  });

  test('a stylist cannot accumulate outfits without limit', async () => {
    const { user, token } = await makeUser('outfitcap');
    await AIStylist.create({
      user: user._id,
      outfits: Array.from({ length: 50 }, (_, i) => ({ name: `outfit ${i}`, items: [] })),
    });

    const res = await request(app)
      .post('/api/ai-stylist/outfits')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'one too many', items: [] });

    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// AR showrooms rank by viewCount and likeCount. The update route copied every
// body key, so an owner could set both counters (and therefore their ranking)
// directly, and likes were incremented once per request with no per-account
// dedupe.
// ---------------------------------------------------------------------------
describe('A2 — showroom counters cannot be written or inflated by the owner', () => {
  test('PUT cannot overwrite the ranking counters', async () => {
    const { user, token } = await makeUser('showroomput');
    const showroom = await ARShowroom.create({ seller: user._id, name: 'B4 showroom put' });

    const res = await request(app)
      .put(`/api/ar-showrooms/${showroom._id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ viewCount: 999999, likeCount: 424242, description: 'updated' });

    expect(res.status).toBe(200);
    const stored = await ARShowroom.findById(showroom._id);
    expect(stored.viewCount).not.toBe(999999);
    expect(stored.likeCount).not.toBe(424242);
    expect(stored.description).toBe('updated');
  });

  test('one account likes a showroom once', async () => {
    const { user, token } = await makeUser('showroomlike');
    const showroom = await ARShowroom.create({ seller: user._id, name: 'B4 showroom like' });
    const { token: fanToken } = await makeUser('showroomfan');

    const first = await request(app)
      .post(`/api/ar-showrooms/${showroom._id}/like`)
      .set('Authorization', `Bearer ${fanToken}`);
    expect(first.status).toBe(200);

    const second = await request(app)
      .post(`/api/ar-showrooms/${showroom._id}/like`)
      .set('Authorization', `Bearer ${fanToken}`);
    expect(second.status).toBe(200);

    const stored = await ARShowroom.findById(showroom._id);
    expect(stored.likeCount).toBe(1);
  });

  test('the same listing is not added to a showroom twice', async () => {
    const { user, token } = await makeUser('showroomitems');
    const listing = await makeListing(user._id);
    const showroom = await ARShowroom.create({ seller: user._id, name: 'B4 showroom items' });

    const body = { listingId: String(listing._id) };
    const first = await request(app)
      .post(`/api/ar-showrooms/${showroom._id}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);
    expect(first.status).toBe(200);

    const second = await request(app)
      .post(`/api/ar-showrooms/${showroom._id}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);
    expect(second.status).toBe(200);

    const stored = await ARShowroom.findById(showroom._id);
    expect(stored.items).toHaveLength(1);
  });

  test('a showroom cannot hold an unbounded number of items', async () => {
    const { user, token } = await makeUser('showroomcap');
    const listing = await makeListing(user._id);
    const showroom = await ARShowroom.create({
      seller: user._id,
      name: 'B4 showroom cap',
      items: Array.from({ length: 50 }, () => ({ listing: new mongoose.Types.ObjectId() })),
    });

    const res = await request(app)
      .post(`/api/ar-showrooms/${showroom._id}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send({ listingId: String(listing._id) });

    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Trend forecasts are global catalog data: the list is public and every
// account can read it, but any signed-in bystander could rewrite a category
// forecast, and the list itself had no bound.
// ---------------------------------------------------------------------------
describe('A3 — trend forecasts are bounded global data', () => {
  test('the forecast list is bounded', async () => {
    const { user } = await makeUser('forecastlist');
    await TrendForecast.insertMany(Array.from({ length: 60 }, (_, i) => ({
      category: `${RUN}_cat_${i}`,
      predictedDemand: 50,
      confidence: 80,
      isActive: true,
      trendingItems: [],
    })));

    const res = await request(app)
      .get('/api/trend-forecast')
      .set('Authorization', `Bearer ${jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '1h' })}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeLessThanOrEqual(50);
  });

  test('generating a forecast without a category is a 400, not a 500', async () => {
    const { token } = await makeUser('forecastnocat');

    const res = await request(app)
      .post('/api/trend-forecast/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Size-guide recommendations parse measurements with parseFloat, so "abc"
// became NaN and the endpoint still answered "M, 85% confident".
// ---------------------------------------------------------------------------
describe('A4 — size recommendations validate their measurements', () => {
  test('a non-numeric measurement is refused', async () => {
    const { token } = await makeUser('sizetext');

    const res = await request(app)
      .post('/api/size-guides/recommendations')
      .set('Authorization', `Bearer ${token}`)
      .send({ bust: 'abc', waist: '30' });

    expect(res.status).toBe(400);
  });

  test('a negative measurement is refused', async () => {
    const { token } = await makeUser('sizeneg');

    const res = await request(app)
      .post('/api/size-guides/recommendations')
      .set('Authorization', `Bearer ${token}`)
      .send({ waist: -40 });

    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Refreshing trends spends the X API quota. Authentication alone does not stop
// one account (or a script with a token) draining it in a loop.
// ---------------------------------------------------------------------------
describe('A5 — the paid trend refresh is rate limited', () => {
  test('a second immediate refresh is refused', async () => {
    const { token } = await makeUser('trendrefresh');

    const first = await request(app)
      .post('/api/trends/refresh')
      .set('Authorization', `Bearer ${token}`);
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/api/trends/refresh')
      .set('Authorization', `Bearer ${token}`);
    expect(second.status).toBe(429);
  });
});

// ---------------------------------------------------------------------------
// An auction scheduled for a future start stays `scheduled`; nothing flips it
// to `active` when the start time arrives, and the bid routes only accept
// `active`, so a scheduled auction could never receive a bid.
// ---------------------------------------------------------------------------
describe('A6 — a scheduled auction opens when its start time arrives', () => {
  test('a started auction accepts an authorization request', async () => {
    const { user: seller } = await makeUser('auseller');
    const { user: bidder, token } = await makeUser('aubidder');
    const listing = await makeListing(seller._id);
    const auction = await Auction.create({
      listing: listing._id,
      seller: seller._id,
      startTime: new Date(Date.now() - 60 * 1000),
      endTime: new Date(Date.now() + 60 * 60 * 1000),
      reservePrice: 100,
      currentBid: 100,
      currency: 'USD',
      minBidIncrement: 5,
      status: 'scheduled',
    });

    const res = await request(app)
      .post(`/api/auctions/${auction._id}/bid-intent`)
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 105, currency: 'USD', shippingAddress: address });

    expect(res.status).not.toBe(400);
    expect(res.body.message || '').not.toMatch(/not active/i);
    const stored = await Auction.findById(auction._id);
    expect(stored.status).toBe('active');
  });
});
