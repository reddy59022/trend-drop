/**
 * The catalog learned to order by USD value, but the other price-sorted
 * surfaces still ordered raw numbers: a seller's closet and the followed-seller
 * feed put a €100 (=$108.70) item above a $105 one, and "similar sold listings"
 * ranked a ¥25000 (=$167) sale above a $200 one.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `surface_${Date.now()}`;
const ids = { users: [], listings: [] };

let seller; let buyer; let buyerToken;

const makeUser = async (label, currency) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name: `Surface ${label}`, email: `surface_${label}_${RUN}@test.com`, password: 'password123',
    emailVerified: true, authProvider: 'email', country: 'US', currency,
  });
  ids.users.push(user._id);
  return user;
};

const makeListing = async (overrides) => {
  const listing = await Listing.create({
    seller: seller._id, title: `Surface ${RUN}`, description: 'x', price: 50, currency: 'USD',
    category: 'Women', size: 'M', condition: 'Good', images: ['https://example.com/a.jpg'],
    status: 'active', available: true, sold: false, quantity: 1, shipsFrom: 'US', ...overrides,
  });
  ids.listings.push(listing._id);
  return listing;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await makeUser('Seller', 'USD');
  buyer = await makeUser('Buyer', 'USD');
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '1d' });

  await makeListing({ title: `Closet eur dearer ${RUN}`, price: 100, currency: 'EUR' }); // $108.70
  await makeListing({ title: `Closet usd cheaper ${RUN}`, price: 105, currency: 'USD' }); // $105
});

afterAll(async () => {
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

const titles = (body) => (body.listings || []).map((l) => l.title);

describe('closet price sort uses USD value', () => {
  test('price_low puts the $105 item before the €100 item', async () => {
    const res = await request(app).get(`/api/users/${seller._id}/closet?sort=price_low&limit=50`);

    expect(res.status).toBe(200);
    const order = titles(res.body).filter((t) => t.startsWith('Closet '));
    expect(order).toEqual([`Closet usd cheaper ${RUN}`, `Closet eur dearer ${RUN}`]);
    // Seller cards still populate and the raw price stays in its own currency.
    expect(res.body.listings[0].seller.name).toBe('Surface Seller');
    expect(res.body.listings[0].currency).toBe('USD');
  });

  test('price_high is the exact reverse', async () => {
    const res = await request(app).get(`/api/users/${seller._id}/closet?sort=price_high&limit=50`);

    expect(res.status).toBe(200);
    const order = titles(res.body).filter((t) => t.startsWith('Closet '));
    expect(order).toEqual([`Closet eur dearer ${RUN}`, `Closet usd cheaper ${RUN}`]);
  });
});

describe('followed-seller feed price sort uses USD value', () => {
  test('price_low orders by dollars, not raw numbers', async () => {
    await User.updateOne({ _id: buyer._id }, { $addToSet: { following: seller._id } });

    const res = await request(app)
      .get('/api/users/feed?sort=price_low&limit=50')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(200);
    const order = titles(res.body).filter((t) => t.startsWith('Closet '));
    expect(order).toEqual([`Closet usd cheaper ${RUN}`, `Closet eur dearer ${RUN}`]);
  });
});

describe('similar sold listings rank by USD value', () => {
  test('a ¥25000 sale does not outrank a $200 sale', async () => {
    await makeListing({ title: `Sold usd high ${RUN}`, price: 200, currency: 'USD', sold: true, available: false, status: 'sold' });
    await makeListing({ title: `Sold jpy high ${RUN}`, price: 25000, currency: 'JPY', sold: true, available: false, status: 'sold' }); // $167.22

    const res = await request(app)
      .post('/api/price-suggestions/similar')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ category: 'Women' });

    expect(res.status).toBe(200);
    const order = (res.body.similar || []).map((l) => l.title);
    const usdIndex = order.indexOf(`Sold usd high ${RUN}`);
    const jpyIndex = order.indexOf(`Sold jpy high ${RUN}`);
    expect(usdIndex).toBeGreaterThanOrEqual(0);
    expect(jpyIndex).toBeGreaterThanOrEqual(0);
    expect(usdIndex).toBeLessThan(jpyIndex);
  });
});
