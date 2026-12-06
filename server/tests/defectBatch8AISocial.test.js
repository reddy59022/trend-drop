/**
 * Defect batch 8 — AR showrooms, virtual try-on, social commerce, X trends.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('axios');
const axios = require('axios');

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const ARShowroom = require('../models/ARShowroom');
const SocialCommerce = require('../models/SocialCommerce');
const Trend = require('../models/Trend');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b8a_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
let seq = 0;

let seller;
let other;
let third;
let sellerToken;
let otherToken;
let thirdToken;
let activeListing;
let deletedListing;
let draftListing;
let publicRoom;
let privateRoom;

const mkUser = async (name) => {
  seq += 1;
  return User.create({
    name,
    email: `${name.toLowerCase().replace(/\s+/g, '')}_${RUN}_${seq}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await mkUser('B8 Seller');
  other = await mkUser('B8 Other');
  third = await mkUser('B8 Third');
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });
  otherToken = jwt.sign({ id: other._id }, SECRET, { expiresIn: '30d' });
  thirdToken = jwt.sign({ id: third._id }, SECRET, { expiresIn: '30d' });

  const base = {
    description: 'Batch 8 listing',
    price: 50,
    category: 'Home',
    condition: 'Good',
    images: ['https://example.com/b8.jpg'],
    seller: seller._id,
    quantity: 2,
    currency: 'USD',
  };
  activeListing = await Listing.create({ ...base, title: `B8 active ${RUN}`, status: 'active' });
  deletedListing = await Listing.create({ ...base, title: `B8 deleted ${RUN}`, status: 'deleted' });
  draftListing = await Listing.create({ ...base, title: `B8 draft ${RUN}`, status: 'draft' });

  publicRoom = await ARShowroom.create({ seller: seller._id, name: `B8 Public ${RUN}`, roomType: 'closet' });
  privateRoom = await ARShowroom.create({
    seller: seller._id,
    name: `B8 Private ${RUN}`,
    roomType: 'bedroom',
    isPublic: false,
  });
});

afterAll(async () => {
  await Promise.all([
    ARShowroom.deleteMany({ seller: seller && seller._id }),
    SocialCommerce.deleteMany({ seller: { $in: [seller, other, third].filter(Boolean).map((u) => u._id) } }),
    Trend.deleteMany({ postId: new RegExp(`^${RUN}`) }),
  ]);
  await Listing.deleteMany({ _id: { $in: [activeListing, deletedListing, draftListing].filter(Boolean).map((l) => l._id) } });
  await User.deleteMany({ _id: { $in: [seller, other, third].filter(Boolean).map((u) => u._id) } });
});

describe('Defect batch 8 — AR showrooms', () => {
  test('B8A.1 a whitespace-only showroom name is rejected instead of published', async () => {
    // Defect: the model's `required` accepts "   ", so the public showroom list
    // rendered a card with no title.
    const res = await request(app)
      .post('/api/ar-showrooms')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ name: '   ', roomType: 'closet' });
    expect(res.status).toBe(400);
  });

  test('B8A.2 a non-numeric item position is a 400, not a 500', async () => {
    // Defect: position reached Mongoose as a string, the CastError was caught
    // by the route and reported as 500.
    const res = await request(app)
      .post(`/api/ar-showrooms/${publicRoom._id}/items`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: String(activeListing._id), position: 'left' });
    expect(res.status).toBe(400);
  });

  test('B8A.3 a deleted listing cannot be placed in a showroom', async () => {
    // Defect: only existence and ownership were checked, so a deleted listing
    // stayed visible in the 3D room with a dead detail page.
    const res = await request(app)
      .post(`/api/ar-showrooms/${publicRoom._id}/items`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: String(deletedListing._id) });
    expect(res.status).toBe(400);
  });

  test('B8A.4 a private showroom cannot be liked by a non-owner', async () => {
    // Defect: like matched on _id alone, so a hidden room's ranking signal
    // could be inflated by anyone who guessed the id.
    const res = await request(app)
      .post(`/api/ar-showrooms/${privateRoom._id}/like`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(res.status).toBe(404);
  });

  test('B8A.5 updating a showroom validates types and names', async () => {
    // Defect: the allow-list copied values straight onto the document, so a
    // string `tags` threw a CastError (500) and a blank name was accepted.
    const badTags = await request(app)
      .put(`/api/ar-showrooms/${publicRoom._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ tags: 'decor' });
    expect(badTags.status).toBe(400);

    const blankName = await request(app)
      .put(`/api/ar-showrooms/${publicRoom._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ name: '   ' });
    expect(blankName.status).toBe(400);
  });
});

describe('Defect batch 8 — virtual try-on', () => {
  test('B8A.6 a try-on result URL must be http(s) and the duration non-negative', async () => {
    // Defect: PUT copied imageUrl/durationSeconds unchecked, so a
    // javascript: URL (rendered in the history grid) and -5 seconds persisted.
    const created = await request(app)
      .post('/api/virtual-try-on/session')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: String(activeListing._id) });
    expect(created.status).toBe(200);

    const badUrl = await request(app)
      .put(`/api/virtual-try-on/${created.body._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ imageUrl: 'javascript:alert(1)' });
    expect(badUrl.status).toBe(400);

    const badDuration = await request(app)
      .put(`/api/virtual-try-on/${created.body._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ durationSeconds: -5 });
    expect(badDuration.status).toBe(400);
  });

  test('B8A.7 a try-on session cannot be opened on a deleted listing', async () => {
    // Defect: only existence was checked; the session (and its fit advice)
    // pointed at an item nobody can buy.
    const res = await request(app)
      .post('/api/virtual-try-on/session')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: String(deletedListing._id) });
    expect(res.status).toBe(400);
  });

  test('B8A.8 measurements outside a human range are rejected', async () => {
    // Defect: any finite number was accepted, so bust -5 (or 100000) produced
    // a confident-looking size recommendation.
    const res = await request(app)
      .post('/api/virtual-try-on/session')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: String(draftListing._id), measurements: { bust: -5 } });
    expect(res.status).toBe(400);
  });
});

describe('Defect batch 8 — social commerce and X trends', () => {
  test('B8A.9 the same social account cannot be connected by two sellers', async () => {
    // Defect: the upsert keyed on {seller, platform}, so two accounts could
    // both auto-post to the same Instagram account.
    const accountId = `ig_${RUN}`;
    const first = await request(app)
      .post('/api/social-commerce/connect')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ platform: 'instagram', accountId });
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/api/social-commerce/connect')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ platform: 'instagram', accountId });
    expect(second.status).toBe(409);

    const reconnect = await request(app)
      .post('/api/social-commerce/connect')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ platform: 'instagram', accountId });
    expect(reconnect.status).toBe(200);
    expect(reconnect.body.accountId).toBe(accountId);
  });

  test('B8A.10 the provider call is bounded by a timeout and empty responses resolve', async () => {
    // Defect: axios was called with no timeout, so a hung provider blocked the
    // trend refresh (and the request that triggered it) indefinitely.
    const { fetchTrends } = require('../services/xService');
    axios.post.mockResolvedValueOnce({ data: { posts: [] } });
    await expect(fetchTrends()).resolves.toEqual([]);
    const options = axios.post.mock.calls[0][2];
    expect(options.timeout).toBeGreaterThan(0);
  });

  test('B8A.11 malformed provider posts are skipped and virality is numeric', async () => {
    // Defect: one post without a postId made the whole bulkWrite fail, and
    // string counters were concatenated so a viral post was read as not viral.
    const { fetchTrends, isViral } = require('../services/xService');
    const good = {
      id: `${RUN}_1`,
      text: 'outfit of the day',
      author: 'stylist',
      hashtags: ['#ootd'],
      likes: '700',
      reposts: '400',
      replies: 0,
      views: 1000,
      timestamp: new Date().toISOString(),
    };
    axios.post.mockResolvedValueOnce({ data: { posts: [good, { text: 'no id' }] } });

    const trends = await fetchTrends();
    expect(trends).toHaveLength(1);
    expect(trends[0].postId).toBe(`${RUN}_1`);
    expect(trends[0].isViral).toBe(true);
    expect(await Trend.countDocuments({ postId: `${RUN}_1` })).toBe(1);
    expect(isViral({ likes: '700', reposts: '400', replies: 0 })).toBe(true);
  });
});
