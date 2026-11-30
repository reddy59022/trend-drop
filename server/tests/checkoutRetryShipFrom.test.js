/**
 * Checkout recovery regressions.
 *
 * 1. Checkout never substitutes a platform ship-from address. A seller who
 *    has no address of their own fails closed: the hold is released, the
 *    closet is paused and no order is written.
 * 2. A failed fulfilment releases (cancels) the authorization, but the client
 *    reused that client secret on the next attempt, so Stripe answered
 *    payment_intent_unexpected_state ("status canceled") and every retry was
 *    impossible. Each attempt must mint a usable intent.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const { sellerParcelAddress } = require('../services/shippingPurchase');

const PASS = 'password123';
const mkEmail = (p) => `${p}_retry_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;
const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });

// A real, complete buyer address - the reported case (Frisco, TX).
const FRISCO = {
  fullName: 'Retry Buyer',
  street1: '1 Frisco Way',
  city: 'Frisco',
  state: 'TX',
  postalCode: '75034',
  country: 'US',
  phone: '+15555550123',
};

const createdUserIds = [];
const createdListingIds = [];

async function createUser(name, { withAddress = true } = {}) {
  const user = await User.create({
    name,
    email: mkEmail(name.toLowerCase()),
    password: PASS,
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    ...(withAddress
      ? { shippingAddress: { fullName: name, street1: '123 Main St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' } }
      : {}),
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    stats: { totalSales: 0, totalPurchases: 0, strikes: 0 },
  });
  createdUserIds.push(user._id);
  return { user, token: tokenFor(user._id) };
}

async function createListing(sellerId) {
  const listing = await Listing.create({
    seller: sellerId,
    title: `Retry Test Item ${Date.now()}`,
    description: 'Retry regression listing',
    price: 89.99,
    category: 'Men',
    condition: 'New with tags',
    available: true,
    sold: false,
    quantity: 2,
    shipsFrom: 'US',
    weight: 1,
  });
  createdListingIds.push(listing._id);
  return listing;
}

async function authorize(token, listingId) {
  const res = await request(app)
    .post('/api/payments/create-intent')
    .set('Authorization', `Bearer ${token}`)
    .send({
      items: [{ listingId: listingId.toString(), quantity: 1 }],
      shippingAddress: FRISCO,
      buyerCountry: 'US',
    });
  expect(res.status).toBe(200);
  return res.body;
}

async function confirm(token, paymentIntentId) {
  const res = await request(app)
    .post('/api/payments/test-confirm')
    .set('Authorization', `Bearer ${token}`)
    .send({ paymentIntentId });
  expect(res.status).toBe(200);
  return res.body;
}

const placeOrder = (token, paymentIntentId, listingId) => request(app)
  .post('/api/payments/confirm-batch')
  .set('Authorization', `Bearer ${token}`)
  .send({
    paymentIntentId,
    items: [{ listingId: listingId.toString(), quantity: 1 }],
    shippingAddress: FRISCO,
  });

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
});

afterAll(async () => {
  await Promise.all([
    Payout.deleteMany({ seller: { $in: createdUserIds } }),
    Transaction.deleteMany({ $or: [{ buyer: { $in: createdUserIds } }, { seller: { $in: createdUserIds } }] }),
    Listing.deleteMany({ _id: { $in: createdListingIds } }),
    User.deleteMany({ _id: { $in: createdUserIds } }),
  ]);
});

describe('seller ship-from origin', () => {
  test('a seller with an address ships from it', () => {
    const address = sellerParcelAddress({
      name: 'Addressed Seller',
      shippingAddress: { street1: '9 Seller Rd', city: 'Austin', state: 'TX', postalCode: '78702', country: 'US' },
    }, 'US');
    expect(address.street1).toBe('9 Seller Rd');
    expect(address.city).toBe('Austin');
    expect(address.postalCode).toBe('78702');
  });

  test('a seller with no address gets no platform origin', () => {
    expect(() => sellerParcelAddress({ name: 'Maison Vela' }, 'US')).toThrow(/ship-from/i);
  });
});

describe('order placement after a failed attempt', () => {
  test('an addressless seller is refused before the buyer authorizes', async () => {
    const { user: seller } = await createUser('AddresslessSeller', { withAddress: false });
    const { user: buyer, token: buyerToken } = await createUser('AddresslessBuyer');
    expect(seller.shippingAddress?.street1).toBeFalsy();
    const listing = await createListing(seller._id);

    const res = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        items: [{ listingId: listing._id.toString(), quantity: 1 }],
        shippingAddress: FRISCO,
        buyerCountry: 'US',
      });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SELLER_SHIP_FROM_MISSING');
    const txn = await Transaction.findOne({ buyer: buyer._id, listing: listing._id });
    expect(txn).toBeNull();

    const paused = await Listing.findById(listing._id);
    expect(paused.status).toBe('draft');
    expect(paused.available).toBe(false);
    expect((await User.findById(seller._id)).moderation.status).toBe('suspicious');
  });

  test('a retry after a released authorization mints a fresh intent and succeeds', async () => {
    const { user: seller } = await createUser('RetrySeller');
    const { user: buyer, token: buyerToken } = await createUser('RetryBuyer');
    const listing = await createListing(seller._id);

    // Attempt 1: authorized, then fulfilment fails and the hold is released.
    const first = await authorize(buyerToken, listing._id);
    await confirm(buyerToken, first.paymentIntentId);
    const release = await request(app)
      .post('/api/payments/cancel-payment')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ paymentIntentId: first.paymentIntentId });
    expect(release.status).toBe(200);

    // The canceled intent can never be fulfilled again (Stripe rejects its
    // client secret with payment_intent_unexpected_state).
    const stale = await placeOrder(buyerToken, first.paymentIntentId, listing._id);
    expect(stale.status).toBe(400);
    expect(stale.body.message).toMatch(/not authorized/i);

    // Attempt 2: a new intent, not the canceled one.
    const second = await authorize(buyerToken, listing._id);
    expect(second.paymentIntentId).not.toBe(first.paymentIntentId);
    expect(second.clientSecret).toBeTruthy();
    await confirm(buyerToken, second.paymentIntentId);

    const placed = await placeOrder(buyerToken, second.paymentIntentId, listing._id);
    expect(placed.status).toBe(201);
    const txn = await Transaction.findOne({ buyer: buyer._id, listing: listing._id });
    expect(txn).toBeTruthy();
  });
});
