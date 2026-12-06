/**
 * Defect batch 11 — payments, cart and payout-ledger hardening.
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
const Offer = require('../models/Offer');
const LabelRefund = require('../models/LabelRefund');
const authorizedPaymentIntent = require('./helpers/authorizedPayment');
const { retryQueuedLabelRefunds } = require('../services/labelRefunds');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b11p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const ADDR = {
  fullName: 'B11 Buyer', street1: '1 Main St', city: 'Austin', state: 'TX',
  postalCode: '78701', country: 'US', phone: '555-0001',
};

jest.setTimeout(30000);

let seller;
let buyer;
let sellerToken;
let buyerToken;
const userIds = [];
const listingIds = [];

const mkUser = async (name, email, extra = {}) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name,
    email: `${email}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    ...extra,
  });
  userIds.push(user._id);
  return user;
};

const mkListing = async (quantity, price = 60) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `B11 payment item ${Math.random().toString(36).slice(2, 7)}`,
    description: 'Defect batch 11 payments',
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

const versionError = () => {
  const error = new Error('No matching document found for id "x" version 3 modified');
  error.name = 'VersionError';
  return error;
};

/**
 * Serve a STALE stock read: the request believes `quantity` units remain while
 * the database holds the real (lower) number. This is exactly what two
 * concurrent buyers see before either one decrements the stock.
 */
const readListingAsQuantity = (listing, quantity) => {
  const snapshot = { ...listing.toObject(), quantity };
  const original = Listing.findById.bind(Listing);
  jest.spyOn(Listing, 'findById').mockImplementation((id, ...rest) => {
    if (String(id) === String(listing._id)) return Promise.resolve(snapshot);
    return original(id, ...rest);
  });
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await mkUser('B11 Seller', 'b11seller');
  buyer = await mkUser('B11 Buyer', 'b11buyer');
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '30d' });
});

afterEach(async () => {
  jest.restoreAllMocks();
  global.__mockPaymentIntents = {};
});

afterAll(async () => {
  await Transaction.deleteMany({ $or: [{ buyer: { $in: userIds } }, { seller: { $in: userIds } }] });
  await Cart.deleteMany({ user: { $in: userIds } });
  await Offer.deleteMany({ seller: { $in: userIds } });
  await LabelRefund.deleteMany({ shipmentId: new RegExp(RUN) });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('Defect batch 11 — inventory invariants on the legacy purchase paths', () => {
  test('B11.1 buy-now marks a depleted listing sold even when its stock read was stale', async () => {
    // Defect: `wasLastOne` was decided from the document read BEFORE the
    // atomic decrement. Two buyers racing the last two units both read a
    // non-last quantity, so the winner of the last unit decremented it to 0
    // without setting sold/available: a sold-out listing stayed buyable.
    const listing = await mkListing(1);
    readListingAsQuantity(listing, 2);
    const paymentIntentId = authorizedPaymentIntent();

    const res = await request(app)
      .post('/api/transactions')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ listingId: listing._id.toString(), paymentIntentId, shippingAddress: ADDR });

    expect(res.status).toBe(201);
    // findOne, not the mocked findById: this is the persisted truth.
    const after = await Listing.findOne({ _id: listing._id }).lean();
    expect(after.quantity).toBe(0);
    expect(after.sold).toBe(true);
    expect(after.available).toBe(false);
  });

  test('B11.2 offer purchase marks a depleted listing sold even when its stock read was stale', async () => {
    // Defect: the same `wasLastOne` read-then-write in
    // POST /api/transactions/offer/:offerId left the last unit quantity 0,
    // sold false, available true after a concurrent sale.
    const listing = await mkListing(1);
    const offer = await Offer.create({
      listing: listing._id,
      buyer: buyer._id,
      seller: seller._id,
      amount: 55,
      acceptedPrice: 55,
      status: 'accepted',
      acceptedUntil: new Date(Date.now() + 60 * 60 * 1000),
    });
    readListingAsQuantity(listing, 2);
    const paymentIntentId = authorizedPaymentIntent();

    const res = await request(app)
      .post(`/api/transactions/offer/${offer._id}`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ paymentIntentId, shippingAddress: ADDR });

    expect(res.status).toBe(201);
    const after = await Listing.findOne({ _id: listing._id }).lean();
    expect(after.quantity).toBe(0);
    expect(after.sold).toBe(true);
    expect(after.available).toBe(false);
  });
});

