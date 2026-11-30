/**
 * Seller ship-from policy.
 *
 * 1. There is no platform ship-from address: a seller ships from their own.
 * 2. A seller without onboarding + a real ship-from address cannot create a
 *    listing (drafts included).
 * 3. Once set, the address is update-only - clearing it is refused.
 * 4. An undeliverable replacement flags the account and hides every listing,
 *    so nobody can buy from a closet with a bad origin; saving a valid address
 *    again clears the flag and restores exactly what moderation hid.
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
const { REQUIRED_ONBOARDING_STEPS } = require('../utils/sellerReadiness');

const PASS = 'password123';
const RUN = `sf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const mkEmail = (p) => `${p}_${RUN}@test.com`;
const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });

const GOOD_ADDRESS = {
  fullName: 'Ship From Seller',
  street1: '9 Seller Rd',
  city: 'Austin',
  state: 'TX',
  postalCode: '78702',
  country: 'US',
  phone: '+15125550101',
};

const BUYER_ADDRESS = {
  fullName: 'Policy Buyer',
  street1: '1 Frisco Way',
  city: 'Frisco',
  state: 'TX',
  postalCode: '75034',
  country: 'US',
  phone: '+15555550123',
};

const completeOnboarding = () => ({
  completed: true,
  currentStep: REQUIRED_ONBOARDING_STEPS.length,
  completedAt: new Date(),
  steps: Object.fromEntries(
    [...REQUIRED_ONBOARDING_STEPS, 'firstListing'].map((step) => [step, { completed: true, completedAt: new Date() }]),
  ),
});

const userIds = [];
const listingIds = [];

const createUser = async (name, overrides = {}) => {
  const user = await User.create({
    name,
    email: mkEmail(name.toLowerCase().replace(/[^a-z0-9]/g, '')),
    password: PASS,
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    stats: { totalSales: 0, totalPurchases: 0, strikes: 0 },
    ...overrides,
  });
  userIds.push(user._id);
  return { user, token: tokenFor(user._id) };
};

const createListing = async (sellerId, overrides = {}) => {
  const listing = await Listing.create({
    seller: sellerId,
    title: `Ship From Policy Item ${Math.random().toString(36).slice(2, 8)}`,
    description: 'Policy listing',
    price: 45,
    category: 'Men',
    condition: 'Good',
    available: true,
    sold: false,
    quantity: 2,
    shipsFrom: 'US',
    weight: 1,
    ...overrides,
  });
  listingIds.push(listing._id);
  return listing;
};

const postListing = (token, body = {}) => request(app)
  .post('/api/listings')
  .set('Authorization', `Bearer ${token}`)
  .send({
    title: 'Policy Test Listing',
    description: 'A listing created through the gated API',
    price: '45',
    category: 'Men',
    condition: 'Good',
    ...body,
  });

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
});

afterAll(async () => {
  await Promise.all([
    Payout.deleteMany({ seller: { $in: userIds } }),
    Transaction.deleteMany({ $or: [{ buyer: { $in: userIds } }, { seller: { $in: userIds } }] }),
    Listing.deleteMany({ _id: { $in: listingIds } }),
    User.deleteMany({ _id: { $in: userIds } }),
  ]);
});

describe('no platform ship-from address', () => {
  test('an addressless seller has no parcel origin', () => {
    expect(() => sellerParcelAddress({ name: 'No Address' }, 'US')).toThrow(/ship-from/i);
    try {
      sellerParcelAddress({ name: 'No Address' }, 'US');
    } catch (error) {
      expect(error.code).toBe('SELLER_SHIP_FROM_MISSING');
      expect(error.status).toBe(409);
    }
  });

  test('a partial address is refused rather than silently completed', () => {
    expect(() => sellerParcelAddress({
      name: 'Partial Seller',
      shippingAddress: { street1: '9 Seller Rd', city: 'Austin' },
    }, 'US')).toThrow(/ship-from/i);
  });
});

describe('listing creation gate', () => {
  test('refuses a seller with no ship-from address', async () => {
    const { token } = await createUser('No Address Seller', { onboarding: completeOnboarding() });
    const res = await postListing(token);
    expect(res.status).toBe(428);
    expect(res.body.code).toBe('SHIP_FROM_REQUIRED');
  });

  test('refuses a seller who has an address but has not finished onboarding', async () => {
    const { token } = await createUser('Half Onboarded Seller', { shippingAddress: GOOD_ADDRESS });
    const res = await postListing(token);
    expect(res.status).toBe(428);
    expect(res.body.code).toBe('ONBOARDING_INCOMPLETE');
  });

  test('refuses a draft too - the gate is not only for publishing', async () => {
    const { token } = await createUser('Draft Seller');
    const res = await postListing(token, { status: 'draft' });
    expect(res.status).toBe(428);
    expect(res.body.code).toBe('SHIP_FROM_REQUIRED');
  });

  test('allows a fully onboarded seller with a complete address', async () => {
    const { token } = await createUser('Ready Seller', {
      shippingAddress: GOOD_ADDRESS,
      onboarding: completeOnboarding(),
    });
    const res = await postListing(token);
    expect(res.status).toBe(201);
    expect(res.body.listing?._id).toBeTruthy();
    listingIds.push(res.body.listing._id);
  });
});

describe('ship-from address is update-only', () => {
  test('clearing an existing address is refused and leaves it intact', async () => {
    const { user, token } = await createUser('Cannot Clear Seller', { shippingAddress: GOOD_ADDRESS });
    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ shippingAddress: { fullName: '', street1: '', city: '', state: '', postalCode: '', country: 'US' } });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SHIP_FROM_ADDRESS_REQUIRED');
    const reloaded = await User.findById(user._id);
    expect(reloaded.shippingAddress.street1).toBe(GOOD_ADDRESS.street1);
  });

  test('a valid replacement updates the address', async () => {
    const { user, token } = await createUser('Updates Address Seller', { shippingAddress: GOOD_ADDRESS });
    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ shippingAddress: { ...GOOD_ADDRESS, street1: '77 New Warehouse Ave', postalCode: '78704' } });

    expect(res.status).toBe(200);
    const reloaded = await User.findById(user._id);
    expect(reloaded.shippingAddress.street1).toBe('77 New Warehouse Ave');
    expect(reloaded.shippingAddress.postalCode).toBe('78704');
    expect(reloaded.onboarding.steps.shippingSetup.completed).toBe(true);
  });
});

describe('an invalid replacement takes the closet offline', () => {
  const findInFeed = async (listingId) => {
    const res = await request(app).get('/api/listings?limit=100');
    expect(res.status).toBe(200);
    return (res.body.listings || []).some((item) => String(item._id) === String(listingId));
  };

  test('flags the seller, hides every listing and blocks buyers', async () => {
    const { user, token } = await createUser('Bad Address Seller', {
      shippingAddress: GOOD_ADDRESS,
      onboarding: completeOnboarding(),
    });
    const listing = await createListing(user._id);
    expect(await findInFeed(listing._id)).toBe(true);

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ shippingAddress: { ...GOOD_ADDRESS, state: 'ZZ', postalCode: 'ABCDE' } });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('SHIP_FROM_ADDRESS_INVALID');
    expect(res.body.moderation.status).toBe('suspicious');

    const reloadedUser = await User.findById(user._id);
    expect(reloadedUser.moderation.status).toBe('suspicious');
    expect(reloadedUser.moderation.reason).toBe('invalid_ship_from_address');
    // The invalid address is never persisted.
    expect(reloadedUser.shippingAddress.state).toBe('TX');
    expect(reloadedUser.shippingAddress.postalCode).toBe('78702');

    const hidden = await Listing.findById(listing._id);
    expect(hidden.status).toBe('draft');
    expect(hidden.available).toBe(false);
    expect(hidden.moderationHidden).toBe(true);
    expect(await findInFeed(listing._id)).toBe(false);

    // A flagged seller cannot republish or create anything new.
    const createRes = await postListing(token);
    expect(createRes.status).toBe(403);
    expect(createRes.body.code).toBe('SELLER_UNDER_REVIEW');
  });

  test('saving a valid address clears the flag and restores the hidden listing', async () => {
    const { user, token } = await createUser('Recovers Seller', {
      shippingAddress: GOOD_ADDRESS,
      onboarding: completeOnboarding(),
    });
    const listing = await createListing(user._id);

    await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ shippingAddress: { ...GOOD_ADDRESS, postalCode: '000' } })
      .expect(422);

    const restore = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ shippingAddress: { ...GOOD_ADDRESS, street1: '123 Recovered Rd', postalCode: '78703' } });

    expect(restore.status).toBe(200);
    expect(restore.body.moderation.status).toBe('clear');
    expect(restore.body.listingsRestored).toBeGreaterThanOrEqual(1);

    const visible = await Listing.findById(listing._id);
    expect(visible.status).toBe('active');
    expect(visible.available).toBe(true);
    expect(visible.moderationHidden).toBe(false);
  });

  test('repeated invalid attempts escalate to spam and are not auto-restored', async () => {
    const { user, token } = await createUser('Repeat Offender', {
      shippingAddress: GOOD_ADDRESS,
      onboarding: completeOnboarding(),
    });
    const listing = await createListing(user._id);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      await request(app)
        .put('/api/auth/profile')
        .set('Authorization', `Bearer ${token}`)
        .send({ shippingAddress: { ...GOOD_ADDRESS, postalCode: 'ZZZZZ' } })
        .expect(422);
    }

    expect((await User.findById(user._id)).moderation.status).toBe('spam');

    await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ shippingAddress: { ...GOOD_ADDRESS, street1: '500 Valid Ave', postalCode: '78705' } })
      .expect(200);

    const stillFlagged = await User.findById(user._id);
    expect(stillFlagged.moderation.status).toBe('spam');
    const stillHidden = await Listing.findById(listing._id);
    expect(stillHidden.status).toBe('draft');
    expect(stillHidden.available).toBe(false);
  });
});

describe('checkout fails closed on an addressless legacy seller', () => {
  test('the buyer is refused before authorization, the closet is paused and no order exists', async () => {
    const { user: seller } = await createUser('Legacy Addressless Seller');
    const { user: buyer, token: buyerToken } = await createUser('Policy Checkout Buyer', { shippingAddress: BUYER_ADDRESS });
    const listing = await createListing(seller._id);

    const intentRes = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ items: [{ listingId: listing._id.toString(), quantity: 1 }], shippingAddress: BUYER_ADDRESS, buyerCountry: 'US' });

    expect(intentRes.status).toBe(409);
    expect(intentRes.body.code).toBe('SELLER_SHIP_FROM_MISSING');
    expect(intentRes.body.paymentIntentId).toBeUndefined();
    expect(await Transaction.findOne({ buyer: buyer._id, listing: listing._id })).toBeNull();

    const paused = await Listing.findById(listing._id);
    expect(paused.status).toBe('draft');
    expect(paused.available).toBe(false);
    expect((await User.findById(seller._id)).moderation.status).toBe('suspicious');
  });

  test('guest intent is refused for an addressless seller', async () => {
    const { user: seller } = await createUser('Guest Addressless Seller');
    const listing = await createListing(seller._id);

    const res = await request(app)
      .post('/api/payments/guest-intent')
      .send({
        listingId: listing._id.toString(),
        buyerEmail: `guest_${RUN}@example.com`,
        shippingAddress: BUYER_ADDRESS,
        buyerCountry: 'US',
      });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SELLER_SHIP_FROM_MISSING');
    expect(res.body.clientSecret).toBeUndefined();
    expect((await Listing.findById(listing._id)).available).toBe(false);
    expect((await User.findById(seller._id)).moderation.status).toBe('suspicious');
  });

  test('confirm-batch releases the hold if the origin vanishes after authorization', async () => {
    const { user: seller } = await createUser('Vanishing Origin Seller', {
      shippingAddress: GOOD_ADDRESS,
      onboarding: completeOnboarding(),
    });
    const { user: buyer, token: buyerToken } = await createUser('Vanishing Origin Buyer', { shippingAddress: BUYER_ADDRESS });
    const listing = await createListing(seller._id);

    const intentRes = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ items: [{ listingId: listing._id.toString(), quantity: 1 }], shippingAddress: BUYER_ADDRESS, buyerCountry: 'US' });
    expect(intentRes.status).toBe(200);

    await request(app)
      .post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ paymentIntentId: intentRes.body.paymentIntentId })
      .expect(200);

    // Simulate a legacy/racing account whose address is gone by fulfilment.
    await User.updateOne({ _id: seller._id }, { $set: { shippingAddress: {} } });

    const res = await request(app)
      .post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        paymentIntentId: intentRes.body.paymentIntentId,
        items: [{ listingId: listing._id.toString(), quantity: 1 }],
        shippingAddress: BUYER_ADDRESS,
      });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SELLER_SHIP_FROM_MISSING');
    expect(await Transaction.findOne({ buyer: buyer._id, listing: listing._id })).toBeNull();
  });

  test('single confirm releases the hold if the origin vanishes after authorization', async () => {
    const { user: seller } = await createUser('Vanishing Single Seller', {
      shippingAddress: GOOD_ADDRESS,
      onboarding: completeOnboarding(),
    });
    const { user: buyer, token: buyerToken } = await createUser('Vanishing Single Buyer', { shippingAddress: BUYER_ADDRESS });
    const listing = await createListing(seller._id);

    const intentRes = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ items: [{ listingId: listing._id.toString(), quantity: 1 }], shippingAddress: BUYER_ADDRESS, buyerCountry: 'US' });
    expect(intentRes.status).toBe(200);

    await request(app)
      .post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ paymentIntentId: intentRes.body.paymentIntentId })
      .expect(200);

    await User.updateOne({ _id: seller._id }, { $set: { shippingAddress: {} } });

    const res = await request(app)
      .post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        paymentIntentId: intentRes.body.paymentIntentId,
        listingId: listing._id.toString(),
        shippingAddress: BUYER_ADDRESS,
      });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SELLER_SHIP_FROM_MISSING');
    expect(await Transaction.findOne({ buyer: buyer._id, listing: listing._id })).toBeNull();
  });
});
