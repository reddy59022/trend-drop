/**
 * "Sort by price" ordered the raw stored numbers, so a €100 (=$108.70) listing
 * sorted below a $105 one because 100 < 105, even though it costs more. Price
 * order must follow the USD value of each listing.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');

const RUN = `pricesort_${Date.now()}`;
const ids = { users: [], listings: [] };
let seller;

const makeListing = async (title, price, currency) => {
  const listing = await Listing.create({
    seller: seller._id, title: `${title} ${RUN}`, description: 'x', price, currency,
    category: 'Men', size: 'M', condition: 'Good', images: ['https://example.com/a.jpg'],
    status: 'active', available: true, sold: false, quantity: 1, shipsFrom: 'US',
  });
  ids.listings.push(listing._id);
  return listing;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await User.create({
    name: 'Sort Seller', email: `sort_seller_${RUN}@test.com`, password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
  });
  ids.users.push(seller._id);
  await makeListing('Sort cheap usd', 20, 'USD');
  await makeListing('Sort dearer eur', 100, 'EUR');   // $108.70
  await makeListing('Sort middle usd', 105, 'USD');   // $105
});

afterAll(async () => {
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

const titles = (body) => body.listings.map((l) => l.title.replace(` ${RUN}`, ''));

describe('price sorting follows the USD value', () => {
  test('price_low puts the cheaper item first in dollar terms', async () => {
    const res = await request(app).get('/api/listings?sort=price_low&limit=50');

    expect(res.status).toBe(200);
    const order = titles(res.body).filter((t) => t.startsWith('Sort '));
    expect(order).toEqual(['Sort cheap usd', 'Sort middle usd', 'Sort dearer eur']);
  });

  test('price_high is the exact reverse', async () => {
    const res = await request(app).get('/api/listings?sort=price_high&limit=50');

    expect(res.status).toBe(200);
    const order = titles(res.body).filter((t) => t.startsWith('Sort '));
    expect(order).toEqual(['Sort dearer eur', 'Sort middle usd', 'Sort cheap usd']);
  });

  test('sorted pages still carry the seller card fields', async () => {
    const res = await request(app).get('/api/listings?sort=price_low&limit=1');

    expect(res.status).toBe(200);
    expect(res.body.listings).toHaveLength(1);
    const [first] = res.body.listings;
    expect(first.seller).toBeTruthy();
    expect(first.seller.name).toBe('Sort Seller');
    expect(first.currency).toBe('USD');
    expect(first.description).toBeUndefined();
  });
});
