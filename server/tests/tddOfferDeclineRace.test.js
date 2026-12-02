/**
 * PATCH /api/offers/:id/decline still read the offer and saved the whole
 * document. A seller with two tabs (or a declined offer while a counter is
 * landing) could have decline's stale copy overwrite a state that another
 * request had already committed — including an accepted offer the buyer was
 * told to purchase, leaving them holding an offer that can no longer be used.
 *
 * Only one transition may win, and only the winner may notify the buyer.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `declrace_${Date.now()}`;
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

describe('accept vs decline on the same offer', () => {
  test('only one transition wins, and the buyer hears about exactly one', async () => {
    const seller = await makeUser('Decline Seller', `decl_seller_${RUN}@test.com`);
    const buyer = await makeUser('Decline Buyer', `decl_buyer_${RUN}@test.com`);

    const listing = await Listing.create({
      title: `Decline ${RUN}`, description: 'x', price: 70, currency: 'USD', category: 'Men',
      size: 'M', condition: 'Good', images: ['https://example.com/a.jpg'], seller: seller.user._id,
      status: 'active', available: true, sold: false, quantity: 1, shipsFrom: 'US',
    });
    ids.listings.push(listing._id);

    const offer = await Offer.create({
      listing: listing._id, buyer: buyer.user._id, seller: seller.user._id, amount: 55, currency: 'USD', status: 'pending',
    });
    ids.offers.push(offer._id);

    const [accepted, declined] = await Promise.all([
      request(app).patch(`/api/offers/${offer._id}/accept`).set('Authorization', `Bearer ${seller.token}`),
      request(app).patch(`/api/offers/${offer._id}/decline`).set('Authorization', `Bearer ${seller.token}`),
    ]);

    const statuses = [accepted.status, declined.status].sort();
    expect(statuses).toEqual([200, 400]);

    const fresh = await Offer.findById(offer._id);
    expect(['accepted', 'declined']).toContain(fresh.status);

    const freshBuyer = await User.findById(buyer.user._id).select('notifications');
    const offerNotes = (freshBuyer.notifications || []).filter((n) => /offer/i.test(n.type || '') || /offer/i.test(n.message || ''));
    expect(offerNotes.length).toBe(1);
    // The buyer is never told "accepted" and then left with a declined offer.
    if (fresh.status === 'declined') expect(fresh.acceptedPrice).toBeUndefined();
  });
});
