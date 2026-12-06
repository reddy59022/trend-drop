/**
 * Defect batch 7 — loyalty, referrals, shop boost, seller communities,
 * subscription entitlements and wishlist alert fan-out.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents (each was red first).
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const LoyaltyProgram = require('../models/LoyaltyProgram');
const ShopBoost = require('../models/ShopBoost');
const SellerCommunity = require('../models/SellerCommunity');
const Subscription = require('../models/Subscription');
const Wishlist = require('../models/Wishlist');
const { sellerReadyFields } = require('./support/sellerReady');
const { sellerPlatformFeePercent } = require('../services/subscriptionEntitlements');
const { notifyWishlisters } = require('../services/wishlistAlerts');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b7g_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
let seq = 0;

const tokenFor = (user) => jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
const emailFor = (tag) => {
  seq += 1;
  return `${tag}_${RUN}_${seq}@batch7.invalid`;
};

const createdUserIds = [];
const createdListingIds = [];
const createdCommunityIds = [];

const makeUser = async (tag, overrides = {}) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name: `Batch7 ${tag}`,
    email: emailFor(tag),
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    ...overrides,
  });
  createdUserIds.push(user._id);
  return user;
};

const makeListing = async (seller, overrides = {}) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: 'Batch 7 growth fixture',
    description: 'Fixture',
    price: 100,
    category: 'Women',
    condition: 'Good',
    images: ['https://example.com/b7g.jpg'],
    quantity: 1,
    available: true,
    sold: false,
    status: 'active',
    currency: 'USD',
    ...overrides,
  });
  createdListingIds.push(listing._id);
  return listing;
};

let seller;
let sellerToken;
let buyer;
let buyerToken;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await makeUser('seller');
  sellerToken = tokenFor(seller);
  buyer = await makeUser('buyer');
  buyerToken = tokenFor(buyer);
});

afterAll(async () => {
  await Promise.all([
    LoyaltyProgram.deleteMany({ user: { $in: createdUserIds } }),
    ShopBoost.deleteMany({ seller: { $in: createdUserIds } }),
    SellerCommunity.deleteMany({ _id: { $in: createdCommunityIds } }),
    Subscription.deleteMany({ seller: { $in: createdUserIds } }),
    Wishlist.deleteMany({ user: { $in: createdUserIds } }),
    Listing.deleteMany({ _id: { $in: createdListingIds } }),
  ]);
  await User.deleteMany({ _id: { $in: createdUserIds } });
});

describe('Defect batch 7 — growth, loyalty and communities', () => {
  test('B7G.2 the loyalty status response does not ship the entire ledger', async () => {
    // Defect: GET /api/loyalty spread the whole document, so a long-standing
    // member downloaded every ledger row on every page load.
    await LoyaltyProgram.deleteOne({ user: buyer._id });
    const history = Array.from({ length: 120 }, (_, i) => ({
      amount: 1,
      reason: 'purchase',
      createdAt: new Date(Date.now() + i),
    }));
    await LoyaltyProgram.create({ user: buyer._id, points: 120, tier: 'Silver', pointsHistory: history });

    const res = await request(app)
      .get('/api/loyalty')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.points).toBe(120);
    expect(res.body.pointsHistory.length).toBeLessThanOrEqual(50);
    // The retained window is the most recent activity.
    expect(res.body.pointsHistory[res.body.pointsHistory.length - 1].createdAt)
      .toBe(new Date(history[history.length - 1].createdAt).toISOString());
  });

  test('B7G.3 loyalty history is bounded and honours an explicit limit', async () => {
    // Defect: GET /api/loyalty/history returned the entire ledger with no
    // limit, so the response grew without bound over an account's life.
    await LoyaltyProgram.deleteOne({ user: buyer._id });
    const history = Array.from({ length: 150 }, (_, i) => ({ amount: 1, reason: 'purchase' }));
    await LoyaltyProgram.create({ user: buyer._id, points: 150, tier: 'Silver', pointsHistory: history });

    const defaulted = await request(app)
      .get('/api/loyalty/history')
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(defaulted.status).toBe(200);
    expect(defaulted.body).toHaveLength(100);

    const small = await request(app)
      .get('/api/loyalty/history?limit=5')
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(small.body).toHaveLength(5);

    const huge = await request(app)
      .get('/api/loyalty/history?limit=100000')
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(huge.body.length).toBeLessThanOrEqual(500);
  });

  test('B7G.4 the public community list does not expose invite codes', async () => {
    // Defect: GET /api/seller-communities returned full documents, including
    // the inviteCode of every public community, to any signed-in account.
    const created = await request(app)
      .post('/api/seller-communities')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ name: `Public ${RUN}`, description: 'open' });
    expect(created.status).toBe(201);
    createdCommunityIds.push(created.body._id);
    expect(created.body.inviteCode).toBeDefined();

    const list = await request(app)
      .get('/api/seller-communities')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(list.status).toBe(200);
    const row = list.body.find((community) => String(community._id) === String(created.body._id));
    expect(row).toBeDefined();
    expect(row.inviteCode).toBeUndefined();
  });

  test('B7G.5 a challenge cannot end in the past', async () => {
    // Defect: endDate was only checked for parseability, so a moderator could
    // create a challenge that had already expired (impossible to complete).
    const created = await request(app)
      .post('/api/seller-communities')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ name: `Challenge ${RUN}` });
    expect(created.status).toBe(201);
    createdCommunityIds.push(created.body._id);

    const res = await request(app)
      .post(`/api/seller-communities/${created.body._id}/challenges`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ title: 'Already over', endDate: new Date(Date.now() - 86400000).toISOString() });

    expect(res.status).toBe(400);
    expect(await SellerCommunity.countDocuments({
      _id: created.body._id,
      'challenges.title': 'Already over',
    })).toBe(0);
  });

  test('B7G.6 community name and description are bounded', async () => {
    // Defect: neither field had a length bound, so an account could store
    // arbitrarily large text on a document every member downloads.
    const longName = await request(app)
      .post('/api/seller-communities')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ name: 'N'.repeat(500) });
    expect(longName.status).toBe(400);

    const longDescription = await request(app)
      .post('/api/seller-communities')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ name: `Bounded ${RUN}`, description: 'D'.repeat(5000) });
    expect(longDescription.status).toBe(400);
  });

  test('B7G.7 the same achievement cannot be awarded twice to one member', async () => {
    // Defect: duplicate awards stacked the leaderboard count for the same badge.
    const created = await request(app)
      .post('/api/seller-communities')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ name: `Badges ${RUN}` });
    expect(created.status).toBe(201);
    createdCommunityIds.push(created.body._id);

    await request(app)
      .post(`/api/seller-communities/${created.body._id}/join`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({});

    const first = await request(app)
      .post(`/api/seller-communities/${created.body._id}/achievements`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ memberId: String(buyer._id), badge: 'First Sale' });
    expect(first.status).toBe(200);

    const second = await request(app)
      .post(`/api/seller-communities/${created.body._id}/achievements`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ memberId: String(buyer._id), badge: 'First Sale' });
    expect(second.status).toBe(400);
  });

  test('B7G.8 a paid shop-boost period reaches the listings it boosts', async () => {
    // Defect: POST /api/shop-boost accepted durationDays up to 90 but applied
    // the fixed 30-day endDate to every listing, so a 90-day purchase stopped
    // surfacing boosted items on day 30.
    const shopSeller = await makeUser('shopseller');
    const shopToken = tokenFor(shopSeller);
    const listing = await makeListing(shopSeller);

    const res = await request(app)
      .post('/api/shop-boost')
      .set('Authorization', `Bearer ${shopToken}`)
      .send({ durationDays: 90 });
    expect(res.status).toBe(200);

    const boosted = await Listing.findById(listing._id);
    expect(boosted.boost.active).toBe(true);
    const remainingDays = (new Date(boosted.boost.endDate).getTime() - Date.now()) / 86400000;
    expect(remainingDays).toBeGreaterThan(80);
  });

  test('B7G.9 the first shop-boost status read is race-safe', async () => {
    // Defect: GET /api/shop-boost did findOne-then-create; concurrent first
    // reads raced the unique seller index and one answered 500.
    const racer = await makeUser('boostracer');
    const racerToken = tokenFor(racer);
    await ShopBoost.deleteMany({ seller: racer._id });

    const [first, second] = await Promise.all([
      request(app).get('/api/shop-boost').set('Authorization', `Bearer ${racerToken}`),
      request(app).get('/api/shop-boost').set('Authorization', `Bearer ${racerToken}`),
    ]);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await ShopBoost.countDocuments({ seller: racer._id })).toBe(1);
  });

  test('B7G.10 wishlist fan-out keeps each inbox bounded', async () => {
    // Defect: the alert fan-out pushed without a cap, so a popular listing
    // grew every watcher's embedded notifications array without limit.
    const watcher = await makeUser('watcher');
    const watchedListing = await makeListing(seller);
    const seed = Array.from({ length: 250 }, () => ({
      type: 'system',
      message: 'older notification',
      read: true,
      createdAt: new Date(),
    }));
    await User.updateOne(
      { _id: watcher._id },
      { $push: { notifications: { $each: seed } } },
    );
    await Wishlist.create({ user: watcher._id, items: [{ listing: watchedListing._id }] });

    const notified = await notifyWishlisters(watchedListing._id, {
      type: 'priceDrop',
      message: 'Price dropped',
    });
    expect(notified).toBe(1);

    const after = await User.findById(watcher._id);
    expect(after.notifications.length).toBeLessThanOrEqual(200);
    expect(after.notifications[0].type).toBe('priceDrop');
  });

  test('B7G.11 a cancelled plan keeps its paid-for period', async () => {
    // Defect: entitlement only looked at status 'active', so a seller who
    // cancelled at period end lost the reduced fee they had already paid for.
    await Subscription.deleteMany({ seller: buyer._id });

    await Subscription.create({
      seller: buyer._id,
      tier: 'pro',
      status: 'cancelled',
      paymentIntentId: 'pi_b7g_cancelled',
      endDate: new Date(Date.now() + 5 * 86400000),
    });
    expect(await sellerPlatformFeePercent(buyer._id)).toBe(5);

    await Subscription.deleteMany({ seller: buyer._id });
    await Subscription.create({
      seller: buyer._id,
      tier: 'pro',
      status: 'cancelled',
      paymentIntentId: 'pi_b7g_cancelled_old',
      endDate: new Date(Date.now() - 1000),
    });
    expect(await sellerPlatformFeePercent(buyer._id)).toBe(8);
  });
});
