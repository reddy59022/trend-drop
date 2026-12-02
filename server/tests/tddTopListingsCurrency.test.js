/**
 * TDD — "Top Performing Listings" revenue ranking is USD value, not raw sums.
 *
 * Analytics aggregates are reported in USD (the dashboard's total revenue and
 * the revenue-over-time series already convert per transaction), but the
 * top-listings route summed `paymentBreakdown.sellerEarnings` across every
 * transaction and sorted the raw number. A €92 sale (=$100) therefore ranked
 * BELOW a $95 sale and reported $92 of revenue, so the seller's best listing
 * was the wrong one and the figure beside it was in no currency at all.
 *
 * RED before the fix: the €92 listing ranks second and its revenue is 92.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `toplist_${Date.now()}`;
const ids = { users: [], listings: [], transactions: [] };

let seller;
let buyer;
let token;

const makeUser = async (label, country, currency) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name: `Top list ${label}`,
    email: `top_list_${label}_${RUN}@test.com`,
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

const makeListing = async (title, price, currency) => {
  const listing = await Listing.create({
    seller: seller._id, title: `${title} ${RUN}`, description: 'top list', price, currency,
    category: 'Women', condition: 'Good', images: ['https://example.com/a.jpg'],
    status: 'active', available: true, sold: false, quantity: 1, shipsFrom: 'DE',
  });
  ids.listings.push(listing._id);
  return listing;
};

const makeSale = async (listing, earnings) => {
  const txn = await Transaction.create({
    listing: listing._id, buyer: buyer._id, seller: seller._id,
    itemPrice: earnings, currency: listing.currency, status: 'completed',
    paymentBreakdown: { subtotal: earnings, totalPaid: earnings, sellerEarnings: earnings },
  });
  ids.transactions.push(txn._id);
  return txn;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await makeUser('Seller', 'DE', 'EUR');
  buyer = await makeUser('Buyer', 'DE', 'EUR');
  token = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '1d' });
});

afterAll(async () => {
  await Transaction.deleteMany({ _id: { $in: ids.transactions } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('top listings rank by USD value', () => {
  test('a €92 (=$100) sale outranks a $95 sale and both report USD revenue', async () => {
    const eurListing = await makeListing('Top euro', 92, 'EUR');
    const usdListing = await makeListing('Top dollar', 95, 'USD');
    await makeSale(eurListing, 92);
    await makeSale(usdListing, 95);

    const res = await request(app)
      .get('/api/users/me/analytics/top-listings?period=30d')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.reportingCurrency).toBe('USD');

    const top = res.body.topListings;
    expect(top).toHaveLength(2);
    expect(top[0].listing.currency).toBe('EUR');
    expect(top[0].revenue).toBe(100); // 92 / 0.92
    expect(top[1].listing.currency).toBe('USD');
    expect(top[1].revenue).toBe(95);
  });

  test('a JPY sale is worth its dollar value, not its face number', async () => {
    await Transaction.deleteMany({ _id: { $in: ids.transactions } });
    ids.transactions = [];
    const jpyListing = await makeListing('Top yen', 14950, 'JPY');
    const usdListing = await makeListing('Top dollar small', 60, 'USD');
    await makeSale(jpyListing, 14950); // ¥14950 = $100
    await makeSale(usdListing, 60);

    const res = await request(app)
      .get('/api/users/me/analytics/top-listings?period=30d')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const top = res.body.topListings;
    expect(top).toHaveLength(2);
    // ¥14950 must not outrank $60 merely because 14950 > 60 … nor rank by it.
    expect(top[0].listing.currency).toBe('JPY');
    expect(Math.round(top[0].revenue)).toBe(100);
    expect(top[1].revenue).toBe(60);
  });
});
