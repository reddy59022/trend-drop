/**
 * Remaining hardening regressions (red-first).
 *  RH.1 concurrent first wishlist add returns 500 on the unique user index
 *  RH.2 bulk offers can be sent for sold/unavailable listings
 *  RH.3 a malformed listing id in a report submission returns 500
 *  RH.4 offer completion accepts a transaction from an unrelated listing
 *  RH.5 marking notifications read overwrites a concurrently added one
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Wishlist = require('../models/Wishlist');
const Offer = require('../models/Offer');
const Transaction = require('../models/Transaction');
const Report = require('../models/Report');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, JWT_SECRET, { expiresIn: '30d' });
const RUN = `rh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let seller, buyer, liker;
let sellerToken, buyerToken, likerToken;
const userIds = [];
const listingIds = [];

const makeUser = async (label) => {
  const user = await User.create({
    name: `${label} User`, email: `${label}_${RUN}@test.com`, password: 'password123',
    emailVerified: true, authProvider: 'email', country: 'US', currency: 'USD',
    shippingAddress: { fullName: label, street1: '1 Main St', city: 'City', state: 'CA', postalCode: '90210', country: 'US' },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  });
  userIds.push(user._id);
  return user;
};

const makeListing = async (overrides = {}) => {
  const listing = await Listing.create({
    seller: seller._id, title: `RH Item ${listingIds.length}`, description: 'RH fixture',
    price: 50, category: 'Men', condition: 'Good', quantity: 1,
    available: true, sold: false, status: 'active', shipsFrom: 'US',
    currency: 'USD', weight: 0.5, ...overrides,
  });
  listingIds.push(listing._id);
  return listing;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await makeUser('rh_seller');
  buyer = await makeUser('rh_buyer');
  liker = await makeUser('rh_liker');
  sellerToken = tokenFor(seller._id);
  buyerToken = tokenFor(buyer._id);
  likerToken = tokenFor(liker._id);
});

afterAll(async () => {
  await Wishlist.deleteMany({ user: { $in: userIds } });
  await Offer.deleteMany({ $or: [{ buyer: { $in: userIds } }, { seller: { $in: userIds } }] });
  await Transaction.deleteMany({ $or: [{ buyer: { $in: userIds } }, { seller: { $in: userIds } }] });
  await Report.deleteMany({ reporter: { $in: userIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('RH.1 wishlist first add', () => {
  test('two concurrent first adds both succeed with one wishlist item', async () => {
    await Wishlist.syncIndexes();
    const listing = await makeListing();
    const add = () => request(app).post('/api/wishlist')
      .set('Authorization', `Bearer ${likerToken}`)
      .send({ listingId: listing._id.toString() });

    const [first, second] = await Promise.all([add(), add()]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const wishlist = await Wishlist.findOne({ user: liker._id });
    expect(wishlist.items).toHaveLength(1);
  });

  test('a create collision is retried instead of returning 500', async () => {
    const listing = await makeListing();
    // Simulate both requests missing the pre-check (the actual race window).
    const spy = jest.spyOn(Wishlist, 'findOne').mockResolvedValue(null);
    const add = () => request(app).post('/api/wishlist')
      .set('Authorization', `Bearer ${likerToken}`)
      .send({ listingId: listing._id.toString() });
    const first = await add();
    const second = await add();
    spy.mockRestore();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const wishlist = await Wishlist.findOne({ user: liker._id });
    expect(wishlist.items.filter((i) => String(i.listing) === String(listing._id))).toHaveLength(1);
  });
});

describe('RH.2 bulk offers', () => {
  test('a sold listing cannot receive an offer blast', async () => {
    const listing = await makeListing({ sold: true, available: false, status: 'sold', likes: [liker._id], likesCount: 1 });
    const res = await request(app).post('/api/offers/to-likers')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingId: listing._id.toString(), discountType: 'percentage', discountValue: 10 });

    expect(res.status).toBe(400);
    expect(await Offer.countDocuments({ listing: listing._id })).toBe(0);
    const likerAfter = await User.findById(liker._id);
    expect(likerAfter.notifications.some((n) => n.listing && String(n.listing) === String(listing._id))).toBe(false);
  });
});

describe('RH.3 malformed report input', () => {
  test('a non-ObjectId listing id is a 400, not a 500', async () => {
    const res = await request(app).post('/api/reports')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ listingId: 'not-an-id', reason: 'Spam' });
    expect(res.status).toBe(400);
  });
});

describe('RH.4 offer completion ownership', () => {
  test('a transaction for another listing cannot be linked to the offer', async () => {
    const offerListing = await makeListing({ price: 80 });
    const otherListing = await makeListing({ price: 20 });
    const offer = await Offer.create({
      listing: offerListing._id, buyer: buyer._id, seller: seller._id,
      amount: 70, status: 'accepted', acceptedPrice: 70,
      acceptedAt: new Date(), acceptedUntil: new Date(Date.now() + 86400000),
      acceptedBy: 'seller', currency: 'USD',
    });
    const foreignTxn = await Transaction.create({
      listing: otherListing._id, buyer: buyer._id, seller: seller._id,
      itemPrice: 20, currency: 'USD',
      paymentBreakdown: { subtotal: 20, totalPaid: 20, sellerEarnings: 18 },
      status: 'completed',
    });

    const res = await request(app).patch(`/api/offers/${offer._id}/complete`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ transactionId: foreignTxn._id.toString() });

    expect(res.status).toBe(400);
    const stored = await Offer.findById(offer._id);
    expect(stored.status).toBe('accepted');
    expect(stored.transaction).toBeUndefined();
  });
});

describe('RH.5 notification read atomicity', () => {
  test('a notification added during mark-all-read survives', async () => {
    const target = await makeUser('rh_notify');
    await User.updateOne({ _id: target._id }, {
      $push: { notifications: { type: 'sale', message: 'before read', read: false } },
    });

    const realFindById = User.findById.bind(User);
    const spy = jest.spyOn(User, 'findById').mockImplementationOnce(async (...args) => {
      const loaded = await realFindById(...args);
      await User.updateOne({ _id: target._id }, {
        $push: { notifications: { type: 'sale', message: 'arrived during read', read: false } },
      });
      return loaded;
    });
    const res = await request(app).put('/api/notifications/read')
      .set('Authorization', `Bearer ${tokenFor(target._id)}`);
    spy.mockRestore();

    expect(res.status).toBe(200);
    const after = await User.findById(target._id);
    expect(after.notifications.map((n) => n.message)).toEqual(expect.arrayContaining(['before read', 'arrived during read']));
  });
});