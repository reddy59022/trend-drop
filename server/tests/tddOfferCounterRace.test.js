/**
 * PATCH /api/offers/:id/counter (seller) saved the whole offer document, so a
 * counter that overlapped an accept could resurrect itself: the buyer was told
 * the offer was accepted, then the counter's stale copy landed and the offer
 * sat in 'countered' with an accepted price that the purchase flow no longer
 * honours. Only one transition may win.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `countrace_${Date.now()}`;
const ids = { users: [], listings: [], offers: [] };

const makeUser = async (name, email) => {
  const user = await User.create({
    name, email, password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email',
  });
  ids.users.push(user._id);
  return { user, token: jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' }) };
};

let originalSave;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  originalSave = Offer.prototype.save;
  Offer.prototype.save = async function delayedSave(...args) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return originalSave.apply(this, args);
  };
});

afterAll(async () => {
  Offer.prototype.save = originalSave;
  await Offer.deleteMany({ _id: { $in: ids.offers } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

describe('accept vs counter on the same offer', () => {
  test('exactly one transition wins and the stored state matches it', async () => {
    const seller = await makeUser('Counter Seller', `cnt_seller_${RUN}@test.com`);
    const buyer = await makeUser('Counter Buyer', `cnt_buyer_${RUN}@test.com`);

    const listing = await Listing.create({
      title: `Counter ${RUN}`, description: 'x', price: 100, currency: 'USD', category: 'Men',
      size: 'M', condition: 'Good', images: ['https://example.com/a.jpg'], seller: seller.user._id,
      status: 'active', available: true, sold: false, quantity: 1, shipsFrom: 'US',
    });
    ids.listings.push(listing._id);

    const offer = await Offer.create({
      listing: listing._id, buyer: buyer.user._id, seller: seller.user._id,
      amount: 60, currency: 'USD', status: 'pending',
    });
    ids.offers.push(offer._id);

    const [accepted, countered] = await Promise.all([
      request(app).patch(`/api/offers/${offer._id}/accept`).set('Authorization', `Bearer ${seller.token}`),
      request(app).patch(`/api/offers/${offer._id}/counter`)
        .set('Authorization', `Bearer ${seller.token}`)
        .send({ counterAmount: 85, message: 'closer' }),
    ]);

    expect([accepted.status, countered.status].sort()).toEqual([200, 400]);

    const fresh = await Offer.findById(offer._id);
    if (fresh.status === 'accepted') {
      expect(fresh.acceptedPrice).toBe(60);
      expect(fresh.counterAmount).toBeUndefined();
    } else {
      expect(fresh.status).toBe('countered');
      expect(fresh.acceptedPrice).toBeUndefined();
      expect(fresh.counterAmount).toBe(85);
    }
  });
});
