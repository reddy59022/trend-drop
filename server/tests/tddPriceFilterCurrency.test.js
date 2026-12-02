/**
 * Catalog price filters were compared against the raw stored number whatever
 * currency a listing was priced in. A shopper entering "min 100 EUR" therefore
 * matched a 105 USD listing (€96) and missed a 130 EUR one that was worth more
 * than the minimum. Every currency must be matched with its own converted range.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const { priceRangeClauses } = require('../utils/priceFilter');
const { currencies } = require('../config/currencies');

const RUN = `pricefilter_${Date.now()}`;
const ids = { users: [], listings: [] };

let seller;

const makeListing = async (title, price, currency, shipsFrom) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `${title} ${RUN}`,
    description: 'x',
    price,
    currency,
    category: 'Men',
    size: 'M',
    condition: 'Good',
    images: ['https://example.com/a.jpg'],
    status: 'active',
    available: true,
    sold: false,
    quantity: 1,
    shipsFrom,
  });
  ids.listings.push(listing._id);
  return listing;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await User.create({
    name: 'Price Filter Seller', email: `price_filter_${RUN}@test.com`, password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
  });
  ids.users.push(seller._id);
});

afterAll(async () => {
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

describe('priceRangeClauses', () => {
  test('converts the viewer range into every listing currency, outward and on each currency grid', () => {
    const clauses = priceRangeClauses({ minPrice: 100, maxPrice: 200, currency: 'EUR' });
    const byCurrency = Object.fromEntries(clauses.filter((c) => c.currency).map((c) => [c.currency, c.price]));
    // The USD clause also covers legacy documents with no currency field.
    const usdClause = clauses.find((c) => c.$or);
    expect(usdClause.$or).toEqual([
      { currency: 'USD' },
      { currency: { $exists: false } },
      { currency: null },
    ]);

    // 100 EUR = 108.6957 USD (rate 0.92), rounded DOWN so nothing on the edge is lost.
    expect(usdClause.price.$gte).toBeCloseTo(108.69, 2);
    expect(byCurrency.EUR.$gte).toBe(100);
    expect(byCurrency.EUR.$lte).toBe(200);
    // 200 EUR = 217.39 USD = 171.74 GBP (rate 0.79), rounded UP.
    expect(byCurrency.GBP.$lte).toBeCloseTo(Math.ceil((200 / 0.92) * 0.79 * 100) / 100, 2);

    // Zero-decimal currencies must never ask Mongo for a fractional yen/won.
    expect(Number.isInteger(byCurrency.JPY.$gte)).toBe(true);
    expect(Number.isInteger(byCurrency.KRW.$lte)).toBe(true);
    // Three-decimal currencies keep at most three decimals.
    expect(Math.round(byCurrency.KWD.$gte * 1000)).toBeCloseTo(byCurrency.KWD.$gte * 1000, 6);
  });

  test('every configured currency gets a clause', () => {
    const clauses = priceRangeClauses({ minPrice: 10, currency: 'USD' });
    expect(clauses.length).toBe(Object.keys(currencies).length);
    clauses.forEach((c) => expect(c.price.$gte).toBeGreaterThan(0));
  });
});

describe('GET /api/listings price filter in the shopper currency', () => {
  test('a EUR minimum is applied to every listing currency, not to raw numbers', async () => {
    await makeListing('EurMin include usd', 120, 'USD', 'US');   // 120 USD = 110.4 EUR
    await makeListing('EurMin exclude usd', 105, 'USD', 'US');   // 105 USD = 96.6 EUR
    await makeListing('EurMin include eur', 130, 'EUR', 'US');   // 130 EUR
    await makeListing('EurMin exclude jpy', 9000, 'JPY', 'US');  // 9000 JPY = 83.2 EUR

    const res = await request(app).get('/api/listings?minPrice=100&priceCurrency=EUR&limit=50');

    expect(res.status).toBe(200);
    const titles = res.body.listings.map((l) => l.title);
    expect(titles).toContain(`EurMin include usd ${RUN}`);
    expect(titles).toContain(`EurMin include eur ${RUN}`);
    expect(titles).not.toContain(`EurMin exclude usd ${RUN}`);
    expect(titles).not.toContain(`EurMin exclude jpy ${RUN}`);
  });

  test('a EUR maximum admits a USD listing that is cheaper than the cap', async () => {
    await makeListing('EurMax include usd', 105, 'USD', 'US');  // 96.6 EUR <= 100
    await makeListing('EurMax exclude usd', 130, 'USD', 'US');  // 119.6 EUR > 100

    const res = await request(app).get('/api/listings?maxPrice=100&priceCurrency=EUR&limit=50');

    expect(res.status).toBe(200);
    const titles = res.body.listings.map((l) => l.title);
    expect(titles).toContain(`EurMax include usd ${RUN}`);
    expect(titles).not.toContain(`EurMax exclude usd ${RUN}`);
  });

  test('a zero-decimal shopper currency filters correctly too', async () => {
    await makeListing('JpyMax include usd', 100, 'USD', 'US');  // 14950 JPY <= 15000
    await makeListing('JpyMax exclude usd', 101, 'USD', 'US');  // 15099.5 JPY > 15000

    const res = await request(app).get('/api/listings?maxPrice=15000&priceCurrency=JPY&limit=50');

    expect(res.status).toBe(200);
    const titles = res.body.listings.map((l) => l.title);
    expect(titles).toContain(`JpyMax include usd ${RUN}`);
    expect(titles).not.toContain(`JpyMax exclude usd ${RUN}`);
  });
});
