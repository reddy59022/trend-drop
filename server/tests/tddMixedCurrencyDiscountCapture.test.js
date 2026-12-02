/**
 * TDD — a cart whose lines are priced in MORE THAN ONE non-USD currency.
 *
 * create-intent only takes the promo/bundle discount off the authorization
 * when every line is priced in USD; a cart with two different non-USD
 * currencies authorizes the full USD plan and the discount is applied at
 * capture. The per-line split must therefore work for *any* pair of
 * currencies, and each line must receive its share on its own decimal grid
 * (yen has no cents) while the captured amount still equals the authorized
 * amount minus exactly the discount the buyer earned.
 *
 * The mixed non-USD case is the one nothing covered: the allocator's USD split
 * and each currency's rounding have to agree with the capture to the cent, or
 * the buyer is charged a fraction more (or less) than the receipt shows.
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
const Order = require('../models/Order');
const { toUsdCents } = require('../config/currencies');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, SECRET, { expiresIn: '30d' });
const round2 = (n) => Math.round(n * 100) / 100;
const RUN = `mixedcur_${Date.now()}`;

// Sellers ship domestically (this environment has international shipping off)
// but price their listings in their own trading currency: euros and yen.
const DE_ADDRESS = {
  fullName: 'Mixed Seller DE', street1: '9 Euro Way', city: 'Austin',
  state: 'TX', postalCode: '78702', country: 'US', phone: '+15555550121',
};

const JP_ADDRESS = {
  fullName: 'Mixed Seller JP', street1: '11 Yen Way', city: 'Austin',
  state: 'TX', postalCode: '78703', country: 'US', phone: '+15555550122',
};

const BUYER_ADDRESS = {
  fullName: 'Mixed Currency Buyer', street1: '7 Rate Rd', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550137',
};

let buyer;
let buyerToken;
let sellerEu;
let sellerJp;
let sellerEuToken;
let sellerJpToken;

const cleanup = { userIds: [], listingIds: [], promoIds: [] };
const mockIntents = [];

const makeUser = async (name, country, currency, address) => {
  const user = await User.create({
    ...sellerReadyFields({ shippingAddress: { ...address, fullName: name } }),
    name,
    email: `${RUN}_${name.replace(/\s+/g, '_').toLowerCase()}@test.com`,
    password: 'password123',
    emailVerified: true,
    country,
    currency,
    authProvider: 'email',
    shippingAddress: { ...address, fullName: name },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  cleanup.userIds.push(user._id);
  return user;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  sellerEu = await makeUser('Mixed Seller EU', 'US', 'EUR', DE_ADDRESS);
  sellerJp = await makeUser('Mixed Seller JP', 'US', 'JPY', JP_ADDRESS);
  buyer = await makeUser('Mixed Buyer US', 'US', 'USD', BUYER_ADDRESS);
  sellerEuToken = tokenFor(sellerEu._id);
  sellerJpToken = tokenFor(sellerJp._id);
  buyerToken = tokenFor(buyer._id);
});

afterAll(async () => {
  for (const id of mockIntents) {
    if (global.__mockPaymentIntents) delete global.__mockPaymentIntents[id];
  }
  await Order.deleteMany({ buyer: { $in: cleanup.userIds } });
  await Transaction.deleteMany({ buyer: { $in: cleanup.userIds } });
  await BundleRule.deleteMany({ seller: { $in: cleanup.userIds } });
  await Promo.deleteMany({ _id: { $in: cleanup.promoIds } });
  await Listing.deleteMany({ _id: { $in: cleanup.listingIds } });
  await User.deleteMany({ _id: { $in: cleanup.userIds } });
});

const makeListing = async (seller, price, currency, title, shipsFrom) => {
  const listing = await Listing.create({
    seller: seller._id, title: `${title} ${RUN}`, description: 'mixed currency cart',
    price, category: 'Men', condition: 'New with tags', quantity: 5, quantitySold: 0,
    available: true, sold: false, status: 'active', shipsFrom, currency, weight: 1,
  });
  cleanup.listingIds.push(listing._id);
  return listing;
};

const makePromo = async (token, body) => {
  const res = await request(app).post('/api/promos')
    .set('Authorization', `Bearer ${token}`).send(body);
  if (res.status !== 201) throw new Error(`promo create failed: ${res.status} ${JSON.stringify(res.body)}`);
  cleanup.promoIds.push(res.body._id);
  return res.body;
};

const createIntent = (items, promoCode = null) => request(app)
  .post('/api/payments/create-intent')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({ items, shippingAddress: BUYER_ADDRESS, buyerCountry: 'US', promoCode });

const authorize = async (paymentIntentId) => {
  mockIntents.push(paymentIntentId);
  return request(app).post('/api/payments/test-confirm')
    .set('Authorization', `Bearer ${buyerToken}`).send({ paymentIntentId });
};

const confirmBatch = (paymentIntentId, items) => request(app)
  .post('/api/payments/confirm-batch')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({ paymentIntentId, items, shippingAddress: BUYER_ADDRESS });

const intentState = (paymentIntentId) => global.__mockPaymentIntents[paymentIntentId];

const txnsFor = (paymentIntentId) => Transaction
  .find({ 'paymentBreakdown.paymentIntentId': paymentIntentId }).lean();

describe('a cart with two different non-USD currencies', () => {
  test('splits a percentage promo into each currency and captures the discounted total', async () => {
    // Both lots belong to the promo's seller (a promo only discounts its own
    // seller's items), priced in two different non-USD currencies.
    const eur = await makeListing(sellerEu, 92, 'EUR', 'Mixed EUR item', 'US');
    const jpy = await makeListing(sellerEu, 15000, 'JPY', 'Mixed JPY item', 'US');
    const promo = await makePromo(sellerEuToken, {
      code: `MIXPCT${Date.now() % 1000000}`, discountType: 'percentage',
      discountValue: 10, usageLimit: 5, isActive: true,
    });
    const items = [
      { listingId: String(eur._id), quantity: 1 },
      { listingId: String(jpy._id), quantity: 1 },
    ];

    const ci = await createIntent(items, promo.code);
    expect(ci.status).toBe(200);
    // €92 = $100 and ¥15,000 = $100.33, so 10% is $20.03 — not 10% of 15092.
    expect(ci.body.promoDiscount).toBe(20.03);

    expect((await authorize(ci.body.paymentIntentId)).status).toBe(200);
    const authorized = intentState(ci.body.paymentIntentId).amount;

    const res = await confirmBatch(ci.body.paymentIntentId, items);
    if (res.status !== 201) throw new Error(`confirm failed: ${res.status} ${JSON.stringify(res.body)}`);

    const txns = await txnsFor(ci.body.paymentIntentId);
    const byCurrency = Object.fromEntries(txns.map((t) => [t.currency, t]));

    // $10.00 → €9.20, $10.03 → ¥1499 (whole yen, never 1499.49).
    expect(byCurrency.EUR.paymentBreakdown.discountAmount).toBe(9.2);
    expect(byCurrency.JPY.paymentBreakdown.discountAmount).toBe(1499);
    expect(byCurrency.EUR.paymentBreakdown.discountCurrency).toBe('EUR');
    expect(byCurrency.JPY.paymentBreakdown.discountCurrency).toBe('JPY');

    // The receipt's own numbers are net of the discount.
    expect(round2(byCurrency.EUR.paymentBreakdown.subtotal)).toBe(82.8);
    expect(byCurrency.JPY.paymentBreakdown.subtotal).toBe(13501);
    for (const txn of txns) {
      expect(round2(txn.paymentBreakdown.totalPaid)).toBe(round2(
        txn.paymentBreakdown.subtotal
        + txn.paymentBreakdown.shippingCost
        + txn.paymentBreakdown.buyerProtectionFee,
      ));
    }

    // Capture: the buyer is charged the authorized USD plan minus exactly the
    // $20.03 discount the two lines carry.
    // Owner-currency rounding (whole yen) can move the discount by one USD cent;
    // the capture must still equal the receipt sum exactly.
    const state = intentState(ci.body.paymentIntentId);
    expect(Math.abs((authorized - state.amount_captured) - 2003)).toBeLessThanOrEqual(1);
    const capturedFromReceipts = txns.reduce(
      (sum, t) => sum + toUsdCents(t.paymentBreakdown.totalPaid, t.currency), 0,
    );
    expect(capturedFromReceipts).toBe(state.amount_captured);
  });

  test('a seller-scoped promo discounts only that seller\'s line', async () => {
    const jpListing = await makeListing(sellerJp, 15000, 'JPY', 'Scoped JPY item', 'US');
    const euListing = await makeListing(sellerEu, 92, 'EUR', 'Scoped EUR item', 'US');
    const promo = await makePromo(sellerJpToken, {
      code: `MIXSCOPE${Date.now() % 1000000}`, discountType: 'fixed',
      discountValue: 10, usageLimit: 5, isActive: true,
    });
    const items = [
      { listingId: String(jpListing._id), quantity: 1 },
      { listingId: String(euListing._id), quantity: 1 },
    ];

    const ci = await createIntent(items, promo.code);
    expect(ci.status).toBe(200);
    expect(ci.body.promoDiscount).toBe(10);
    expect((await authorize(ci.body.paymentIntentId)).status).toBe(200);

    const res = await confirmBatch(ci.body.paymentIntentId, items);
    if (res.status !== 201) throw new Error(`confirm failed: ${res.status} ${JSON.stringify(res.body)}`);

    const txns = await txnsFor(ci.body.paymentIntentId);
    const byCurrency = Object.fromEntries(txns.map((t) => [t.currency, t]));
    // $10 off the yen lot is ¥1495; the euro lot keeps its full price.
    expect(byCurrency.JPY.paymentBreakdown.discountAmount).toBe(1495);
    expect(byCurrency.EUR.paymentBreakdown.discountAmount).toBe(0);
    expect(round2(byCurrency.EUR.paymentBreakdown.subtotal)).toBe(92);

    const state = intentState(ci.body.paymentIntentId);
    expect(state.amount - state.amount_captured).toBe(1000);
  });

  test('a bundle discount crosses a seller\'s euro and yen lines by USD value', async () => {
    await BundleRule.deleteMany({ seller: sellerEu._id });
    const bundle = await request(app).post('/api/offers/bundle')
      .set('Authorization', `Bearer ${sellerEuToken}`)
      .send({ name: `Mixed bundle ${Date.now() % 100000}`, minQuantity: 2, discountPercent: 10 });
    expect(bundle.status).toBe(201);

    const eur = await makeListing(sellerEu, 92, 'EUR', 'Bundle EUR item', 'US');
    const jpy = await makeListing(sellerEu, 15000, 'JPY', 'Bundle JPY item', 'US');
    const items = [
      { listingId: String(eur._id), quantity: 1 },
      { listingId: String(jpy._id), quantity: 1 },
    ];

    const ci = await createIntent(items);
    expect(ci.status).toBe(200);
    expect(round2(ci.body.bundleDiscount)).toBe(20.03);
    const authorized = intentState(ci.body.paymentIntentId)?.amount;
    expect((await authorize(ci.body.paymentIntentId)).status).toBe(200);

    const res = await confirmBatch(ci.body.paymentIntentId, items);
    if (res.status !== 201) throw new Error(`confirm failed: ${res.status} ${JSON.stringify(res.body)}`);

    const txns = await txnsFor(ci.body.paymentIntentId);
    const byCurrency = Object.fromEntries(txns.map((t) => [t.currency, t]));
    expect(byCurrency.EUR.paymentBreakdown.discountAmount).toBe(9.2);
    expect(byCurrency.JPY.paymentBreakdown.discountAmount).toBe(1499);

    const state = intentState(ci.body.paymentIntentId);
    expect(Math.abs(((authorized || state.amount) - state.amount_captured) - 2003)).toBeLessThanOrEqual(1);
    const capturedFromReceipts = txns.reduce(
      (sum, t) => sum + toUsdCents(t.paymentBreakdown.totalPaid, t.currency), 0,
    );
    expect(capturedFromReceipts).toBe(state.amount_captured);
    await BundleRule.deleteMany({ seller: sellerEu._id });
  });
});
