/**
 * TDD — the auction list must be orderable and filterable by price across
 * currencies, not only by end time.
 *
 * Auctions are denominated in their listing's currency, so ranking by the raw
 * stored number would put a €50 lot (=$54) above a $60 one and hide a ¥15,000
 * lot (=$100) behind both. The contract: price sorts and min/max filters use the
 * USD value of the effective price (the highest bid when there is one, the
 * listing's starting price otherwise), and the response reports USD plus each
 * auction's own USD value.
 *
 * RED before the fix: `sort` and `minPrice`/`maxPrice` are ignored entirely —
 * the endpoint always orders by endTime ascending.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Auction = require('../models/Auction');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `auctionsort_${Date.now()}`;
const ids = { users: [], listings: [], auctions: [] };

let seller;
let sellerToken;

const mkUser = async (label) => {
  const user = await User.create({
    name: `Auction sort ${label}`,
    email: `auction_sort_${label}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'DE',
    currency: 'EUR',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'EUR' },
  });
  ids.users.push(user._id);
  return user;
};

const seedAuction = async ({ currency, price, currentBid = 0, endOffsetHours }) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `Auction ${currency} ${price} ${Math.random().toString(36).slice(2, 6)}`,
    description: 'auction sort fixture',
    price,
    currency,
    category: 'Men',
    condition: 'Good',
    quantity: 1,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'DE',
    weight: 0.5,
  });
  ids.listings.push(listing._id);
  const auction = await Auction.create({
    listing: listing._id,
    seller: seller._id,
    startTime: new Date(Date.now() - 3600 * 1000),
    endTime: new Date(Date.now() + endOffsetHours * 3600 * 1000),
    currency,
    currentBid,
    minBidIncrement: currency === 'JPY' ? 100 : 1,
    status: 'active',
  });
  ids.auctions.push(auction._id);
  return auction;
};

const list = (query) => request(app)
  .get(`/api/auctions?status=active&${query}`)
  .set('Authorization', `Bearer ${sellerToken}`);

const codesOf = (res) => res.body.auctions.map((a) => a.currency);

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await mkUser('seller');
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '1d' });

  // $54.35 (€50), $60, $100.33 (¥15,000) — raw numbers sort in the wrong order.
  await seedAuction({ currency: 'EUR', price: 50, endOffsetHours: 30 });
  await seedAuction({ currency: 'USD', price: 60, endOffsetHours: 10 });
  await seedAuction({ currency: 'JPY', price: 15000, endOffsetHours: 20 });
});

afterAll(async () => {
  await Auction.deleteMany({ _id: { $in: ids.auctions } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('auction list sorting and price filtering are currency-correct', () => {
  test('default order is still the soonest ending auction', async () => {
    const res = await list('sort=ending');
    expect(res.status).toBe(200);
    expect(codesOf(res)).toEqual(['USD', 'JPY', 'EUR']); // 10h, 20h, 30h
  });

  test('price_asc ranks by USD value, not the raw stored number', async () => {
    const res = await list('sort=price_asc');
    expect(res.body.reportingCurrency).toBe('USD');
    expect(codesOf(res)).toEqual(['EUR', 'USD', 'JPY']);
    const usdValues = res.body.auctions.map((a) => a.priceUsd);
    expect(usdValues).toEqual([54.35, 60, 100.33]);
  });

  test('price_desc ranks by USD value in reverse', async () => {
    const res = await list('sort=price_desc');
    expect(codesOf(res)).toEqual(['JPY', 'USD', 'EUR']);
  });

  test('a current bid outranks the starting price for sorting', async () => {
    // A yen lot with a ¥30,000 (= $200.67) bid must lead price_desc even though
    // its starting price is the lowest of the set.
    const bidAuction = await seedAuction({ currency: 'JPY', price: 1000, currentBid: 30000, endOffsetHours: 5 });
    const res = await list('sort=price_desc');
    expect(res.body.auctions[0]._id).toBe(String(bidAuction._id));
    expect(res.body.auctions[0].priceUsd).toBe(200.67);

    await Auction.deleteMany({ _id: bidAuction._id });
    await Listing.deleteMany({ _id: bidAuction.listing });
  });

  test('minPrice and maxPrice filter on the USD value', async () => {
    const res = await list('minPrice=55&maxPrice=105&sort=price_asc');
    expect(codesOf(res)).toEqual(['USD', 'JPY']);
  });

  test('an unknown sort falls back to soonest ending instead of erroring', async () => {
    const res = await list('sort=cheapest');
    expect(res.status).toBe(200);
    expect(codesOf(res)).toEqual(['USD', 'JPY', 'EUR']);
  });

  test('a negative or malformed price filter is ignored', async () => {
    const negative = await list('minPrice=-10');
    expect(negative.body.auctions).toHaveLength(3);
    const malformed = await list('maxPrice=abc');
    expect(malformed.body.auctions).toHaveLength(3);
  });
});
