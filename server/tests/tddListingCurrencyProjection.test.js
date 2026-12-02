/**
 * Every card converts a listing price from the listing's own currency into the
 * shopper's preferred currency, and falls back to USD when the payload has no
 * currency. The catalog projection (and the collection/recently-viewed ones)
 * left `currency` out, so a EUR 130 coat was shown as "$130" to a dollar
 * shopper instead of $141.30, and listings in every other currency were
 * mislabelled the same way.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Collection = require('../models/Collection');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `projection_${Date.now()}`;
const ids = { users: [], listings: [], collections: [] };

let seller; let buyer; let token; let eurListing;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await User.create({
    name: 'Proj Seller', email: `proj_seller_${RUN}@test.com`, password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
  });
  buyer = await User.create({
    name: 'Proj Buyer', email: `proj_buyer_${RUN}@test.com`, password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
  });
  ids.users.push(seller._id, buyer._id);
  token = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '1d' });

  eurListing = await Listing.create({
    seller: seller._id, title: `Proj EUR coat ${RUN}`, description: 'x',
    price: 130, currency: 'EUR', category: 'Women', size: 'M', condition: 'Good',
    images: ['https://example.com/a.jpg'], status: 'active', available: true,
    sold: false, quantity: 1, shipsFrom: 'US',
  });
  ids.listings.push(eurListing._id);
});

afterAll(async () => {
  await Collection.deleteMany({ _id: { $in: ids.collections } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

describe('listing payloads carry their currency', () => {
  test('the catalog list reports the currency each price is in', async () => {
    const res = await request(app).get('/api/listings?limit=50');

    expect(res.status).toBe(200);
    const found = res.body.listings.find((l) => l.title === `Proj EUR coat ${RUN}`);
    expect(found).toBeDefined();
    expect(found.currency).toBe('EUR');
  });

  test('a collection reports the currency of each listing it contains', async () => {
    const collection = await Collection.create({
      name: `Proj collection ${RUN}`,
      seller: seller._id,
      listings: [eurListing._id],
    });
    ids.collections.push(collection._id);

    const res = await request(app).get(`/api/collections/${collection._id}`);

    expect(res.status).toBe(200);
    const listing = (res.body.collection?.listings || res.body.listings || []).find(
      (l) => String(l._id) === String(eurListing._id),
    );
    expect(listing).toBeDefined();
    expect(listing.currency).toBe('EUR');
  });

  test('recently viewed keeps the currency for the price it returns', async () => {
    await request(app).post(`/api/recently-viewed/${eurListing._id}`).set('Authorization', `Bearer ${token}`);

    const res = await request(app).get('/api/recently-viewed').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const items = res.body.listings || res.body.items || res.body;
    const entry = (Array.isArray(items) ? items : []).find(
      (i) => String(i._id || i.listingId?._id || i.listingId) === String(eurListing._id),
    );
    expect(entry).toBeDefined();
    expect(entry.currency).toBe('EUR');
  });
});
