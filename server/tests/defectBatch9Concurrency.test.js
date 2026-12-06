/**
 * Defect batch 9 — the two known concurrency gaps.
 *
 * Every test below fails against the code as it stood before its fix.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Cart = require('../models/Cart');
const Payout = require('../models/Payout');
const Order = require('../models/Order');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b9c_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const ADDR = {
  fullName: 'B9 Buyer', street1: '1 Main St', city: 'Austin', state: 'TX',
  postalCode: '78701', country: 'US', phone: '555-0001',
};

let seller;
let buyer;
let sellerToken;
let buyerToken;
const userIds = [];
const listingIds = [];

const mockPi = (status) => {
  const id = `pi_b9_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  global.__mockPaymentIntents[id] = { id, status };
  return id;
};

const mkUser = async (name, email) => {
  const user = await User.create({
    name,
    email: `${email}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    shippingAddress: { fullName: name, street1: '1 St', city: 'C', state: 'S', postalCode: '0', country: 'US' },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  });
  userIds.push(user._id);
  return user;
};

const mkListing = async (quantity, price = 50) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `B9 concurrency item ${Math.random().toString(36).slice(2, 7)}`,
    description: 'Concurrency defect batch 9',
    price,
    category: 'Men',
    condition: 'New with tags',
    quantity,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'US',
    currency: 'USD',
    weight: 0.5,
  });
  listingIds.push(listing._id);
  return listing;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await mkUser('B9 Seller', 'b9seller');
  buyer = await mkUser('B9 Buyer', 'b9buyer');
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '30d' });
});

afterEach(() => {
  jest.restoreAllMocks();
  global.__mockPaymentIntents = {};
});

afterAll(async () => {
  await Transaction.deleteMany({ $or: [{ buyer: { $in: userIds } }, { seller: { $in: userIds } }] });
  await Cart.deleteMany({ user: { $in: userIds } });
  await Payout.deleteMany({ seller: { $in: userIds } });
  await Order.deleteMany({ buyer: { $in: userIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('Defect batch 9 — concurrency', () => {
  test('B9C.1 confirm-batch claims the planned quantity, not any positive stock', async () => {
    // Defect: the atomic inventory claim filtered on `quantity: { $gt: 0 }`
    // while decrementing by plan.qty. Two concurrent buyers each holding a
    // 2-unit authorization against 3 units both passed the pre-check, and the
    // second claim drove quantity to -1 instead of failing: an oversell with
    // the payment captured and a transaction created.
    //
    // The stale pre-check is reproduced deterministically: the request reads
    // quantity 3 (what both concurrent buyers saw) while the database already
    // holds the 1 unit the other buyer left behind.
    const listing = await mkListing(2);
    const created = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ items: [{ listingId: listing._id.toString(), quantity: 2 }], shippingAddress: ADDR });
    expect(created.status).toBe(200);
    const piId = created.body.paymentIntentId;
    global.__mockPaymentIntents[piId].status = 'requires_capture';

    // The concurrent buyer got there first: one unit left.
    await Listing.updateOne({ _id: listing._id }, { $set: { quantity: 1 } });

    const listingDoc = await Listing.findById(listing._id).lean();
    const originalFindById = Listing.findById.bind(Listing);
    jest.spyOn(Listing, 'findById').mockImplementation((id, ...rest) => {
      if (String(id) === String(listing._id)) {
        return { then: (resolve) => resolve({ ...listingDoc, quantity: 3 }) };
      }
      return originalFindById(id, ...rest);
    });

    const res = await request(app)
      .post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        paymentIntentId: piId,
        items: [{ listingId: listing._id.toString(), quantity: 2 }],
        shippingAddress: ADDR,
      });

    expect(res.status).toBe(500);
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': piId })).toBe(0);
    const after = await Listing.findOne({ _id: listing._id }).lean();
    expect(after.quantity).toBe(1);
    expect(after.quantity).toBeGreaterThanOrEqual(0);
  });

  test('B9C.2 legacy cart checkout is not undone by a concurrent cart edit', async () => {
    // Defect: the purchase was committed (capture, inventory, seller credits,
    // payouts, transactions, label) and only then `cart.save()` ran. A buyer
    // editing the bag in another tab bumped the cart version, so save() threw
    // VersionError and the catch block rolled the entire paid order back,
    // refunding a purchase that had already succeeded.
    const listing = await mkListing(5, 40);
    await Cart.deleteMany({ user: buyer._id });
    await Cart.create({ user: buyer._id, items: [{ listing: listing._id, quantity: 1 }], status: 'active' });
    const piId = mockPi('requires_capture');

    const versionError = new Error(
      'No matching document found for id "' + String(listing._id) + '" version 3 modified',
    );
    versionError.name = 'VersionError';
    // The concurrent edit makes the loaded document stale: any read-modify-save
    // would throw VersionError here.
    jest.spyOn(Cart.prototype, 'save').mockRejectedValueOnce(versionError);

    const res = await request(app)
      .post('/api/cart/checkout')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ paymentIntentId: piId, shippingAddress: ADDR });

    expect(res.status).toBe(200);
    expect(await Transaction.countDocuments({ buyer: buyer._id, listing: listing._id })).toBe(1);
    const after = await Listing.findById(listing._id).lean();
    expect(after.quantity).toBe(4);
    expect(after.available).not.toBe(false);
    const cart = await Cart.findOne({ user: buyer._id });
    expect(cart.status).toBe('purchased');
  });
});
