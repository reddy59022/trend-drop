/**
 * Batch 3 — payments & money-integrity defects.
 *
 * Every test here encodes a behaviour the code did NOT have when the test was
 * written (each was red first). The defects were found by reading the real
 * handlers, not by fuzzing.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Subscription = require('../models/Subscription');
const { calculatePaymentBreakdown, countryCommissions } = require('../config/payments');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

let seller;
let buyer;
let listing;
let sellerToken;
let buyerToken;

const tokenFor = (user) => jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' });

const makeTransaction = (overrides = {}) => Transaction.create({
  seller: seller._id,
  buyer: buyer._id,
  listing: listing._id,
  itemPrice: 900,
  status: 'paid',
  currency: 'USD',
  paymentBreakdown: { subtotal: 900, totalPaid: 950, sellerEarnings: 828, platformFee: 72, platformFeePercent: 8 },
  escrow: { status: 'inactive' },
  ...overrides,
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await User.create({
    name: 'Batch3 Seller',
    email: `batch3-seller-${RUN}@batch3.invalid`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
  });
  buyer = await User.create({
    name: 'Batch3 Buyer',
    email: `batch3-buyer-${RUN}@batch3.invalid`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
  });
  listing = await Listing.create({
    seller: seller._id,
    title: 'Batch3 escrow item',
    description: 'High-value escrow fixture',
    price: 900,
    category: 'Women',
    condition: 'Good',
    quantity: 0,
    quantitySold: 1,
    sold: true,
    available: false,
  });
  sellerToken = tokenFor(seller);
  buyerToken = tokenFor(buyer);
});

afterAll(async () => {
  await Transaction.deleteMany({ seller: seller._id });
  await Listing.deleteMany({ seller: seller._id });
  await Subscription.deleteMany({ seller: seller._id });
  await User.deleteMany({ _id: { $in: [seller._id, buyer._id] } });
  await mongoose.connection.close();
});

// ---------------------------------------------------------------------------
// 1. A zero-parcel weight is accepted by the public price preview, so the
//    shipping leg collapses to the zero-weight rate and buyers are quoted (and
//    later authorized) below the real postage cost. A parcel weighs more than
//    nothing, so a supplied 0 must be rejected rather than priced.
// ---------------------------------------------------------------------------
test('PAY3.1 POST /payments/breakdown rejects a zero weight with 400', async () => {
  const res = await request(app)
    .post('/api/payments/breakdown')
    .send({ itemPrice: 100, fromCountry: 'US', toCountry: 'AU', weightKg: 0 });
  expect(res.status).toBe(400);
});

// ---------------------------------------------------------------------------
// 2. Switching plans discards the rest of the paid period. `/confirm` rewrites
//    startDate/endDate from `now`, so a seller who paid for 30 days and switches
//    on day 3 silently loses 27 paid days.
// ---------------------------------------------------------------------------
test('PAY3.2 switching plans keeps the remaining paid days', async () => {
  await Subscription.deleteMany({ seller: seller._id });

  const first = await request(app)
    .post('/api/subscriptions/checkout')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ tier: 'pro', billingCycle: 'monthly' });
  expect(first.status).toBe(200);
  global.__mockPaymentIntents[first.body.paymentIntentId].status = 'requires_capture';
  const activated = await request(app)
    .post('/api/subscriptions/confirm')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ paymentIntentId: first.body.paymentIntentId });
  expect(activated.status).toBe(200);
  const remainingMs = new Date(activated.body.subscription.endDate).getTime();

  const second = await request(app)
    .post('/api/subscriptions/checkout')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ tier: 'basic', billingCycle: 'monthly' });
  expect(second.status).toBe(200);
  global.__mockPaymentIntents[second.body.paymentIntentId].status = 'requires_capture';
  const switched = await request(app)
    .post('/api/subscriptions/confirm')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ paymentIntentId: second.body.paymentIntentId });
  expect(switched.status).toBe(200);
  expect(switched.body.subscription.tier).toBe('basic');

  const newEndMs = new Date(switched.body.subscription.endDate).getTime();
  // A calendar month is 28..31 days; stacking must keep every day already paid.
  expect(newEndMs - remainingMs).toBeGreaterThan(27 * 24 * 60 * 60 * 1000);
});

// ---------------------------------------------------------------------------
// 3. The shop-boost purchase accepts a non-numeric duration and silently buys
//    the default 30-day period the seller never asked for.
// ---------------------------------------------------------------------------
test('PAY3.3 POST /shop-boost rejects a non-numeric duration', async () => {
  const res = await request(app)
    .post('/api/shop-boost')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ durationDays: 'thirty' });
  expect(res.status).toBe(400);
});

// ---------------------------------------------------------------------------
// 5. Escrow dispute accepts a non-string reason; it reaches a String schema
//    path and throws a CastError, which the route reports as a 500.
// ---------------------------------------------------------------------------
test('PAY3.5 POST /escrow/dispute rejects a non-string reason with 400', async () => {
  const txn = await makeTransaction({ escrow: { status: 'active', amount: 950 } });
  const res = await request(app)
    .post('/api/escrow/dispute')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ transactionId: String(txn._id), reason: { text: 'not a string' } });
  expect(res.status).toBe(400);

  const stored = await Transaction.findById(txn._id);
  expect(stored.escrow.status).toBe('active');
});

// ---------------------------------------------------------------------------
// 6. A whitespace-only reason passes the truthiness check and files a dispute
//    with no usable explanation for the seller or an admin.
// ---------------------------------------------------------------------------
test('PAY3.6 POST /escrow/dispute rejects a blank reason with 400', async () => {
  const txn = await makeTransaction({ escrow: { status: 'active', amount: 950 } });
  const res = await request(app)
    .post('/api/escrow/dispute')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ transactionId: String(txn._id), reason: '      ' });
  expect(res.status).toBe(400);

  const stored = await Transaction.findById(txn._id);
  expect(stored.escrow.status).toBe('active');
});

// ---------------------------------------------------------------------------
// 7. Evidence is stored on the transaction document with no bound: this
//    endpoint lets one buyer grow a document without limit (16MB cap, and the
//    array is copied into every escrow read).
// ---------------------------------------------------------------------------
test('PAY3.7 POST /escrow/dispute caps the evidence list', async () => {
  const txn = await makeTransaction({ escrow: { status: 'active', amount: 950 } });
  const res = await request(app)
    .post('/api/escrow/dispute')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({
      transactionId: String(txn._id),
      reason: 'Item not as described',
      evidence: Array.from({ length: 200 }, (_, i) => `https://cdn.example.com/${i}.jpg`),
    });
  expect(res.status).toBe(400);

  const stored = await Transaction.findById(txn._id);
  expect(stored.escrow.status).toBe('active');
});

// ---------------------------------------------------------------------------
// 8. Nothing stops two ACTIVE subscriptions existing for one seller. The
//    activation path reads "no active row" and creates one, so a double
//    confirm (or a race with the GET endpoint, which also creates rows) leaves
//    duplicate entitlements behind.
// ---------------------------------------------------------------------------
test('PAY3.8 a seller can only have one active subscription row', async () => {
  await Subscription.deleteMany({ seller: seller._id });
  await Subscription.init();

  await Subscription.create({ seller: seller._id, tier: 'free', status: 'active', billingCycle: 'monthly' });
  await expect(
    Subscription.create({ seller: seller._id, tier: 'pro', status: 'active', billingCycle: 'monthly' }),
  ).rejects.toThrow();

  expect(await Subscription.countDocuments({ seller: seller._id, status: 'active' })).toBe(1);
});

// ---------------------------------------------------------------------------
// 9. GET /subscriptions materialises a free plan on read. Two concurrent reads
//    (the app fires one from the header and one from the seller dashboard)
//    both see no row and both insert.
// ---------------------------------------------------------------------------
test('PAY3.9 concurrent GET /subscriptions leaves exactly one active row', async () => {
  await Subscription.deleteMany({ seller: seller._id });
  await Subscription.init();

  const [first, second] = await Promise.all([
    request(app).get('/api/subscriptions').set('Authorization', `Bearer ${sellerToken}`),
    request(app).get('/api/subscriptions').set('Authorization', `Bearer ${sellerToken}`),
  ]);

  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(await Subscription.countDocuments({ seller: seller._id, status: 'active' })).toBe(1);
});

// ---------------------------------------------------------------------------
// 10. The internal auto-process job releases seller funds. The secret is only
//     enforced in production, so a staging/demo deployment with the secret
//     configured still accepts anonymous calls that pay sellers early.
// ---------------------------------------------------------------------------
test('PAY3.10 POST /orders/auto-process requires the configured job secret in every environment', async () => {
  const previous = process.env.ORDER_AUTO_PROCESS_SECRET;
  const previousEnv = process.env.NODE_ENV;
  process.env.ORDER_AUTO_PROCESS_SECRET = 'batch3-secret';
  process.env.NODE_ENV = 'staging';
  try {
    const anonymous = await request(app).post('/api/orders/auto-process').send({});
    expect(anonymous.status).toBe(403);

    const wrong = await request(app)
      .post('/api/orders/auto-process')
      .set('x-order-auto-process-secret', 'not-the-secret')
      .send({});
    expect(wrong.status).toBe(403);
  } finally {
    if (previous === undefined) delete process.env.ORDER_AUTO_PROCESS_SECRET;
    else process.env.ORDER_AUTO_PROCESS_SECRET = previous;
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
  }
});

// ---------------------------------------------------------------------------
// 11. Escrow may be started on an already-completed sale. The seller has been
//     paid, so the "held funds" it claims to protect do not exist, and a later
//     release-to-buyer refunds out of platform funds without clawing anything
//     back from the seller.
// ---------------------------------------------------------------------------
test('PAY3.11 POST /escrow/initiate refuses transactions that already completed', async () => {
  const txn = await makeTransaction({ status: 'completed' });
  const res = await request(app)
    .post('/api/escrow/initiate')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ transactionId: String(txn._id), amount: 950 });
  expect(res.status).toBe(400);

  const stored = await Transaction.findById(txn._id);
  expect(stored.escrow.status).toBe('inactive');
});

// ---------------------------------------------------------------------------
// 12. A fractional duration is accepted and stored verbatim (7.5 days), so the
//     purchased period does not match the whole-day window the fee and the
//     expiry check are documented in. Non-integer input must be rejected
//     rather than silently rounded by the expiry logic.
// ---------------------------------------------------------------------------
test('PAY3.12 POST /shop-boost rejects a fractional duration', async () => {
  const res = await request(app)
    .post('/api/shop-boost')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ durationDays: 7.5 });
  expect(res.status).toBe(400);
});