describe('Defect batch 11 — legacy batch authorization input semantics', () => {
  test('B11.3 a missing listing answers 404 instead of leaking a 500', async () => {
    // Defect: "Listing ... not found" and "no longer available" were thrown as
    // plain Errors inside the handler, so every client mistake surfaced as a
    // 500 with the internal message instead of a 4xx.
    const ghost = new mongoose.Types.ObjectId();
    const res = await request(app)
      .post('/api/transactions/batch')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ items: [{ listingId: ghost.toString(), quantity: 1 }], shippingAddress: ADDR, buyerCountry: 'US' });

    expect(res.status).toBe(404);
    expect(res.body.message).not.toMatch(/^\s*Listing .* not found\s*$/i);
  });

  test('B11.4 an unavailable listing answers 400 instead of leaking a 500', async () => {
    const listing = await mkListing(1);
    await Listing.updateOne({ _id: listing._id }, { $set: { available: false } });

    const res = await request(app)
      .post('/api/transactions/batch')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ items: [{ listingId: listing._id.toString(), quantity: 1 }], shippingAddress: ADDR, buyerCountry: 'US' });

    expect(res.status).toBe(400);
  });

  test('B11.5 a seller cannot authorize a purchase of their own listing', async () => {
    // Defect: POST /api/transactions/batch was the only money path without the
    // self-dealing guard every other checkout enforces (create-intent, guest
    // intent, buy-now, offer and cart all reject it).
    const listing = await mkListing(1);
    const intentsBefore = Object.keys(global.__mockPaymentIntents || {});

    const res = await request(app)
      .post('/api/transactions/batch')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ items: [{ listingId: listing._id.toString(), quantity: 1 }], shippingAddress: ADDR, buyerCountry: 'US' });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/own listing/i);
    expect(Object.keys(global.__mockPaymentIntents || {})).toEqual(intentsBefore);
  });
});

