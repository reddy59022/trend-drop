/**
 * PATCH /api/offers/:id/accept (and its /seller-accept twin) read the offer,
 * check status === 'pending', then save(). Two clicks that overlap both pass
 * the check and both succeed — the buyer gets two "offer accepted"
 * notifications, and the second save can also clobber a concurrent buyer
 * counter or seller decline with its stale copy of the document.
 *
 * This test forces the interleaving deterministically by delaying every Offer
 * save, so both requests read 'pending' before either commits.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `acceptrace_${Date.now()}`;
const US = { fullName: 'T', street1: '1 St', city: 'NYC', state: 'NY', postalCode: '10001', country: 'US' };
const ids = { users: [], listings: [], offers: [] };

const makeUser = async (name, email) => {
  const user = await User.create({
    name, email, password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email', shippingAddress: { ...US },
  });
  ids.users.push(user._id);
  return { user, token: jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' }) };
};

const makeListing = async (seller) => {
  const listing = await Listing.create({
    title: `Race ${RUN}`, description: 'Offer race', price: 80, currency: 'USD',
    category: 'Men', size: 'M', condition: 'Good', images: ['https://example.com/a.jpg'],
    seller: seller._id, status: 'active', available: true, sold: false, quantity: 2, shipsFrom: 'US',
  });
  ids.listings.push(listing._id);
  return listing;
};

const makeOffer = async (listing, buyer, seller) => {
  const offer = await Offer.create({
    listing: listing._id, buyer: buyer._id, seller: seller._id, amount: 42, currency: 'USD', status: 'pending',
  });
  ids.offers.push(offer._id);
  return offer;
};

const acceptedNotifications = async (buyer) => {
  const fresh = await User.findById(buyer._id).select('notifications');
  return (fresh.notifications || []).filter((n) => /accepted/i.test(n.message || '')).length;
};

let originalSave;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  // Widen the read-then-save window so both requests are guaranteed to read
  // 'pending' before the first commit; an atomic claim does not depend on it.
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

describe('concurrent offer acceptance', () => {
  test('two simultaneous accepts: exactly one wins, one notification', async () => {
    const seller = await makeUser('Race Seller', `race_seller_${RUN}@test.com`);
    const buyer = await makeUser('Race Buyer', `race_buyer_${RUN}@test.com`);
    const listing = await makeListing(seller.user);
    const offer = await makeOffer(listing, buyer.user, seller.user);

    const [a, b] = await Promise.all([
      request(app).patch(`/api/offers/${offer._id}/accept`).set('Authorization', `Bearer ${seller.token}`),
      request(app).patch(`/api/offers/${offer._id}/accept`).set('Authorization', `Bearer ${seller.token}`),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const fresh = await Offer.findById(offer._id);
    expect(fresh.status).toBe('accepted');
    expect(await acceptedNotifications(buyer.user)).toBe(1);
  });

  test('the seller-accept twin behaves the same way', async () => {
    const seller = await makeUser('Race Seller 2', `race_seller2_${RUN}@test.com`);
    const buyer = await makeUser('Race Buyer 2', `race_buyer2_${RUN}@test.com`);
    const listing = await makeListing(seller.user);
    const offer = await makeOffer(listing, buyer.user, seller.user);

    const [a, b] = await Promise.all([
      request(app).patch(`/api/offers/${offer._id}/seller-accept`).set('Authorization', `Bearer ${seller.token}`),
      request(app).patch(`/api/offers/${offer._id}/seller-accept`).set('Authorization', `Bearer ${seller.token}`),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(await acceptedNotifications(buyer.user)).toBe(1);
  });
});
