/**
 * R66 — platform integrity round (accounts, comments, listings, inventory, cron).
 *
 * Every case below failed on the previous code with either a 500, a silent
 * lost write, or a money-moving action on an item nobody can buy.
 *
 * R66.1  GET /api/users/search returned soft-deleted ("Deleted User") accounts.
 * R66.2  GET /api/users/:id still served a deleted account's profile.
 * R66.3  POST /api/users/:id/follow followed a deleted account.
 * R66.4  GET /api/users/:id/followers listed deleted accounts.
 * R66.5  POST /api/listings/:id/comment 500'd on a legacy listing (full-document
 *        save re-validated seeded fields such as weight < 0.1) after the
 *        comment had already been written.
 * R66.6  The same handler's seller notification used unshift + save(), so a
 *        legacy seller document threw and the notification was lost.
 * R66.7  DELETE /api/listings/:id/comments/:commentId 500'd on a malformed id
 *        (DocumentArray#id casts and throws) instead of answering 400.
 * R66.8  DELETE /api/listings/:id removed a listing that a SCHEDULED auction
 *        still references (only 'active' auctions were blocked).
 * R66.9  POST /api/listings/:id/boost boosted a draft/out-of-stock listing,
 *        charging the seller for placement nobody can see.
 * R66.10 PUT /api/inventory/:id/auto-reorder replaced the whole subdocument,
 *        so a partial patch reset `enabled` and erased the supplier.
 * R66.11 The daily token cleanup never cleared expired password-reset tokens.
 * R66.12 GET /api/listings/:id 500'd for a signed-in viewer when the seller
 *        document no longer exists (null dereference).
 */
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Inventory = require('../models/Inventory');
const Auction = require('../models/Auction');
const { getJwtSecret } = require('../config/security');
const { cleanExpiredTokens } = require('../config/cron');

const JWT_SECRET = getJwtSecret();
const tokenFor = (id) => jwt.sign({ id }, JWT_SECRET, { expiresIn: '30d' });
const RUN = `r66_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

const createdUsers = [];
const createdListings = [];
const createdInventory = [];
const createdAuctions = [];
let seq = 0;

const makeUser = async (label, overrides = {}) => {
  const user = await User.create({
    name: `R66 ${label} ${RUN}`,
    email: `r66_${label}_${RUN}_${++seq}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    ...overrides,
  });
  createdUsers.push(user._id);
  return user;
};

const makeListing = async (seller, overrides = {}) => {
  const listing = await Listing.create({
    title: `R66 item ${RUN} ${++seq}`,
    description: 'Fixture',
    price: 40,
    category: 'Women',
    condition: 'Good',
    images: ['https://example.com/r66.jpg'],
    seller: seller._id || seller,
    quantity: 1,
    status: 'active',
    available: true,
    sold: false,
    ...overrides,
  });
  createdListings.push(listing._id);
  return listing;
};

const asUser = (user) => ({ Authorization: `Bearer ${tokenFor(user._id)}` });

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  await Auction.deleteMany({ _id: { $in: createdAuctions } });
  await Inventory.deleteMany({ _id: { $in: createdInventory } });
  await Listing.deleteMany({ _id: { $in: createdListings } });
  await User.deleteMany({ _id: { $in: createdUsers } });
});

describe('R66 — deleted accounts disappear from discovery and social routes', () => {
  test('R66.1 user search does not return soft-deleted accounts', async () => {
    // Short labels: makeUser already appends RUN, and `name` caps at 50 chars.
    const ghost = await makeUser('GhostSearch');
    const live = await makeUser('LiveSearch');
    await User.updateOne({ _id: ghost._id }, { $set: { deletedAt: new Date() } });

    const res = await request(app).get('/api/users/search').query({ q: 'Search' });

    expect(res.status).toBe(200);
    const ids = res.body.map((u) => String(u._id));
    expect(ids).toContain(String(live._id));
    expect(ids).not.toContain(String(ghost._id));
  });

  test('R66.2 a deleted account has no public profile', async () => {
    const ghost = await makeUser('profiledeleted');
    await User.updateOne({ _id: ghost._id }, { $set: { deletedAt: new Date() } });

    const res = await request(app).get(`/api/users/${ghost._id}`);

    expect(res.status).toBe(404);
    expect(res.body.user).toBeFalsy();
  });

  test('R66.3 a deleted account cannot be followed', async () => {
    const target = await makeUser('followdeleted');
    const follower = await makeUser('follower');
    await User.updateOne({ _id: target._id }, { $set: { deletedAt: new Date() } });

    const res = await request(app)
      .post(`/api/users/${target._id}/follow`)
      .set(asUser(follower));

    expect(res.status).toBe(404);
    const reloaded = await User.findById(target._id).lean();
    expect((reloaded.followers || []).map(String)).not.toContain(String(follower._id));
  });

  test('R66.4 a deleted follower is not listed on the seller profile', async () => {
    const seller = await makeUser('followerlist');
    const gone = await makeUser('gonelist');
    await User.updateOne({ _id: seller._id }, { $addToSet: { followers: gone._id } });
    await User.updateOne({ _id: gone._id }, { $set: { deletedAt: new Date() } });

    const res = await request(app).get(`/api/users/${seller._id}/followers`);

    expect(res.status).toBe(200);
    expect(res.body.map((u) => String(u._id))).not.toContain(String(gone._id));
  });
});