describe('Defect batch 11 — abandoned/expired cart lifecycle', () => {
  test('B11.6 abandoning a cart is atomic and survives a concurrent cart edit', async () => {
    // Defect: POST /api/cart/abandon read the cart and called cart.save(); a
    // buyer editing the bag in another tab bumped the version, so the save
    // threw VersionError and the reminder job answered 500.
    const user = await mkUser('B11 Abandon', 'b11abandon');
    const cart = await Cart.create({ user: user._id, items: [], status: 'active' });
    // Raw driver write: Mongoose refuses to $set an immutable createdAt.
    await Cart.collection.updateOne({ _id: cart._id }, { $set: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
    jest.spyOn(Cart.prototype, 'save').mockRejectedValueOnce(versionError());

    const res = await request(app)
      .post('/api/cart/abandon')
      .set('Authorization', `Bearer ${jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' })}`);

    expect(res.status).toBe(200);
    const after = await Cart.findById(cart._id).lean();
    expect(after.status).toBe('abandoned');
    expect(after.reminderSent).toBe(true);
  });

  test('B11.7 the abandonment notification cannot fail the cart transition', async () => {
    // Defect: the in-app reminder used `user.save()` after unshifting, so a
    // concurrent notification write (or a version bump elsewhere on the user)
    // threw and turned a successful abandonment into a 500.
    const user = await mkUser('B11 AbandonNotify', 'b11abandonnotify');
    const cart = await Cart.create({ user: user._id, items: [], status: 'active' });
    await Cart.collection.updateOne({ _id: cart._id }, { $set: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
    jest.spyOn(User.prototype, 'save').mockRejectedValueOnce(versionError());

    const res = await request(app)
      .post('/api/cart/abandon')
      .set('Authorization', `Bearer ${jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' })}`);

    expect(res.status).toBe(200);
    const after = await User.findById(user._id).lean();
    expect(after.notifications.some((n) => /cart is waiting/i.test(n.message || ''))).toBe(true);
  });

  test('B11.8 expiring a cart is atomic and survives a concurrent cart edit', async () => {
    // Defect: POST /api/cart/expired also used the read-modify-save pattern,
    // so the cron answered 500 with a VersionError whenever the buyer touched
    // the cart at the same moment.
    const user = await mkUser('B11 Expire', 'b11expire');
    const cart = await Cart.create({
      user: user._id, items: [], status: 'active', expiresAt: new Date(Date.now() - 60 * 1000),
    });
    jest.spyOn(Cart.prototype, 'save').mockRejectedValueOnce(versionError());

    const res = await request(app)
      .post('/api/cart/expired')
      .set('Authorization', `Bearer ${jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' })}`);

    expect(res.status).toBe(200);
    const after = await Cart.findById(cart._id).lean();
    expect(after.status).toBe('expired');
  });
});

describe('Defect batch 11 — request body shapes', () => {
  test('B11.9 cart checkout rejects a non-object shipping address before committing', async () => {
    // Defect: `req.body.shippingAddress || ...` accepted any truthy value, so
    // a string was spread character-by-character into the label address and
    // the purchase either committed with no real address or crashed with a
    // 500 while buying a label.
    const user = await mkUser('B11 Addr', 'b11addr');
    const listing = await mkListing(2);
    await Cart.create({ user: user._id, items: [{ listing: listing._id, quantity: 1 }], status: 'active' });
    const paymentIntentId = authorizedPaymentIntent();

    const res = await request(app)
      .post('/api/cart/checkout')
      .set('Authorization', `Bearer ${jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' })}`)
      .send({ paymentIntentId, shippingAddress: '123 Main St' });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/shipping address/i);
    expect(await Transaction.countDocuments({ buyer: user._id })).toBe(0);
  });
});

describe('Defect batch 11 — releases and refund queue', () => {
  test('B11.10 cancelling an authorization that already funded a purchase is refused', async () => {
    // Defect: /api/payments/cancel-payment only checked intent ownership. A
    // buyer could cancel the hold AFTER checkout had already recorded the
    // purchase against it, stripping the funding from a committed sale.
    const listing = await mkListing(3);
    const paymentIntentId = `pi_b11_used_${Date.now()}`;
    global.__mockPaymentIntents[paymentIntentId] = {
      id: paymentIntentId,
      status: 'requires_capture',
      amount: 6000,
      currency: 'usd',
      metadata: { buyerId: String(buyer._id) },
    };
    await Transaction.create({
      listing: listing._id,
      buyer: buyer._id,
      seller: seller._id,
      itemPrice: 60,
      currency: 'USD',
      paymentBreakdown: { subtotal: 60, totalPaid: 60, sellerEarnings: 55.2, paymentIntentId },
      status: 'paid',
    });

    const res = await request(app)
      .post('/api/payments/cancel-payment')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ paymentIntentId });

    expect(res.status).toBe(409);
    expect(res.body.released).not.toBe(true);
    expect(global.__mockPaymentIntents[paymentIntentId].status).toBe('requires_capture');
  });

  test('B11.11 one unwritable queue row cannot abort the label-refund drain', async () => {
    // Defect: the cron saved each task with `task.save()`; a single stale
    // document threw VersionError and aborted the loop, so every later queued
    // refund waited for the next cron tick (or forever, if the row stayed
    // stale) while the platform's postage was unclaimed.
    const shipmentId = `shp_${RUN}_queue`;
    await LabelRefund.create({
      shipmentId,
      reason: 'b11 test',
      status: 'pending',
      nextAttemptAt: new Date(Date.now() - 60 * 1000),
    });
    const originalSave = LabelRefund.prototype.save;
    jest.spyOn(LabelRefund.prototype, 'save').mockImplementation(function save(...args) {
      if (String(this.shipmentId) === shipmentId) return Promise.reject(versionError());
      return originalSave.apply(this, args);
    });

    const summary = await retryQueuedLabelRefunds();

    expect(summary.recovered).toBeGreaterThanOrEqual(1);
    const after = await LabelRefund.findOne({ shipmentId }).lean();
    expect(after.status).toBe('refunded');
    expect(after.attempts).toBeGreaterThanOrEqual(1);
  });
});
