/**
 * On a seller-countered offer the buyer can either accept the counter or
 * counter again. Both handlers read the offer, checked status === 'countered'
 * and saved the whole document, so two taps (Accept then Counter, or a
 * double-click) both succeeded: the seller was told the counter was accepted
 * and the offer was left in 'buyer_countered', still carrying acceptedPrice and
 * acceptedUntil from the losing request.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `cntaccept_${Date.now()}`;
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

describe('buyer accept-counter vs buyer-counter', () => {
  test('exactly one of them wins and the stored state matches it', async () => {
    const seller = await makeUser('CntAccept Seller', `ca_seller_${RUN}@test.com`);
    const buyer = await makeUser('CntAccept Buyer', `ca_buyer_${RUN}@test.com`);

    const listing = await Listing.create({
      title: `CntAccept ${RUN}`, description: 'x', price: 100, currency: 'USD', category: 'Men',
      size: 'M', condition: 'Good', images: ['https://example.com/a.jpg'], seller: seller.user._id,
      status: 'active', available: true, sold: false, quantity: 1, shipsFrom: 'US',
    });
    ids.listings.push(listing._id);

    const offer = await Offer.create({
      listing: listing._id, buyer: buyer.user._id, seller: seller.user._id,
      amount: 60, currency: 'USD', status: 'countered', counterAmount: 80, lastCounterBy: 'seller',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    ids.offers.push(offer._id);

    const [accepted, countered] = await Promise.all([
      request(app).patch(`/api/offers/${offer._id}/accept-counter`).set('Authorization', `Bearer ${buyer.token}`),
      request(app).patch(`/api/offers/${offer._id}/buyer-counter`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ counterAmount: 70, message: 'split it' }),
    ]);

    expect([accepted.status, countered.status].sort()).toEqual([200, 400]);

    const fresh = await Offer.findById(offer._id);
    if (fresh.status === 'accepted') {
      expect(fresh.acceptedPrice).toBe(80);
      expect(fresh.lastCounterBy).not.toBe('buyer');
    } else {
      expect(fresh.status).toBe('buyer_countered');
      expect(fresh.counterAmount).toBe(70);
      expect(fresh.acceptedPrice).toBeUndefined();
      expect(fresh.acceptedUntil).toBeUndefined();
    }

    const freshSeller = await User.findById(seller.user._id).select('notifications');
    const offerNotes = (freshSeller.notifications || []).filter((n) => n.type === 'offer');
    expect(offerNotes.length).toBe(1);
  });
});