describe('R66 — listing comments never 500 and never lose the seller notification', () => {
  test('R66.5 commenting on a legacy listing succeeds and stores the comment', async () => {
    const seller = await makeUser('legacylisting');
    const listing = await makeListing(seller);
    // Seeded listings carry weight below the schema minimum; a full-document
    // save() re-validates it and used to throw after the comment was written.
    await Listing.collection.updateOne({ _id: listing._id }, { $set: { weight: 0.05 } });
    const commenter = await makeUser('commenter');

    const res = await request(app)
      .post(`/api/listings/${listing._id}/comment`)
      .set(asUser(commenter))
      .send({ text: 'Is this still available?' });

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.some((c) => c.text === 'Is this still available?')).toBe(true);
    const stored = await Listing.findById(listing._id).lean();
    expect(stored.comments.some((c) => c.text === 'Is this still available?')).toBe(true);
  });

  test('R66.6 the seller notification survives a legacy seller document', async () => {
    const seller = await makeUser('legacyseller');
    const listing = await makeListing(seller);
    // A legacy value that fails full-document validation on save().
    await User.collection.updateOne({ _id: seller._id }, { $set: { 'stats.strikes': 'not-a-number' } });
    const commenter = await makeUser('commenter2');

    const res = await request(app)
      .post(`/api/listings/${listing._id}/comment`)
      .set(asUser(commenter))
      .send({ text: 'Lovely piece' });

    expect(res.status).toBe(200);
    const notified = await User.findById(seller._id).lean();
    expect((notified.notifications || []).some(
      (n) => n.type === 'comment' && String(n.from) === String(commenter._id),
    )).toBe(true);
  });

  test('R66.7 deleting a comment with a malformed id answers 400, not 500', async () => {
    const seller = await makeUser('badcommentid');
    const listing = await makeListing(seller);

    const res = await request(app)
      .delete(`/api/listings/${listing._id}/comments/not-an-object-id`)
      .set(asUser(seller));

    expect(res.status).toBe(400);
  });
});

describe('R66 — listings cannot be sold for placement or deleted out from under an auction', () => {
  test('R66.8 a listing referenced by a scheduled auction cannot be deleted', async () => {
    const seller = await makeUser('auctionblock');
    const listing = await makeListing(seller);
    const auction = await Auction.create({
      listing: listing._id,
      seller: seller._id,
      startTime: new Date(Date.now() + 60 * 60 * 1000),
      endTime: new Date(Date.now() + 2 * 60 * 60 * 1000),
      status: 'scheduled',
    });
    createdAuctions.push(auction._id);

    const res = await request(app)
      .delete(`/api/listings/${listing._id}`)
      .set(asUser(seller));

    expect(res.status).toBe(400);
    expect(await Listing.exists({ _id: listing._id })).toBeTruthy();
  });

  test('R66.9 a draft listing cannot be boosted', async () => {
    const seller = await makeUser('draftboost');
    const listing = await makeListing(seller, { status: 'draft', available: false });

    const res = await request(app)
      .post(`/api/listings/${listing._id}/boost`)
      .set(asUser(seller))
      .send({ tier: 'standard' });

    expect(res.status).toBe(400);
    const reloaded = await Listing.findById(listing._id).lean();
    expect(Boolean(reloaded.boost && reloaded.boost.active)).toBe(false);
  });
});

describe('R66 — partial updates keep the rest of the record', () => {
  test('R66.10 a partial auto-reorder patch preserves enabled and supplier', async () => {
    const seller = await makeUser('invpatch');
    const listing = await makeListing(seller);
    const item = await Inventory.create({
      seller: seller._id,
      listing: listing._id,
      quantity: 10,
      autoReorder: { enabled: true, quantity: 5, supplier: 'ACME' },
    });
    createdInventory.push(item._id);

    const res = await request(app)
      .put(`/api/inventory/${item._id}/auto-reorder`)
      .set(asUser(seller))
      .send({ quantity: 20 });

    expect(res.status).toBe(200);
    expect(res.body.autoReorder.enabled).toBe(true);
    expect(res.body.autoReorder.supplier).toBe('ACME');
    expect(res.body.autoReorder.quantity).toBe(20);
  });

  test('R66.10b an empty auto-reorder patch is a 400, not a silent rewrite', async () => {
    const seller = await makeUser('invempty');
    const listing = await makeListing(seller);
    const item = await Inventory.create({
      seller: seller._id,
      listing: listing._id,
      quantity: 10,
      autoReorder: { enabled: true, quantity: 5, supplier: 'ACME' },
    });
    createdInventory.push(item._id);

    const res = await request(app)
      .put(`/api/inventory/${item._id}/auto-reorder`)
      .set(asUser(seller))
      .send({});

    expect(res.status).toBe(400);
    const stored = await Inventory.findById(item._id);
    expect(stored.autoReorder.enabled).toBe(true);
    expect(stored.autoReorder.supplier).toBe('ACME');
  });
});

describe('R66 — housekeeping and orphan-safe reads', () => {
  test('R66.11 the daily token cleanup clears expired password-reset tokens', async () => {
    const user = await makeUser('resetexpiry');
    await User.collection.updateOne({ _id: user._id }, {
      $set: {
        passwordResetToken: 'stale-token',
        passwordResetExpires: new Date(Date.now() - 60 * 1000),
      },
    });

    await cleanExpiredTokens();

    const reloaded = await User.findById(user._id).lean();
    expect(reloaded.passwordResetToken).toBeFalsy();
    expect(reloaded.passwordResetExpires).toBeFalsy();
  });

  test('R66.12 a listing whose seller no longer exists answers 404, not 500', async () => {
    const seller = await makeUser('orphanseller');
    const listing = await makeListing(seller);
    const viewer = await makeUser('orphanviewer');
    await User.deleteOne({ _id: seller._id });

    const res = await request(app)
      .get(`/api/listings/${listing._id}`)
      .set(asUser(viewer));

    expect(res.status).toBe(404);
  });
});
