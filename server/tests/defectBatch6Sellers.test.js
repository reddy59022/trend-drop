/**
 * Defect batch 6 — seller tools: size guides, inventory, parties, bulk
 * listings, seller badges and price suggestions.
 *
 * Every test here failed against the code as it stood before the fix it
 * documents. Fixtures go through the models so the tests exercise routing and
 * validation only.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Inventory = require('../models/Inventory');
const Party = require('../models/Party');
const SellerBadge = require('../models/SellerBadge');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const RUN = `b6_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const emailFor = (name) => `${name}_${RUN}@example.com`;

const address = {
  fullName: 'Batch Six',
  street1: '123 Main Street',
  city: 'Los Angeles',
  state: 'CA',
  postalCode: '90001',
  country: 'US',
  phone: '+13105550100',
};

const ONBOARDING = {
  steps: {
    profileSetup: { completed: true },
    shippingSetup: { completed: true },
    paymentSetup: { completed: true },
    tipsReview: { completed: true },
  },
};

const makeUser = async (name, extra = {}) => {
  const user = await User.create({
    name: `B6 ${name}`,
    email: emailFor(name.toLowerCase().replace(/[^a-z0-9]/g, '')),
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    shippingAddress: address,
    onboarding: ONBOARDING,
    ...extra,
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '1h' }) };
};

const makeListing = async (seller, overrides = {}) => Listing.create({
  title: `B6 item ${Math.random().toString(36).slice(2, 8)}`,
  description: 'batch six fixture',
  price: 100,
  currency: 'USD',
  category: 'Women',
  condition: 'New with tags',
  images: ['https://example.com/item.jpg'],
  seller,
  quantity: 1,
  status: 'active',
  sold: false,
  available: true,
  ...overrides,
});

const auth = (token) => ({ Authorization: `Bearer ${token}` });

const makeParty = async (token, overrides = {}) => {
  const res = await request(app)
    .post('/api/parties')
    .set(auth(token))
    .send({
      title: `B6 party ${Math.random().toString(36).slice(2, 8)}`,
      description: 'batch six party',
      category: 'Beauty',
      startTime: new Date(Date.now() + 60 * 60 * 1000),
      endTime: new Date(Date.now() + 4 * 60 * 60 * 1000),
      discountPercent: 10,
      ...overrides,
    });
  expect(res.status).toBe(201);
  return res.body.party;
};

const listBeautyParties = async () => request(app).get('/api/parties?category=Beauty&limit=50&page=1');

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

afterAll(async () => {
  const users = await User.find({ email: new RegExp(`_${RUN}@example\\.com$`) }).select('_id');
  const ids = users.map((u) => u._id);
  await Party.deleteMany({ hostId: { $in: ids } });
  await Inventory.deleteMany({ seller: { $in: ids } });
  await Listing.deleteMany({ seller: { $in: ids } });
  await SellerBadge.deleteMany({ userId: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
  await mongoose.disconnect();
});

describe('size guides', () => {
  test('a title-case size key can be looked up instead of 404ing', async () => {
    const res = await request(app).get('/api/size-guides/suggestions/Accessories/one%20size');
    expect(res.status).toBe(200);
    expect(res.body.category).toBe('Accessories');
    expect(res.body.measurements).toBeDefined();
    expect(res.body.measurements.note).toBeDefined();
  });
});

describe('party detail and joins', () => {
  test('the party list does not publish private parties', async () => {
    const { token } = await makeUser('partyhost');
    const hidden = await makeParty(token, {
      title: `B6 secret ${RUN}`,
      isPublic: false,
    });

    const res = await listBeautyParties();
    expect(res.status).toBe(200);
    const ids = res.body.parties.map((p) => String(p._id));
    expect(ids).not.toContain(String(hidden._id));
    // Public parties from the same host still appear.
    const shown = await makeParty(token, { title: `B6 public ${RUN}` });
    const again = await listBeautyParties();
    expect(again.body.parties.map((p) => String(p._id))).toContain(String(shown._id));
  });

  test('the party list shows the soonest party first', async () => {
    const { token } = await makeUser('partyorder');
    const soon = await makeParty(token, {
      title: `B6 soon ${RUN}`,
      startTime: new Date(Date.now() + 60 * 60 * 1000),
      endTime: new Date(Date.now() + 2 * 60 * 60 * 1000),
    });
    const late = await makeParty(token, {
      title: `B6 late ${RUN}`,
      startTime: new Date(Date.now() + 72 * 60 * 60 * 1000),
      endTime: new Date(Date.now() + 74 * 60 * 60 * 1000),
    });

    const res = await listBeautyParties();
    expect(res.status).toBe(200);
    const ids = res.body.parties.map((p) => String(p._id));
    const soonIndex = ids.indexOf(String(soon._id));
    const lateIndex = ids.indexOf(String(late._id));
    expect(soonIndex).toBeGreaterThanOrEqual(0);
    expect(lateIndex).toBeGreaterThanOrEqual(0);
    expect(soonIndex).toBeLessThan(lateIndex);
  });
});

describe('bulk listing operations', () => {
  test('bulk boost refuses a non-numeric or negative duration', async () => {
    const { user, token } = await makeUser('bulkboost');
    const listing = await makeListing(user._id);

    const nonNumeric = await request(app)
      .post('/api/listings/bulk-boost')
      .set(auth(token))
      .send({ listingIds: [listing._id], tier: 'standard', durationHours: 'forever' });
    expect(nonNumeric.status).toBe(400);

    const negative = await request(app)
      .post('/api/listings/bulk-boost')
      .set(auth(token))
      .send({ listingIds: [listing._id], tier: 'standard', durationHours: -5 });
    expect(negative.status).toBe(400);

    const fresh = await Listing.findById(listing._id).select('boost');
    expect(Boolean(fresh.boost?.active)).toBe(false);
  });

  test('bulk price refuses a partial or non-finite number', async () => {
    const { user, token } = await makeUser('bulkprice');
    const listing = await makeListing(user._id, { price: 42 });

    const partial = await request(app)
      .patch('/api/listings/bulk-price')
      .set(auth(token))
      .send({ listingIds: [listing._id], price: '25.99abc' });
    expect(partial.status).toBe(400);

    const infinite = await request(app)
      .patch('/api/listings/bulk-price')
      .set(auth(token))
      .send({ listingIds: [listing._id], price: 'Infinity' });
    expect(infinite.status).toBe(400);

    const fresh = await Listing.findById(listing._id).select('price');
    expect(fresh.price).toBe(42);
  });

  test('bulk activation skips a listing with no stock', async () => {
    const { user, token } = await makeUser('bulkstock');
    const empty = await makeListing(user._id, {
      status: 'draft',
      available: false,
      quantity: 0,
    });

    const res = await request(app)
      .patch('/api/listings/bulk-status')
      .set(auth(token))
      .send({ listingIds: [empty._id], status: 'active' });

    expect([200, 409]).toContain(res.status);
    if (res.status === 200) {
      expect(res.body.skipped || []).toContain(String(empty._id));
    }
    const fresh = await Listing.findById(empty._id).select('status available');
    expect(fresh.status).toBe('draft');
    expect(fresh.available).toBe(false);
  });

  test('bulk export neutralises a spreadsheet formula in a title', async () => {
    const { user, token } = await makeUser('bulkcsv');
    await makeListing(user._id, {
      title: '=HYPERLINK("http://evil.test","click")',
    });

    const res = await request(app)
      .get('/api/listings/bulk-export')
      .set(auth(token));

    expect(res.status).toBe(200);
    const line = res.text.split('\n').find((row) => row.includes('HYPERLINK'));
    expect(line).toBeDefined();
    // The dangerous cell must be stored as text, not as a live formula.
    expect(line).toContain("'=HYPERLINK");
  });
});

describe('seller badge verification', () => {
  test('a second verification request does not strip an approved badge', async () => {
    const { user, token } = await makeUser('badgeverify');
    const first = await request(app)
      .get('/api/seller-badges/me')
      .set(auth(token));
    expect(first.status).toBe(200);

    await SellerBadge.updateOne(
      { userId: user._id },
      {
        $set: {
          isVerified: true,
          verificationRequested: true,
          verifiedAt: new Date(),
          verificationReviewedAt: new Date(),
          verificationReviewedBy: new mongoose.Types.ObjectId(),
          'benefits.reducedFees': true,
          'benefits.prioritySupport': true,
        },
      },
    );

    const res = await request(app)
      .put('/api/seller-badges/verify')
      .set(auth(token));
    expect(res.status).toBe(409);

    const badge = await SellerBadge.findOne({ userId: user._id });
    expect(badge.isVerified).toBe(true);
    expect(badge.benefits.reducedFees).toBe(true);
    expect(badge.benefits.prioritySupport).toBe(true);
  });
});

describe('price suggestion inputs', () => {
  test('the similar-sales query rejects an operator object', async () => {
    const { token } = await makeUser('pricesimilar');
    const res = await request(app)
      .post('/api/price-suggestions/similar')
      .set(auth(token))
      .send({ category: { $ne: null }, brand: 'Gucci' });
    expect(res.status).toBe(400);
  });
});
