/**
 * TDD — the promo/bundle discount BASE and its per-line split, in mixed
 * currencies.
 *
 * A promo's value is authored in USD (settlement currency), so the amount a
 * buyer earns is computed from the USD value of the seller's lines. That part
 * is fixed. What was still wrong: the discount was then ALLOCATED across the
 * seller's plans by raw stored prices, and subtracted from a plan whose
 * subtotal is in the listing's own currency. For a seller listing in both EUR
 * and USD, €92 (=$100) and $50 shared a $15 discount as €9.72 and $5.28
 * instead of $10/$5 — i.e. €9.20 and $5.00 — so each order recorded a
 * discount neither the promo nor the currency conversion supports, and the
 * seller's payout deduction was wrong by the exchange rate.
 *
 * RED before the fix: the EUR line records €9.72 (raw split) instead of
 * €9.20 (USD split), and a cross-currency bundle earns $14.20 of a $15
 * discount because its base was the raw sum 142 rather than $150.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Promo = require('../models/Promo');
const BundleRule = require('../models/BundleRule');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const Order = require('../models/Order');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, SECRET, { expiresIn: '30d' });
const ROUND = (n) => Math.round(n * 100) / 100;

const SHIPPING = {
  fullName: 'Promo Currency Buyer', street1: '7 Rate Rd', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550137',
};

let seller, buyer, sellerToken, buyerToken;
const cleanup = { userIds: [], listingIds: [], promoIds: [] };
const mockIntents = [];

const makeUser = (name, tag, seed) => User.create({
  name, email: `promo_cur_${tag}_${seed}@test.com`, password: 'password123',
  emailVerified: true, country: 'US', currency: 'USD', authProvider: 'email',
  shippingAddress: { ...SHIPPING, fullName: name },
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const seed = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  seller = await makeUser('Promo Currency Seller', 'seller', seed);
  buyer = await makeUser('Promo Currency Buyer', 'buyer', seed);
  cleanup.userIds.push(seller._id, buyer._id);
  sellerToken = tokenFor(seller._id);
  buyerToken = tokenFor(buyer._id);
});

afterAll(async () => {
  for (const id of mockIntents) {
    if (global.__mockPaymentIntents) delete global.__mockPaymentIntents[id];
  }
  await Order.deleteMany({ buyer: { $in: cleanup.userIds } });
  await Transaction.deleteMany({ buyer: { $in: cleanup.userIds } });
  await Payout.deleteMany({ seller: { $in: cleanup.userIds } });
  await Promo.deleteMany({ _id: { $in: cleanup.promoIds } });
  await Listing.deleteMany({ _id: { $in: cleanup.listingIds } });
  await User.deleteMany({ _id: { $in: cleanup.userIds } });
});

const makeListing = async (price, currency, title) => {
  const l = await Listing.create({
    seller: seller._id, title, description: 'promo currency', price, category: 'Men',
    condition: 'New with tags', quantity: 5, quantitySold: 0, available: true,
    sold: false, status: 'active', shipsFrom: 'US', currency, weight: 1,
  });
  cleanup.listingIds.push(l._id);
  return l;
};

const resetBundleRules = () => BundleRule.deleteMany({ seller: seller._id });

const makePromo = async (body) => {
  const r = await request(app).post('/api/promos')
    .set('Authorization', 'Bearer ' + sellerToken).send(body);
  if (r.status !== 201) throw new Error(`promo create failed: ${r.status} ${JSON.stringify(r.body)}`);
  cleanup.promoIds.push(r.body._id);
  return r.body;
};

const createIntent = (items, promoCode = null) =>
  request(app).post('/api/payments/create-intent')
    .set('Authorization', 'Bearer ' + buyerToken)
    .send({ items, shippingAddress: SHIPPING, buyerCountry: 'US', promoCode });

const authorize = async (paymentIntentId) => {
  const r = await request(app).post('/api/payments/test-confirm')
    .set('Authorization', 'Bearer ' + buyerToken).send({ paymentIntentId });
  mockIntents.push(paymentIntentId);
  return r;
};

const confirmBatch = (paymentIntentId, items) =>
  request(app).post('/api/payments/confirm-batch')
    .set('Authorization', 'Bearer ' + buyerToken)
    .send({ paymentIntentId, items, shippingAddress: SHIPPING });

const intentState = (paymentIntentId) => global.__mockPaymentIntents[paymentIntentId];

/**
 * One seller, two currencies: €92 is exactly $100 at the configured rate, and
 * $50 stays $50, so a 10% promo is worth $15 and its fair split is $10 / $5 —
 * €9.20 and $5.00 once each line's share is expressed in its own currency.
 */
const mixedCart = async (tag) => {
  const eur = await makeListing(92, 'EUR', `PromoCurrency EUR ${tag}`);
  const usd = await makeListing(50, 'USD', `PromoCurrency USD ${tag}`);
  const items = [
    { listingId: String(eur._id), quantity: 1 },
    { listingId: String(usd._id), quantity: 1 },
  ];
  return { eur, usd, items };
};

