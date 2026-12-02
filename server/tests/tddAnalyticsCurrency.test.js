/**
 * TDD — every analytics figure must say which currency it is in.
 *
 * Aggregates (total revenue, revenue over time, top listings) were already
 * folded to USD, but two row-level surfaces were not:
 *
 *   - `overview.recentActivity[].sellerEarnings` was the sale's raw stored
 *     amount with no currency, while the page rendered it as USD. A ¥14,950
 *     sale (=$100) displayed as $14,950 — a 149x overstatement of a seller's
 *     recent income.
 *   - `GET /api/analytics/sales` returned `amount` in each sale's own currency
 *     with no unit, so any chart summing the series added yen to euros.
 *
 * Contract: money rows carry `currency`, and any field the UI labels as USD is
 * folded to USD from the sale's own currency (never re-derived from a rate the
 * client guesses), with the original amount preserved beside it.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `analyticscurr_${Date.now()}`;
const ids = { users: [], listings: [], txns: [] };

let seller;
let buyer;
let sellerToken;

const mkUser = async (label, country, currency) => {
  const user = await User.create({
    name: `Analytics ${label}`,
    email: `analytics_${label}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country,
    currency,
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  ids.users.push(user._id);
  return user;
};

const mkSale = async (currency, price, sellerEarnings, platformFee) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `Analytics item ${RUN} ${Math.random().toString(36).slice(2, 6)}`,
    description: 'analytics currency fixture',
    price,
    currency,
    category: 'Women',
    condition: 'Good',
    quantity: 5,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'JP',
    weight: 0.5,
  });
  ids.listings.push(listing._id);
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: seller._id,
    quantity: 1,
    itemPrice: price,
    currency,
    status: 'completed',
    paymentBreakdown: { subtotal: price, totalPaid: price, sellerEarnings, platformFee },
  });
  ids.txns.push(txn._id);
  return txn;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await mkUser('seller', 'JP', 'JPY');
  buyer = await mkUser('buyer', 'DE', 'EUR');
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '1d' });

  // ¥14,950 of earnings = $100; €82.80 = $90. Together $190.
  await mkSale('JPY', 14950, 14950, 1196);
  await mkSale('EUR', 92, 82.8, 7.36);
});

afterAll(async () => {
  await Transaction.deleteMany({ _id: { $in: ids.txns } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

const get = (path) => request(app)
  .get(path)
  .set('Authorization', `Bearer ${sellerToken}`);

describe('analytics money is reported in USD with its source currency kept', () => {
  test('overview totals fold each sale into USD', async () => {
    const res = await get('/api/users/me/analytics/overview?period=30d');
    expect(res.status).toBe(200);
    expect(res.body.overview.reportingCurrency).toBe('USD');
    expect(res.body.overview.totalRevenue).toBe(190);
    expect(res.body.overview.totalSales).toBe(2);
    expect(res.body.overview.avgOrderValue).toBe(95);
  });

  test('recent activity rows report USD earnings, not the raw foreign amount', async () => {
    const res = await get('/api/users/me/analytics/overview?period=30d');
    const rows = res.body.overview.recentActivity;
    expect(rows).toHaveLength(2);

    for (const row of rows) {
      expect(row.currency).toBe('USD');
      expect(['JPY', 'EUR']).toContain(row.originalCurrency);
      expect(row.sellerEarnings).toBeGreaterThan(0);
      expect(row.sellerEarnings).toBeLessThan(1000); // never the yen face value
      expect(row.originalSellerEarnings).toBeGreaterThan(0);
    }

    const yenRow = rows.find((r) => r.originalCurrency === 'JPY');
    expect(yenRow.sellerEarnings).toBe(100);
    expect(yenRow.originalSellerEarnings).toBe(14950);

    const eurRow = rows.find((r) => r.originalCurrency === 'EUR');
    expect(eurRow.sellerEarnings).toBe(90);
    expect(eurRow.originalSellerEarnings).toBe(82.8);
  });

  test('the sales series names its currency and exposes a USD amount per point', async () => {
    const res = await get('/api/analytics/sales');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(2);

    for (const row of res.body) {
      expect(['JPY', 'EUR']).toContain(row.currency);
      expect(row.amount).toBeGreaterThan(0);       // the sale's own currency
      expect(row.amountUsd).toBeGreaterThan(0);    // the reporting currency
    }

    const yen = res.body.find((r) => r.currency === 'JPY');
    expect(yen.amount).toBe(14950);
    expect(yen.amountUsd).toBe(100);

    const eur = res.body.find((r) => r.currency === 'EUR');
    expect(eur.amount).toBe(92);
    expect(eur.amountUsd).toBe(100);
  });
});
