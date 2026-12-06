/**
 * Defect batch 5 — admin, analytics, promos, subscriptions and referrals.
 *
 * Every test here failed on the code as it stood before the fix it documents.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Promo = require('../models/Promo');
const Transaction = require('../models/Transaction');
const Subscription = require('../models/Subscription');
const Referral = require('../models/Referral');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, JWT_SECRET, { expiresIn: '30d' });

const makeUser = async (name, suffix, role = 'user') => {
  const user = await User.create({
    name,
    email: `b5_${suffix}_${Date.now()}@test.com`,
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    role,
    shippingAddress: {
      fullName: name, street1: '123 St', city: 'City', state: 'CA', postalCode: '90210', country: 'US',
    },
  });
  return { user, token: tokenFor(user._id) };
};

let admin;
let adminToken;
let seller;
let sellerToken;
let buyer;
let buyerToken;
const createdUsers = [];
const createdListings = [];
const createdPromos = [];
const createdTxns = [];
const createdReferrals = [];

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  ({ user: admin, token: adminToken } = await makeUser('B5 Admin', 'admin', 'admin'));
  ({ user: seller, token: sellerToken } = await makeUser('B5 Seller', 'seller'));
  ({ user: buyer, token: buyerToken } = await makeUser('B5 Buyer', 'buyer'));
  createdUsers.push(admin._id, seller._id, buyer._id);
});

afterAll(async () => {
  await Promo.deleteMany({ _id: { $in: createdPromos } });
  await Listing.deleteMany({ _id: { $in: createdListings } });
  await Transaction.deleteMany({ _id: { $in: createdTxns } });
  await Referral.deleteMany({ _id: { $in: createdReferrals } });
  await Subscription.deleteMany({ seller: { $in: createdUsers } });
  await User.deleteMany({ _id: { $in: createdUsers } });
});

const makeListing = async (overrides = {}) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `B5 Item ${Math.random().toString(36).slice(2, 8)}`,
    description: 'Test',
    price: 100,
    category: 'Women',
    condition: 'New with tags',
    available: true,
    quantity: 5,
    status: 'active',
    shipsFrom: 'US',
    weight: 1,
    ...overrides,
  });
  createdListings.push(listing._id);
  return listing;
};

const makePromo = async (fields) => {
  const promo = await Promo.create({
    seller: seller._id,
    code: `B5${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
    discountType: 'percentage',
    discountValue: 10,
    isActive: true,
    ...fields,
  });
  createdPromos.push(promo._id);
  return promo;
};

const makeTxn = async (fields) => {
  const listing = fields.listing || await makeListing({ price: 100 });
  const txn = await Transaction.create({
    buyer: buyer._id,
    seller: seller._id,
    status: 'completed',
    currency: 'USD',
    listing: listing._id,
    itemPrice: 100,
    paymentBreakdown: {
      subtotal: 100, totalPaid: 100, sellerEarnings: 92, platformFee: 8,
    },
    ...fields,
  });
  createdTxns.push(txn._id);
  return txn;
};

// ---------------------------------------------------------------------------
// 1. `apply` is truthiness-tested, so the string "false" passes the
//    confirmation guard AND is coerced to true — `{apply:"false", confirm:true}`
//    releases held seller money. Only a real boolean may pay.
// ---------------------------------------------------------------------------
test('B5-ADMIN1 settlement reconcile refuses a non-boolean apply flag', async () => {
  const res = await request(app)
    .post('/api/admin/settlements/reconcile')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ apply: 'false', confirm: true });
  expect(res.status).toBe(400);
});

// ---------------------------------------------------------------------------
// 2. `?status=active` filters on `sold:false` alone, so every draft (and every
//    admin-deleted) listing that has never sold is listed as active.
// ---------------------------------------------------------------------------
test('B5-ADMIN2 the active listing filter excludes drafts', async () => {
  const active = await makeListing({ status: 'active', sold: false });
  const draft = await makeListing({ status: 'draft', sold: false });

  const res = await request(app)
    .get('/api/admin/listings?status=active&limit=50')
    .set('Authorization', `Bearer ${adminToken}`);
  expect(res.status).toBe(200);
  const ids = res.body.listings.map((l) => String(l._id));
  expect(ids).toContain(String(active._id));
  expect(ids).not.toContain(String(draft._id));
});

// ---------------------------------------------------------------------------
// 3. `?status[$ne]=pending` arrives as an object and is copied straight into
//    the Mongo filter: a NoSQL operator injection on an admin list.
// ---------------------------------------------------------------------------
// 3. `/unsuspend` acts on ANY account: called for a moderator who is not
//    suspended it clears their strikes and rewrites their role to 'user'.
//    Only a suspended account can be unsuspended.
// ---------------------------------------------------------------------------
test('B5-ADMIN3 unsuspending an account that is not suspended is a no-op', async () => {
  const mod = await User.create({
    name: 'B5 Mod',
    email: `b5_mod_${Date.now()}@test.com`,
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    role: 'moderator',
    stats: { strikes: 2 },
  });
  createdUsers.push(mod._id);

  const res = await request(app)
    .post(`/api/admin/users/${mod._id}/unsuspend`)
    .set('Authorization', `Bearer ${adminToken}`);
  expect(res.status).toBe(409);

  const after = await User.findById(mod._id);
  expect(after.role).toBe('moderator');
  expect(after.stats.strikes).toBe(2);
});

// ---------------------------------------------------------------------------
// 4. Duplicate cart lines for the same listing each add its full price toward
//    minPurchase, so sending one $100 item twice unlocks a $150-minimum code.
// ---------------------------------------------------------------------------
test('B5-PROMO1 the same listing twice does not double-count toward the minimum', async () => {
  const listing = await makeListing({ price: 100, quantity: 5, status: 'active' });
  const promo = await makePromo({ discountValue: 20, minPurchaseAmount: 150 });

  const res = await request(app)
    .post('/api/promos/validate')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({
      code: promo.code,
      items: [
        { listingId: listing._id, price: 100, quantity: 1 },
        { listingId: listing._id, price: 100, quantity: 1 },
      ],
    });
  expect(res.status).toBe(400);
  expect(res.body.message).toMatch(/minimum purchase/i);
});

// ---------------------------------------------------------------------------
// 5. `maxDiscountAmount` is only applied to percentage codes; a fixed code
//    with a $20 cap still grants its full $50.
// ---------------------------------------------------------------------------
test('B5-PROMO2 a fixed promo honours maxDiscountAmount', async () => {
  const listing = await makeListing({ price: 100, quantity: 5, status: 'active' });
  const promo = await makePromo({
    discountType: 'fixed', discountValue: 50, maxDiscountAmount: 20,
  });

  const res = await request(app)
    .post('/api/promos/validate')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ code: promo.code, items: [{ listingId: listing._id, price: 100, quantity: 1 }] });
  expect(res.status).toBe(200);
  expect(res.body.promo.discountAmount).toBe(20);
});

// ---------------------------------------------------------------------------
// 6. A promo created with an expiry in the past is a dead campaign from the
//    first second; creation validated the date's shape but not that it is ahead.
// ---------------------------------------------------------------------------
test('B5-PROMO3 creating a promo that has already expired is rejected', async () => {
  const res = await request(app)
    .post('/api/promos')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({
      code: `PAST${Date.now()}`,
      discountType: 'percentage',
      discountValue: 10,
      expiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
    });
  expect(res.status).toBe(400);
});

// ---------------------------------------------------------------------------
// 7. Overview folds earnings with `a || b`, so a sale whose sellerEarnings is
//    exactly 0 reports the gross amount instead of zero.
// ---------------------------------------------------------------------------
// 8. Top listings sums only paymentBreakdown.sellerEarnings, so a legacy sale
//    that predates the breakdown is counted as a sale worth $0.
// ---------------------------------------------------------------------------
test('B5-AN2 top listings fall back to the legacy amount for old sales', async () => {
  const listing = await makeListing({ price: 80 });
  const legacy = await makeTxn({ listing: listing._id, amount: 80, itemPrice: 80 });
  // Sales recorded before the breakdown existed have no such subdocument.
  await Transaction.collection.updateOne({ _id: legacy._id }, { $unset: { paymentBreakdown: 1 } });

  const res = await request(app)
    .get('/api/users/me/analytics/top-listings?period=30d')
    .set('Authorization', `Bearer ${sellerToken}`);
  expect(res.status).toBe(200);
  const row = res.body.topListings.find((r) => r.listing && String(r.listing._id) === String(listing._id));
  expect(row).toBeTruthy();
  expect(row.revenue).toBe(80);
});

// ---------------------------------------------------------------------------
// 9. The dashboard's "recentTransactions" come from an unsorted find, so the
//    five rows shown are the five oldest.
// ---------------------------------------------------------------------------
// 10. The revenue series calls t.createdAt.toISOString() on every row; a row
//     imported without a timestamp throws and the whole series becomes a 500.
// ---------------------------------------------------------------------------
// 11. After cancelling, `/checkout` still refuses the same tier as "already
//     active", so a seller cannot undo a cancellation before the period ends.
// ---------------------------------------------------------------------------
test('B5-SUB1 a cancelled plan can be re-subscribed before the period ends', async () => {
  const checkout = (tier) => request(app)
    .post('/api/subscriptions/checkout')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ tier, billingCycle: 'monthly' });

  const started = await checkout('pro');
  expect(started.status).toBe(200);
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  const intent = global.__mockPaymentIntents[started.body.paymentIntentId];
  expect(intent).toBeTruthy();
  intent.status = 'requires_capture';

  const confirmed = await request(app)
    .post('/api/subscriptions/confirm')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ paymentIntentId: started.body.paymentIntentId });
  expect(confirmed.status).toBe(200);

  const cancelled = await request(app)
    .post('/api/subscriptions/cancel')
    .set('Authorization', `Bearer ${sellerToken}`);
  expect(cancelled.status).toBe(200);
  expect(cancelled.body.subscription.cancelAtPeriodEnd).toBe(true);

  const again = await checkout('pro');
  expect(again.status).toBe(200);
  expect(again.body.tier).toBe('pro');
});

// ---------------------------------------------------------------------------
// 12. A upgrade bought while the current period is still running is recorded
//     as starting today, so the seller is shown a period that overlaps the one
//     they already paid for instead of starting when it ends.
// ---------------------------------------------------------------------------
test('B5-SUB2 an upgrade starts when the paid period it stacks on ends', async () => {
  const buy = async (tier) => {
    const started = await request(app)
      .post('/api/subscriptions/checkout')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ tier, billingCycle: 'monthly' });
    expect(started.status).toBe(200);
    global.__mockPaymentIntents = global.__mockPaymentIntents || {};
    global.__mockPaymentIntents[started.body.paymentIntentId].status = 'requires_capture';
    const done = await request(app)
      .post('/api/subscriptions/confirm')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ paymentIntentId: started.body.paymentIntentId });
    expect(done.status).toBe(200);
    return done.body.subscription;
  };

  const first = await buy('basic');
  const firstEnd = new Date(first.endDate).getTime();
  expect(firstEnd).toBeGreaterThan(Date.now());

  const upgraded = await buy('enterprise');
  expect(upgraded.tier).toBe('enterprise');
  expect(new Date(upgraded.startDate).getTime()).toBe(firstEnd);
});

// ---------------------------------------------------------------------------
// 13. `/referrals/my` reads the first document for the user, so a stale
//     expired code shadows the active one the user is actually sharing.
// ---------------------------------------------------------------------------
test('B5-REF1 referral stats report the active code, not an older expired one', async () => {
  const old = await Referral.create({
    referrer: seller._id,
    code: `OLD${Date.now()}`,
    status: 'expired',
    expiresAt: new Date(Date.now() - 86400000),
    createdAt: new Date(Date.now() - 10 * 86400000),
  });
  const fresh = await Referral.create({
    referrer: seller._id,
    code: `NEW${Date.now()}`,
    status: 'active',
    expiresAt: new Date(Date.now() + 86400000),
  });
  createdReferrals.push(old._id, fresh._id);

  const res = await request(app)
    .get('/api/referrals/my')
    .set('Authorization', `Bearer ${sellerToken}`);
  expect(res.status).toBe(200);
  expect(res.body.stats.code).toBe(fresh.code);
});