const discountsByCurrency = async (paymentIntentId) => {
  const txns = await Transaction.find({ 'paymentBreakdown.paymentIntentId': paymentIntentId }).lean();
  const byCurrency = {};
  for (const t of txns) {
    byCurrency[t.currency || 'USD'] = t.paymentBreakdown.discountAmount;
  }
  return byCurrency;
};

describe('promo and bundle discounts split across currencies by USD value', () => {
  test('a percentage promo lands in each line in that line\'s currency', async () => {
    const promo = await makePromo({
      code: `PCPCT${Date.now() % 1000000}`, discountType: 'percentage',
      discountValue: 10, usageLimit: 5, isActive: true,
    });
    const { items } = await mixedCart('pct');

    const ci = await createIntent(items, promo.code);
    expect(ci.status).toBe(200);
    expect(ci.body.promoDiscount).toBe(15); // 10% of $150, not of the raw 142

    expect((await authorize(ci.body.paymentIntentId)).status).toBe(200);
    const res = await confirmBatch(ci.body.paymentIntentId, items);
    if (res.status !== 201) throw new Error(`confirm failed: ${res.status} ${JSON.stringify(res.body)}`);

    const discounts = await discountsByCurrency(ci.body.paymentIntentId);
    expect(discounts.EUR).toBe(9.2);  // $10 share × 0.92
    expect(discounts.USD).toBe(5);    // $5 share
    // A mixed-currency cart authorizes the undiscounted USD plan (a
    // listing-currency discount cannot be taken off a USD hold), so the
    // capture applies exactly the $15 the buyer earned — no more, no less.
    const state = intentState(ci.body.paymentIntentId);
    expect(state.amount - state.amount_captured).toBe(1500);
  });

  test('a fixed-value promo split follows USD value, not raw numbers', async () => {
    const promo = await makePromo({
      code: `PCFIX${Date.now() % 1000000}`, discountType: 'fixed',
      discountValue: 30, usageLimit: 5, isActive: true,
    });
    const { items } = await mixedCart('fix');

    const ci = await createIntent(items, promo.code);
    expect(ci.status).toBe(200);
    expect(ci.body.promoDiscount).toBe(30);
    expect((await authorize(ci.body.paymentIntentId)).status).toBe(200);
    const res = await confirmBatch(ci.body.paymentIntentId, items);
    if (res.status !== 201) throw new Error(`confirm failed: ${res.status} ${JSON.stringify(res.body)}`);

    const discounts = await discountsByCurrency(ci.body.paymentIntentId);
    // $30 over $100 / $50 → $20 (€18.40) and $10.
    expect(discounts.EUR).toBe(18.4);
    expect(discounts.USD).toBe(10);
  });

  test('the cart bundle preview reports a USD discount, not a mixed sum', async () => {
    // Each test starts from one active rule: a leftover 10% rule would stack.
    await resetBundleRules();
    await request(app).post('/api/offers/bundle')
      .set('Authorization', 'Bearer ' + sellerToken)
      .send({ name: `PromoCurrency preview ${Date.now() % 100000}`, minQuantity: 2, discountPercent: 10 });
    const { items } = await mixedCart('preview');

    const res = await request(app).post('/api/offers/bundle/apply')
      .set('Authorization', 'Bearer ' + buyerToken).send({ items });
    expect(res.status).toBe(200);
    expect(res.body.discounts).toHaveLength(1);
    expect(res.body.discounts[0].discountCurrency).toBe('USD');
    // 10% of $150, and each line still reports its own representative value.
    expect(ROUND(res.body.discounts[0].discountAmount)).toBe(15);
    expect(ROUND(res.body.totalBundleDiscount)).toBe(15);
  });

  test('a bundle discount on mixed currencies is a USD discount too', async () => {
    await resetBundleRules();
    const bundle = await request(app).post('/api/offers/bundle')
      .set('Authorization', 'Bearer ' + sellerToken)
      .send({ name: `PromoCurrency bundle ${Date.now() % 100000}`, minQuantity: 2, discountPercent: 10 });
    expect(bundle.status).toBe(201);

    const { items } = await mixedCart('bundle');
    const ci = await createIntent(items);
    expect(ci.status).toBe(200);
    // 10% of $150 — the raw sum 142 would have paid 14.20.
    expect(ROUND(ci.body.bundleDiscount)).toBe(15);

    expect((await authorize(ci.body.paymentIntentId)).status).toBe(200);
    const res = await confirmBatch(ci.body.paymentIntentId, items);
    if (res.status !== 201) throw new Error(`confirm failed: ${res.status} ${JSON.stringify(res.body)}`);

    const discounts = await discountsByCurrency(ci.body.paymentIntentId);
    expect(discounts.EUR).toBe(9.2);
    expect(discounts.USD).toBe(5);
    const state = intentState(ci.body.paymentIntentId);
    expect(state.amount - state.amount_captured).toBe(1500);
  });
});
