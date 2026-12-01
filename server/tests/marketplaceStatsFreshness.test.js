/**
 * Home tiles must not outlive a catalog change.
 *
 * GET /listings/marketplace-stats is cached briefly because every home visit
 * asks for it. But the cache was only time-based: a seller who published (or
 * paused, or sold) an item kept seeing the old count for up to five minutes, so
 * a category tile could advertise "5 items" while the category listed 6. The
 * cache now has to be dropped whenever a listing is written.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const api = request(app);
const User = require('../models/User');
const Listing = require('../models/Listing');
const { sellerReadyFields } = require('./support/sellerReady');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';

let seller;
let token;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await User.create({
    ...sellerReadyFields(),
    name: 'Fresh Stats Seller',
    email: `fresh_stats_${Date.now()}@test.com`,
    password: 'password123',
    emailVerified: true,
    country: 'US',
    currency: 'USD',
  });
  token = jwt.sign({ id: seller._id }, JWT_SECRET, { expiresIn: '30d' });
});

afterAll(async () => {
  await Listing.deleteMany({ seller: seller._id });
  await User.deleteOne({ _id: seller._id });
});

it('counts a listing published a moment ago instead of a cached total', async () => {
  const first = await api.get('/api/listings/marketplace-stats');
  expect(first.status).toBe(200);
  const before = first.body.totalListings;

  const created = await api.post('/api/listings')
    .set('Authorization', `Bearer ${token}`)
    .field('title', 'Freshly Published Jacket')
    .field('description', 'Listed a second ago')
    .field('price', '45')
    .field('category', 'Women')
    .field('condition', 'Good')
    .field('shipsFrom', 'US');
  expect(created.status).toBe(201);

  const second = await api.get('/api/listings/marketplace-stats');
  expect(second.body.totalListings).toBe(before + 1);

  const women = second.body.categories.find((c) => c.name === 'Women');
  const firstWomen = first.body.categories.find((c) => c.name === 'Women');
  expect(women.count).toBe((firstWomen ? firstWomen.count : 0) + 1);
});

it('counts a deleted listing out the moment it is removed', async () => {
  const start = (await api.get('/api/listings/marketplace-stats')).body.totalListings;

  const created = await api.post('/api/listings')
    .set('Authorization', `Bearer ${token}`)
    .field('title', 'Freshly Deleted Jacket')
    .field('description', 'Removed a second later')
    .field('price', '35')
    .field('category', 'Women')
    .field('condition', 'Good')
    .field('shipsFrom', 'US');
  expect(created.status).toBe(201);
  const id = created.body.listing?._id || created.body._id || created.body.listingId;

  const afterCreate = await api.get('/api/listings/marketplace-stats');
  expect(afterCreate.body.totalListings).toBe(start + 1);

  const removed = await api.delete(`/api/listings/${id}`).set('Authorization', `Bearer ${token}`);
  expect(removed.status).toBe(200);

  // A seller who deletes a listing must see the tile drop immediately; this hit
  // the cache because document deleteOne was not covered by the write hooks.
  const afterDelete = await api.get('/api/listings/marketplace-stats');
  expect(afterDelete.body.totalListings).toBe(start);
});
