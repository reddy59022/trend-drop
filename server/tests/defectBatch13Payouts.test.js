/**
 * Defect batch 13 — payouts, vendors, analytics, enterprise API, cross-border.
 *
 * Every test below fails against the code as it stood before its fix.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Vendor = require('../models/Vendor');
const Subscription = require('../models/Subscription');
const CrossBorder = require('../models/CrossBorder');
const { currencies } = require('../config/currencies');
const { getCountry } = require('../config/countries');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b13p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

jest.setTimeout(30000);

let seller;
let buyer;
let admin;
let sellerToken;
let buyerToken;
let adminToken;
const userIds = [];
const listingIds = [];

const mkUser = async (name, email, extra = {}) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name,
    email: `${email}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    ...extra,
  });
  userIds.push(user._id);
  return user;
};

const mkListing = async (overrides = {}) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `B13 item ${Math.random().toString(36).slice(2, 8)}`,
    description: 'Defect batch 13',
    price: 50,
    category: 'Men',
    condition: 'New with tags',
    quantity: 1,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'US',
    currency: 'USD',
    weight: 0.5,
    ...overrides,
  });
  listingIds.push(listing._id);
  return listing;
};

const versionError = () => {
  const error = new Error('No matching document found for id "x" version 7 modified');
  error.name = 'VersionError';
  return error;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await mkUser('B13 Seller', 'b13seller');
  buyer = await mkUser('B13 Buyer', 'b13buyer');
  admin = await mkUser('B13 Admin', 'b13admin', { role: 'admin' });
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '30d' });
  adminToken = jwt.sign({ id: admin._id }, SECRET, { expiresIn: '30d' });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Subscription.deleteMany({ seller: { $in: userIds } });
});

afterAll(async () => {
  await Transaction.deleteMany({ $or: [{ seller: { $in: userIds } }, { buyer: { $in: userIds } }] });
  await Vendor.deleteMany({ listing: { $in: listingIds } });
  await CrossBorder.deleteMany({ seller: { $in: userIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
  if (mongoose.connection.readyState === 1) await mongoose.connection.close();
});

// ── analytics ──────────────────────────────────────────────────────────────
describe('analytics reporting', () => {
  test('B13.1 - a lowercase-currency sale is valued at its real USD amount', async () => {
    const listing = await mkListing({ currency: 'EUR' });
    await Transaction.create({
      seller: seller._id,
      buyer: buyer._id,
      listing: listing._id,
      itemPrice: 100,
      amount: 100,
      currency: 'eur',
      status: 'completed',
      paymentBreakdown: { subtotal: 100, sellerEarnings: 100, platformFee: 0, totalPaid: 100 },
    });

    const res = await request(app).get('/api/analytics/dashboard').set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    const expected = Math.round((100 / currencies.EUR.rate) * 100) / 100;
    expect(res.body.totalRevenue).toBeCloseTo(expected, 2);
  });

  test('B13.2 - the dashboard reports the fee the seller\'s plan actually charges', async () => {
    await Subscription.create({
      seller: seller._id,
      tier: 'pro',
      status: 'active',
      endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      paymentIntentId: `pi_pro_${RUN}`,
    });

    const res = await request(app).get('/api/analytics/dashboard').set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.platformFeePercent).toBe(5);
  });

  test('B13.3 - inventory analytics do not count soft-deleted listings', async () => {
    await mkListing({ title: 'Deleted item', status: 'deleted', available: false, quantity: 0 });
    await mkListing({ title: 'Live item' });

    const res = await request(app).get('/api/analytics/inventory').set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    const live = await Listing.countDocuments({ seller: seller._id, status: { $ne: 'deleted' } });
    expect(res.body.total).toBe(live);
    expect(res.body.active).toBe(live);
  });

  test('B13.4 - the inventory forecast is based on recent sales, not lifetime sold listings', async () => {
    const longAgo = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 60; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const listing = await mkListing({ title: `Ghost sale ${i}`, status: 'sold', sold: true, quantity: 0 });
      // eslint-disable-next-line no-await-in-loop
      await Listing.updateOne({ _id: listing._id }, { $set: { updatedAt: longAgo } }, { timestamps: false });
    }
    for (let i = 0; i < 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await mkListing({ title: `Fresh sale ${i}`, status: 'sold', sold: true, quantity: 0 });
    }

    const res = await request(app).post('/api/analytics/forecast').set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    // Two sales in the last 30 days is a rate of about 0.07/day: under one a week.
    expect(res.body.predictedSales).toBeLessThanOrEqual(1);
  });

  test('B13.9 - the conversion rate can never exceed 100%', async () => {
    // Sales in the window outnumber the lifetime views of the surviving
    // listings (sold items drop out of the listing collection), which used to
    // produce a "conversion" of several hundred percent.
    await Listing.updateMany({ seller: seller._id }, { $set: { views: 0 } });
    const viewed = await mkListing({ title: 'One view' });
    await Listing.updateOne({ _id: viewed._id }, { $set: { views: 1 } });
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const listing = await mkListing();
      // eslint-disable-next-line no-await-in-loop
      await Transaction.create({
        seller: seller._id,
        buyer: buyer._id,
        listing: listing._id,
        itemPrice: 30,
        amount: 30,
        currency: 'USD',
        status: 'completed',
        paymentBreakdown: { subtotal: 30, sellerEarnings: 27.6, platformFee: 2.4, totalPaid: 30 },
      });
    }

    const res = await request(app).get('/api/users/me/analytics/overview').set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.overview.totalSales).toBeGreaterThan(1);
    expect(res.body.overview.conversionRate).toBeLessThanOrEqual(100);
  });
});

// ── vendors ────────────────────────────────────────────────────────────────
describe('vendor teams', () => {
  test('B13.5 - a deleted account cannot be invited as a co-vendor', async () => {
    const listing = await mkListing();
    const vendor = await Vendor.create({
      listing: listing._id,
      sellers: [{ seller: seller._id, commission: 0, isPrimary: true }],
      sharedInventory: 1,
    });
    const gone = await mkUser('Deleted Co Vendor', 'b13gone', { deletedAt: new Date() });

    const res = await request(app)
      .post(`/api/vendors/${vendor._id}/invite`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ sellerId: gone._id, commission: 10 });

    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(/no longer|not active|deleted/i);
  });

  test('B13.6 - shared inventory does not fail when the vendor row is written concurrently', async () => {
    const listing = await mkListing({ quantity: 4 });
    const vendor = await Vendor.create({
      listing: listing._id,
      sellers: [{ seller: seller._id, commission: 0, isPrimary: true }],
      sharedInventory: 4,
    });
    jest.spyOn(Vendor.prototype, 'save').mockRejectedValue(versionError());

    const res = await request(app)
      .put('/api/vendors/shared-inventory')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: listing._id, quantity: 7 });

    expect(res.status).toBe(200);
    const stored = await Vendor.findById(vendor._id).lean();
    expect(stored.sharedInventory).toBe(7);
  });

  test('B13.7 - restocking zero units does not un-sell a sold listing', async () => {
    const listing = await mkListing({ status: 'sold', sold: true, quantity: 0, available: false });
    await Vendor.create({
      listing: listing._id,
      sellers: [{ seller: seller._id, commission: 0, isPrimary: true }],
      sharedInventory: 0,
    });

    const res = await request(app)
      .put('/api/vendors/shared-inventory')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: listing._id, quantity: 0 });

    expect(res.status).toBe(200);
    const stored = await Listing.findById(listing._id).lean();
    expect(stored.status).toBe('sold');
    expect(stored.sold).toBe(true);
  });

  test('B13.8 - a co-vendor team cannot be opened on a deleted listing', async () => {
    const listing = await mkListing({ status: 'deleted', available: false, quantity: 0 });

    const res = await request(app)
      .post('/api/vendors')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: listing._id, commission: 0 });

    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(/no longer|deleted|not available/i);
  });

  test('B13.10 - a suspended account cannot be invited as a co-vendor', async () => {
    const listing = await mkListing();
    const vendor = await Vendor.create({
      listing: listing._id,
      sellers: [{ seller: seller._id, commission: 0, isPrimary: true }],
      sharedInventory: 1,
    });
    const suspended = await mkUser('Suspended Co Vendor', 'b13susp', { role: 'suspended' });

    const res = await request(app)
      .post(`/api/vendors/${vendor._id}/invite`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ sellerId: suspended._id, commission: 10 });

    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(/suspend/i);
  });
});

// ── enterprise API ─────────────────────────────────────────────────────────
describe('enterprise API', () => {
  test('B13.11 - an export endDate includes that whole day', async () => {
    const listing = await mkListing();
    const created = await Transaction.create({
      seller: seller._id,
      buyer: buyer._id,
      listing: listing._id,
      itemPrice: 20,
      amount: 20,
      currency: 'USD',
      status: 'completed',
      paymentBreakdown: { subtotal: 20, sellerEarnings: 18, platformFee: 2, totalPaid: 20 },
    });
    // Native driver write: Mongoose stamps createdAt on save and on update
    // unless every option cooperates, and this fixture needs an exact instant.
    await Transaction.collection.updateOne(
      { _id: created._id },
      { $set: { createdAt: new Date('2026-01-31T12:00:00.000Z') } },
    );

    const res = await request(app)
      .post('/api/enterprise/export')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ type: 'orders', startDate: '2026-01-01', endDate: '2026-01-31' });

    expect(res.status).toBe(200);
    const ids = res.body.records.map((row) => String(row._id));
    expect(ids).toContain(String(created._id));
  });
});

// ── cross-border ───────────────────────────────────────────────────────────
describe('cross-border settings', () => {
  test('B13.12 - settings do not fail when the profile is written concurrently', async () => {
    jest.spyOn(CrossBorder.prototype, 'save').mockRejectedValue(versionError());

    const res = await request(app)
      .put('/api/cross-border')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ taxId: 'TAX-123' });

    expect(res.status).toBe(200);
    expect(res.body.taxId).toBe('TAX-123');
  });

  test('B13.13 - moving country adopts that market\'s currency when none is supplied', async () => {
    const res = await request(app)
      .put('/api/cross-border')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ country: 'JP' });

    expect(res.status).toBe(200);
    expect(res.body.country).toBe('JP');
    expect(res.body.currency).toBe(getCountry('JP').currency);
  });

  test('B13.11 - a shipping partner without a name is refused', async () => {
    const res = await request(app)
      .put('/api/cross-border')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ shippingPartners: [{ rateMultiplier: 2 }] });

    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(/name/i);
  });
});

// ── payouts ────────────────────────────────────────────────────────────────
describe('payout records', () => {
  test('B13.14 - no payout row is created for a deleted seller account', async () => {
    const gone = await mkUser('B13 Gone Seller', 'b13goneseller', { deletedAt: new Date() });
    const listing = await mkListing({ seller: gone._id });
    const transaction = await Transaction.create({
      seller: gone._id,
      buyer: buyer._id,
      listing: listing._id,
      itemPrice: 40,
      amount: 40,
      currency: 'USD',
      status: 'completed',
      paymentBreakdown: { subtotal: 40, sellerEarnings: 36.8, platformFee: 3.2, totalPaid: 40 },
    });

    const res = await request(app)
      .post('/api/payouts/auto-create')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionId: transaction._id });

    expect(res.status).toBe(409);
    expect(String(res.body.message)).toMatch(/no longer exists|deleted/i);
    const rows = await require('../models/Payout').countDocuments({ transaction: transaction._id });
    expect(rows).toBe(0);
  });

  test('B13.12 - no payout row is created for a suspended seller account', async () => {
    const suspended = await mkUser('B13 Suspended Seller', 'b13suspseller', { role: 'suspended' });
    const listing = await mkListing({ seller: suspended._id });
    const transaction = await Transaction.create({
      seller: suspended._id,
      buyer: buyer._id,
      listing: listing._id,
      itemPrice: 25,
      amount: 25,
      currency: 'USD',
      status: 'completed',
      paymentBreakdown: { subtotal: 25, sellerEarnings: 23, platformFee: 2, totalPaid: 25 },
    });

    const res = await request(app)
      .post('/api/payouts/auto-create')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionId: transaction._id });

    expect(res.status).toBe(409);
    expect(String(res.body.message)).toMatch(/suspend/i);
  });
});

