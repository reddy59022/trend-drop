/**
 * TDD — loyalty points must be worth the same in every market.
 *
 * Points are earned at 1 per USD of the PAID item subtotal and redeemed at 100
 * per USD. Two currency assumptions broke that outside the US:
 *
 *   1. Redeem credited `points / 100` units of the ACCOUNT currency: 1,000
 *      points (=$10) became €10 — every euro member was overpaid ~8.7% of the
 *      value the points earned (and a yen member underpaid). The credit must be
 *      the USD value converted into the account currency, rounded onto that
 *      currency's own decimal grid.
 *   2. A partial refund reversed the WHOLE award, so a $40 refund on a $100
 *      sale took back all the points (buyer loss) while the seller kept the
 *      platform's share of the refunded money. Reversal must be proportional in
 *      the sale's currency.
 *
 * Awarding stays on the discounted line subtotal — the money actually charged —
 * so no points are minted on a promo discount.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const LoyaltyProgram = require('../models/LoyaltyProgram');
const { awardPurchasePoints, reversePurchasePoints } = require('../services/loyaltyAwards');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `loyaltycurr_${Date.now()}`;
const created = { users: [], listings: [], transactions: [] };

const mkUser = async (label, currency) => {
  const user = await User.create({
    name: `Loyalty ${label}`,
    email: `loyalty_${label}_${RUN}@test.com`,
    password: 'password123',
    country: currency === 'JPY' ? 'JP' : currency === 'EUR' ? 'DE' : 'US',
    currency,
    emailVerified: true,
    authProvider: 'email',
    shippingAddress: {
      fullName: label, street1: '1 Main St', city: 'Town', state: 'ST',
      postalCode: '10000', country: currency === 'JPY' ? 'JP' : currency === 'EUR' ? 'DE' : 'US',
      phone: '+10000000000',
    },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  created.users.push(user._id);
  return user;
};

const mkSale = async ({ buyer, currency, itemPrice, subtotal, originalSubtotal }) => {
  const listing = await Listing.create({
    seller: buyer._id, title: `Loyalty sale ${RUN} ${Math.random().toString(36).slice(2, 7)}`,
    description: 'loyalty currency fixture', price: itemPrice, currency,
    category: 'Women', condition: 'New with tags', quantity: 5,
    available: true, sold: false, status: 'active', shipsFrom: 'US', weight: 0.5,
  });
  created.listings.push(listing._id);
  const txn = await Transaction.create({
    listing: listing._id, buyer: buyer._id, seller: buyer._id,
    quantity: 1, itemPrice, currency, status: 'paid',
    paymentBreakdown: {
      subtotal, ...(originalSubtotal != null ? { originalSubtotal } : {}),
      totalPaid: subtotal, sellerEarnings: subtotal * 0.9,
    },
  });
  created.transactions.push(txn._id);
  return txn;
};

const pointsOf = async (userId) => {
  const ledger = await LoyaltyProgram.findOne({ user: userId });
  return ledger ? ledger.points : 0;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  await LoyaltyProgram.deleteMany({ user: { $in: created.users } });
  await Transaction.deleteMany({ _id: { $in: created.transactions } });
  await Listing.deleteMany({ _id: { $in: created.listings } });
  await User.deleteMany({ _id: { $in: created.users } });
});

describe('loyalty earning is USD-normalised', () => {
  test('earns on the discounted euro subtotal, never the pre-promo price', async () => {
    const buyer = await mkUser('eur earn', 'EUR');
    // €92 paid after the promo, €100 before it: 92 / 0.92 = $100 -> 100 points.
    const txn = await mkSale({ buyer, currency: 'EUR', itemPrice: 92, subtotal: 92, originalSubtotal: 100 });

    const award = await awardPurchasePoints(txn);
    expect(award.awarded).toBe(true);
    expect(award.points).toBe(100);
    expect(await pointsOf(buyer._id)).toBe(100);
    // Retried settlement cannot double-award the same sale.
    expect((await awardPurchasePoints(txn)).reason).toBe('already_awarded');
    expect(await pointsOf(buyer._id)).toBe(100);
  });

  test('a yen sale earns dollars of value, not yen', async () => {
    const buyer = await mkUser('jpy earn', 'JPY');
    const txn = await mkSale({ buyer, currency: 'JPY', itemPrice: 14950, subtotal: 14950 });

    const award = await awardPurchasePoints(txn);
    expect(award.points).toBe(100); // ¥14,950 / 149.5 = $100
    expect(await pointsOf(buyer._id)).toBe(100);
  });
});

describe('loyalty redemption converts into the account currency', () => {
  test('1,000 points credit $10 worth of euros, not 10 euros', async () => {
    const user = await mkUser('eur redeem', 'EUR');
    await LoyaltyProgram.create({ user: user._id, points: 1000, tier: 'Silver' });
    const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '1d' });

    const res = await request(app)
      .post('/api/loyalty/redeem')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 1000 });

    expect(res.status).toBe(200);
    expect(res.body.creditUsd).toBe(10);
    expect(res.body.credit).toBe(9.2); // $10 * 0.92
    expect(res.body.currency).toBe('EUR');

    const after = await User.findById(user._id);
    expect(after.balance.available).toBe(9.2);
    expect(await pointsOf(user._id)).toBe(0);
  });

  test('a yen redemption is a whole number of yen', async () => {
    const user = await mkUser('jpy redeem', 'JPY');
    await LoyaltyProgram.create({ user: user._id, points: 1000, tier: 'Silver' });
    const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '1d' });

    const res = await request(app)
      .post('/api/loyalty/redeem')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 1000 });

    expect(res.status).toBe(200);
    expect(res.body.credit).toBe(1495); // $10 * 149.5, no fractional yen
    expect(Number.isInteger(res.body.credit)).toBe(true);
    const after = await User.findById(user._id);
    expect(after.balance.available).toBe(1495);
  });

  test('a USD redemption is unchanged', async () => {
    const user = await mkUser('usd redeem', 'USD');
    await LoyaltyProgram.create({ user: user._id, points: 250, tier: 'Silver' });
    const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '1d' });

    const res = await request(app)
      .post('/api/loyalty/redeem')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 250 });

    expect(res.status).toBe(200);
    expect(res.body.credit).toBe(2.5);
    expect(await pointsOf(user._id)).toBe(0);
  });
});

describe('loyalty reversal follows a partial refund', () => {
  test('a 40% euro refund takes back 40% of the points, once', async () => {
    const buyer = await mkUser('eur refund', 'EUR');
    const txn = await mkSale({ buyer, currency: 'EUR', itemPrice: 92, subtotal: 92 });
    expect((await awardPurchasePoints(txn)).points).toBe(100);

    const first = await reversePurchasePoints(txn, { refundAmount: 36.8 }); // 40% of €92
    expect(first.reversed).toBe(true);
    expect(first.amount).toBe(40);
    expect(await pointsOf(buyer._id)).toBe(60);

    // The same provider event delivered again must not reverse another 40.
    expect((await reversePurchasePoints(txn, { refundAmount: 36.8 })).reason).toBe('already_reversed');
    expect(await pointsOf(buyer._id)).toBe(60);

    // A later full refund tops the reversal up to the whole award.
    const rest = await reversePurchasePoints(txn, { refundAmount: 92 });
    expect(rest.reversed).toBe(true);
    expect(rest.amount).toBe(60);
    expect(await pointsOf(buyer._id)).toBe(0);
  });

  test('a full refund without an amount still reverses the whole award', async () => {
    const buyer = await mkUser('full refund', 'USD');
    const txn = await mkSale({ buyer, currency: 'USD', itemPrice: 80, subtotal: 80 });
    expect((await awardPurchasePoints(txn)).points).toBe(80);

    const reversal = await reversePurchasePoints(txn);
    expect(reversal.amount).toBe(80);
    expect(await pointsOf(buyer._id)).toBe(0);
  });

  test('a refund larger than the sale never reverses more than earned', async () => {
    const buyer = await mkUser('over refund', 'USD');
    const txn = await mkSale({ buyer, currency: 'USD', itemPrice: 50, subtotal: 50 });
    expect((await awardPurchasePoints(txn)).points).toBe(50);

    const reversal = await reversePurchasePoints(txn, { refundAmount: 500 });
    expect(reversal.amount).toBe(50);
    expect(await pointsOf(buyer._id)).toBe(0);
    expect((await reversePurchasePoints(txn, { refundAmount: 500 })).reason).toBe('already_reversed');
  });
});
