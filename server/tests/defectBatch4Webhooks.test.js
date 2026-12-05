/**
 * Defect batch 4 — webhooks, integrations and ops surfaces.
 *
 * Every test below failed on the code as it stood before the fix it documents.
 */
process.env.EASYPOST_WEBHOOK_SECRET = process.env.EASYPOST_WEBHOOK_SECRET || 'whsec_batch4_easypost';

const crypto = require('crypto');
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const CrossBorder = require('../models/CrossBorder');

const RUN = `d4wh_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const JWT_SECRET = process.env.JWT_SECRET;
const tokenFor = (id) => jwt.sign({ id, tv: 0 }, JWT_SECRET, { expiresIn: '1h' });

const seller = { id: null, token: null };
const buyer = { id: null, token: null };
const admin = { id: null, token: null };
const created = { users: [], listings: [], transactions: [] };

const makeUser = async (name, overrides = {}) => {
  const user = await User.create({
    name,
    email: `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}_${RUN}@example.com`,
    password: 'StrongPass123!',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    ...overrides,
  });
  created.users.push(user._id);
  return user;
};

const makeListing = async (overrides = {}) => {
  const listing = await Listing.create({
    seller: seller.id,
    title: `Batch4 item ${RUN} ${Math.random().toString(36).slice(2, 6)}`,
    description: 'batch 4 fixture',
    price: 40,
    category: 'Men',
    condition: 'Good',
    images: [],
    quantity: 1,
    currency: 'USD',
    shipsFrom: 'US',
    weight: 0.5,
    ...overrides,
  });
  created.listings.push(listing._id);
  return listing;
};

const makeTransaction = async (overrides = {}) => {
  const listing = overrides.listing || await makeListing({ status: 'sold', sold: true, available: false });
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyer.id,
    seller: seller.id,
    itemPrice: 40,
    currency: 'USD',
    status: 'shipped',
    paymentBreakdown: {
      subtotal: 40, shippingCost: 5, totalPaid: 45, sellerEarnings: 36,
      sellerCredit: 36, shippingPayout: 0, platformFee: 4,
    },
    shippingAddress: { fullName: 'Batch Buyer', street1: '1 Buyer St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' },
    ...overrides,
  });
  created.transactions.push(txn._id);
  return txn;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  const s = await makeUser('Batch4 Seller');
  const b = await makeUser('Batch4 Buyer');
  const a = await makeUser('Batch4 Admin', { role: 'admin' });
  seller.id = s._id; seller.token = tokenFor(s._id);
  buyer.id = b._id; buyer.token = tokenFor(b._id);
  admin.id = a._id; admin.token = tokenFor(a._id);
});

afterAll(async () => {
  await CrossBorder.deleteMany({ seller: seller.id });
  await Transaction.deleteMany({ _id: { $in: created.transactions } });
  await Listing.deleteMany({ _id: { $in: created.listings } });
  await User.deleteMany({ _id: { $in: created.users } });
});

// ---------------------------------------------------------------------------
// Cross-border settings
// ---------------------------------------------------------------------------

describe('D4.1 a settings read does not create duplicates', () => {
  test('two concurrent GETs leave exactly one settings row', async () => {
    await CrossBorder.deleteMany({ seller: seller.id });

    const [first, second] = await Promise.all([
      request(app).get('/api/cross-border').set('Authorization', `Bearer ${seller.token}`),
      request(app).get('/api/cross-border').set('Authorization', `Bearer ${seller.token}`),
    ]);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await CrossBorder.countDocuments({ seller: seller.id })).toBe(1);
  });
});

describe('D4.2 cross-border settings reject values the app cannot use', () => {
  test('an unknown destination country is refused', async () => {
    const res = await request(app)
      .put('/api/cross-border')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ country: 'ZZ' });

    expect(res.status).toBe(400);
  });

  test('an unknown currency is refused', async () => {
    const res = await request(app)
      .put('/api/cross-border')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ currency: 'ZZZ' });

    expect(res.status).toBe(400);
  });

  test('a negative carrier rate multiplier is refused', async () => {
    const res = await request(app)
      .put('/api/cross-border')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ shippingPartners: [{ name: 'dhl', enabled: true, rateMultiplier: -2 }] });

    expect(res.status).toBe(400);
  });

  test('an over-long tax id is refused', async () => {
    const res = await request(app)
      .put('/api/cross-border')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ taxId: 'X'.repeat(200) });

    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

describe('D4.5 analytics category counts survive prototype keys', () => {
  test('a listing whose category collides with Object.prototype is counted as a number', async () => {
    // Inserted below the schema layer on purpose: the category comes from
    // user-controlled import/seed data, and the analytics grouping used a plain
    // object, so `byCategory['constructor']` resolved to Object's constructor
    // and the count became a string.
    const raw = await Listing.collection.insertOne({
      seller: seller.id,
      title: `Batch4 proto key ${RUN}`,
      price: 10,
      currency: 'USD',
      category: 'constructor',
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    created.listings.push(raw.insertedId);

    const res = await request(app)
      .get('/api/analytics/inventory')
      .set('Authorization', `Bearer ${seller.token}`);

    expect(res.status).toBe(200);
    expect(typeof res.body.byCategory.constructor).toBe('number');
    expect(res.body.byCategory.constructor).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Fraud flagging
// ---------------------------------------------------------------------------

describe('D4.6 fraud flags are validated input', () => {
  test('a non-string reason is refused instead of being coerced', async () => {
    const txn = await makeTransaction();

    const res = await request(app)
      .post('/api/fraud/flag')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ transactionId: String(txn._id), reason: { code: 'x' } });

    expect(res.status).toBe(400);
    const stored = await Transaction.findById(txn._id);
    expect(stored.fraudFlag?.flagged === true).toBe(false);
  });

  test('an over-long note is refused', async () => {
    const txn = await makeTransaction();

    const res = await request(app)
      .post('/api/fraud/flag')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ transactionId: String(txn._id), reason: 'manual_review', notes: 'n'.repeat(5000) });

    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Enterprise webhooks
// ---------------------------------------------------------------------------

describe('D4.7 enterprise webhook registration cannot target the platform network', () => {
  test.each([
    'https://127.0.0.1/hook',
    'https://localhost/hook',
    'https://192.168.1.10/hook',
    'https://10.0.0.5/hook',
  ])('%s is refused', async (url) => {
    const res = await request(app)
      .post('/api/enterprise/webhook')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ url, events: ['order.created'] });

    expect(res.status).toBe(400);
  });
});

describe('D4.8 enterprise webhook event lists are bounded', () => {
  test('an oversized event array is refused', async () => {
    const res = await request(app)
      .post('/api/enterprise/webhook')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ url: 'https://hooks.example.com/trenddrop', events: Array.from({ length: 40 }, () => 'order.created') });

    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Carrier webhook fan-out
// ---------------------------------------------------------------------------

describe('D4.9 a carrier event advances every shipment on the tracker', () => {
  test('a batch larger than the old 50-row window is fully advanced', async () => {
    const tracker = `trk_batch4_${RUN}`;
    const listing = await makeListing({ status: 'sold', sold: true, available: false });
    const docs = Array.from({ length: 51 }, () => ({
      listing: listing._id,
      buyer: buyer.id,
      seller: seller.id,
      itemPrice: 40,
      currency: 'USD',
      status: 'shipped',
      paymentBreakdown: {
        subtotal: 40, shippingCost: 5, totalPaid: 45, sellerEarnings: 36,
        sellerCredit: 36, shippingPayout: 0, platformFee: 4,
      },
      shipping: { trackerId: tracker, trackingNumber: tracker },
    }));
    const inserted = await Transaction.insertMany(docs);
    inserted.forEach((t) => created.transactions.push(t._id));

    const payload = {
      description: 'tracker.updated',
      result: {
        id: tracker,
        tracking_code: tracker,
        status: 'delivered',
        tracking_details: [{
          datetime: new Date().toISOString(),
          message: 'Delivered',
          tracking_location: { city: 'Austin', state: 'TX' },
        }],
      },
    };
    const raw = JSON.stringify(payload);
    const signature = `hmac-sha256-hex=${crypto.createHmac('sha256', process.env.EASYPOST_WEBHOOK_SECRET).update(raw).digest('hex')}`;

    const res = await request(app)
      .post('/api/shipping/easypost-webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hmac-Signature', signature)
      .send(raw);

    expect(res.status).toBe(200);
    const advanced = await Transaction.countDocuments({
      _id: { $in: inserted.map((t) => t._id) },
      status: 'delivered',
    });
    expect(advanced).toBe(51);
  });
});
