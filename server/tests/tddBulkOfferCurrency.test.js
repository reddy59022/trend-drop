/**
 * A bulk "offer to likers" is priced in the listing's own currency, but the
 * notification told every liker a bare dollar amount. A €100 listing with a
 * €25 fixed discount notified buyers that they were getting "$25 off", so the
 * shopper could not tell which currency the discount was in — and on a USD
 * listing it was right only by accident.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const US = { fullName: 'T', street1: '1 St', city: 'NYC', state: 'NY', postalCode: '10001', country: 'US' };

const created = { users: [], listings: [], offers: [] };

const makeUser = async (name, email) => {
  const user = await User.create({
    name,
    email,
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    shippingAddress: { ...US },
  });
  created.users.push(user._id);
  const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
  return { user, token };
};

const makeListing = async (seller, price, currency) => {
  const listing = await Listing.create({
    title: `Bulk currency ${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    description: 'Bulk offer currency test',
    price,
    currency,
    category: 'Men',
    size: 'M',
    condition: 'New with tags',
    images: ['https://example.com/p.jpg'],
    seller: seller._id,
    available: true,
    quantity: 3,
    shipsFrom: 'US',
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
  await Offer.deleteMany({ listing: { $in: created.listings } });
  await Listing.deleteMany({ _id: { $in: created.listings } });
  await User.deleteMany({ _id: { $in: created.users } });
  await mongoose.connection.close();
});

describe('bulk offer notifications name the listing currency', () => {
  test('a fixed discount in a euro listing is not described as dollars', async () => {
    const seller = await makeUser('BulkEuroSeller', `bulk_euro_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('BulkEuroBuyer', `bulk_euro_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100, 'EUR');
    await Listing.updateOne({ _id: listing._id }, { $addToSet: { likes: buyer.user._id } });

    const res = await request(app)
      .post('/api/offers/to-likers')
      .set('Authorization', 'Bearer ' + seller.token)
      .send({ listingId: listing._id.toString(), discountType: 'fixed', discountValue: 25 });

    expect(res.status).toBe(201);

    const reloaded = await User.findById(buyer.user._id);
    const notification = (reloaded.notifications || []).find((n) => n.type === 'offer');
    expect(notification).toBeTruthy();
    expect(notification.message).toContain('EUR 25');
    expect(notification.message).not.toContain('$25');
  });

  test('a percentage discount still reads as a percentage', async () => {
    const seller = await makeUser('BulkPctSeller', `bulk_pct_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('BulkPctBuyer', `bulk_pct_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 80, 'GBP');
    await Listing.updateOne({ _id: listing._id }, { $addToSet: { likes: buyer.user._id } });

    const res = await request(app)
      .post('/api/offers/to-likers')
      .set('Authorization', 'Bearer ' + seller.token)
      .send({ listingId: listing._id.toString(), discountType: 'percentage', discountValue: 20 });

    expect(res.status).toBe(201);
    const reloaded = await User.findById(buyer.user._id);
    const notification = (reloaded.notifications || []).find((n) => n.type === 'offer');
    expect(notification.message).toContain('20% off');
  });
});
