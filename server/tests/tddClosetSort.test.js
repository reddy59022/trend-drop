/**
 * The public closet (profile → listings, GET /api/listings/user/:userId) has a
 * sort control offering Newest, Price low/high and "Most Popular". The route
 * only mapped the two price sorts, so choosing "Most Popular" silently returned
 * the newest-first list — the buyer picked a sort and nothing changed.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const US = { fullName: 'T', street1: '1 St', city: 'NYC', state: 'NY', postalCode: '10001', country: 'US' };
const created = { users: [], listings: [] };

const makeUser = async (name, email) => {
  const user = await User.create({
    name, email, password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email', shippingAddress: { ...US },
  });
  created.users.push(user._id);
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makeListing = async (seller, title, likesCount, price) => {
  const listing = await Listing.create({
    title,
    description: 'Closet sort test',
    price,
    currency: 'USD',
    category: 'Men',
    size: 'M',
    condition: 'New with tags',
    images: ['https://example.com/p.jpg'],
    seller: seller._id,
    available: true,
    quantity: 2,
    shipsFrom: 'US',
    likesCount,
  });
  created.listings.push(listing._id);
  return listing;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  await Listing.deleteMany({ _id: { $in: created.listings } });
  await User.deleteMany({ _id: { $in: created.users } });
  await mongoose.connection.close();
});

describe('public closet sorting', () => {
  test('Most Popular orders by likes, not by recency', async () => {
    const seller = await makeUser('ClosetSortSeller', `closet_sort_${Date.now()}@test.com`);
    // Distinct, explicit creation order: the popular listing is created FIRST,
    // so a route that ignores ?sort=popular returns the newer, unliked one.
    await makeListing(seller.user, 'Popular Coat', 25, 100);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await makeListing(seller.user, 'Quiet Coat', 0, 60);

    const res = await request(app).get(`/api/listings/user/${seller.user._id}?sort=popular`);

    expect(res.status).toBe(200);
    expect(res.body.listings.map((l) => l.title)).toEqual(['Popular Coat', 'Quiet Coat']);
  });

  test('Newest still works and price sorts are unaffected', async () => {
    const seller = await makeUser('ClosetSortSeller2', `closet_sort2_${Date.now()}@test.com`);
    await makeListing(seller.user, 'Expensive', 1, 300);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await makeListing(seller.user, 'Cheap', 9, 20);

    const low = await request(app).get(`/api/listings/user/${seller.user._id}?sort=price_low`);
    expect(low.body.listings[0].title).toBe('Cheap');

    const newest = await request(app).get(`/api/listings/user/${seller.user._id}?sort=newest`);
    expect(newest.body.listings[0].title).toBe('Cheap');
  });
});
