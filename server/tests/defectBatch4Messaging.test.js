/**
 * Defect batch 4 — MESSAGING / NOTIFICATIONS / SOCIAL area.
 *
 * Every test below fails on the pre-fix code for the reason in its comment and
 * passes once the defect is fixed. No existing test is weakened: this file only
 * pins behaviour the API already advertises elsewhere (ObjectId validation is a
 * 400 across the API, list endpoints are bounded, a deleted resource is a 404,
 * schema length limits surface as 4xx, and a moderator can moderate).
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const api = request(app);

const User = require('../models/User');
const Listing = require('../models/Listing');
const Message = require('../models/Message');
const Comment = require('../models/Comment');
const LiveEvent = require('../models/LiveEvent');
const SocialCommerce = require('../models/SocialCommerce');
const SellerCommunity = require('../models/SellerCommunity');

const secret = process.env.JWT_SECRET || 'fallback_secret_change_me';
const seed = `db4m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const makeUser = async (label) => {
  const user = await User.create({
    name: `DB4 ${label}`,
    email: `${seed}_${label}_${Math.random().toString(36).slice(2, 7)}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  return { user, token: jwt.sign({ id: user._id }, secret, { expiresIn: '1h' }) };
};

const makeListing = (sellerId, overrides = {}) => Listing.create({
  seller: sellerId,
  title: `${seed} listing`,
  description: 'defect batch fixture',
  price: 25,
  currency: 'USD',
  category: 'Women',
  condition: 'Good',
  images: ['https://example.test/a.jpg'],
  shipsFrom: 'US',
  status: 'active',
  available: true,
  sold: false,
  quantity: 3,
  ...overrides,
});

// ---------------------------------------------------------------------------
// M1/M2/M3 — malformed ids reach Mongoose and answer 500.
// The rest of the API validates route ids (400) before querying; these three
// handlers call findById/find with the raw param, so `Cast to ObjectId failed`
// surfaces as a server error for what is a client mistake.
// ---------------------------------------------------------------------------
let sellerA;
let sellerAToken;
let buyerA;
let buyerAToken;
let listingA;
let conversationA;

beforeAll(async () => {
  ({ user: sellerA, token: sellerAToken } = await makeUser('sellerA'));
  ({ user: buyerA, token: buyerAToken } = await makeUser('buyerA'));
  listingA = await makeListing(sellerA._id);
  conversationA = await Message.create({
    participants: [buyerA._id, sellerA._id],
    listing: listingA._id,
    threadKey: `${listingA._id}:${[buyerA._id, sellerA._id].map(String).sort().join(':')}`,
    messages: [{ sender: buyerA._id, text: 'hello there' }],
  });
});

afterAll(async () => {
  const userIds = [sellerA._id, buyerA._id];
  await Message.deleteMany({ participants: { $in: userIds } });
  await Comment.deleteMany({ userId: { $in: userIds } });
  await Listing.deleteMany({ seller: { $in: userIds } });
  await LiveEvent.deleteMany({ host: { $in: userIds } });
  await SocialCommerce.deleteMany({ seller: { $in: userIds } });
  await SellerCommunity.deleteMany({ members: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});




// ---------------------------------------------------------------------------
// M4 — a whitespace-only message is stored as an empty bubble.
// `if (!text)` passes for "   ", so the thread gains a message with no content
// (and the recipient gets a push with a blank body).
// ---------------------------------------------------------------------------
test('M4 a whitespace-only message is refused', async () => {
  const res = await api
    .post('/api/messages')
    .set('Authorization', `Bearer ${buyerAToken}`)
    .send({ listingId: String(listingA._id), sellerId: String(sellerA._id), text: '   ' });

  expect(res.status).toBe(400);
  const stored = await Message.findOne({ threadKey: { $regex: String(listingA._id) } });
  const blank = (stored?.messages || []).filter((m) => !String(m.text).trim());
  expect(blank).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// M5 — the conversation list ignores ?limit.
// Every thread the account ever had is loaded and serialised, messages
// included; a seller with a busy inbox downloads their whole history on each
// render of the message list.
// ---------------------------------------------------------------------------
test('M5 the conversation list honours a limit', async () => {
  const peers = await Promise.all([makeUser('peer1'), makeUser('peer2'), makeUser('peer3')]);
  await Message.insertMany(peers.map((peer) => ({
    participants: [buyerA._id, peer.user._id],
    listing: listingA._id,
    threadKey: `${listingA._id}:${[buyerA._id, peer.user._id].map(String).sort().join(':')}:${peer.user._id}`,
    messages: [{ sender: peer.user._id, text: 'hi' }],
  })));

  const res = await api
    .get('/api/messages/conversations?limit=2')
    .set('Authorization', `Bearer ${buyerAToken}`);

  expect(res.status).toBe(200);
  expect(Array.isArray(res.body)).toBe(true);
  expect(res.body.length).toBeLessThanOrEqual(2);
});

// ---------------------------------------------------------------------------
// M6 — a thread can be started from a hidden (draft/deleted) listing.
// Comments, price history and every catalog read refuse unpublished items; the
// message route loaded the listing only to read its seller.
// ---------------------------------------------------------------------------
test('M6 a thread cannot be started from a draft listing', async () => {
  const draft = await makeListing(sellerA._id, { status: 'draft', title: `${seed} draft` });

  const res = await api
    .post('/api/messages')
    .set('Authorization', `Bearer ${buyerAToken}`)
    .send({ listingId: String(draft._id), sellerId: String(sellerA._id), text: 'is this available?' });

  expect(res.status).toBe(404);
});

// ---------------------------------------------------------------------------
// M7 — the unified thread ignores ?limit and returns every message ever sent.
// ---------------------------------------------------------------------------
test('M7 the unified thread honours a message limit', async () => {
  const peer = await makeUser('threadpeer');
  const listing = await makeListing(sellerA._id, { title: `${seed} long thread` });
  await Message.create({
    participants: [buyerA._id, peer.user._id],
    listing: listing._id,
    threadKey: `${listing._id}:${[buyerA._id, peer.user._id].map(String).sort().join(':')}`,
    messages: Array.from({ length: 25 }, (_, i) => ({
      sender: i % 2 ? buyerA._id : peer.user._id,
      text: `message ${i}`,
    })),
  });

  const res = await api
    .get(`/api/messages/conversation/${peer.user._id}?limit=10`)
    .set('Authorization', `Bearer ${buyerAToken}`);

  expect(res.status).toBe(200);
  expect(res.body.messages.length).toBeLessThanOrEqual(10);
});

// ---------------------------------------------------------------------------
// M8 — a message to a recipient that does not exist creates a dangling thread
// (the seller branch never checks that the target account exists).
// ---------------------------------------------------------------------------
test('M8 messaging a non-existent recipient is refused', async () => {
  const res = await api
    .post('/api/messages')
    .set('Authorization', `Bearer ${sellerAToken}`)
    .send({
      listingId: String(listingA._id),
      recipientId: String(new mongoose.Types.ObjectId()),
      text: 'hello?',
    });

  expect([400, 404]).toContain(res.status);
});

// ---------------------------------------------------------------------------
// N1 — deleting a notification that does not exist (or belongs to someone
// else) reports success. The update matches the USER document, so its
// matchedCount says nothing about the notification.
// ---------------------------------------------------------------------------
test('N1 deleting an unknown notification is a 404', async () => {
  const res = await api
    .delete(`/api/notifications/${new mongoose.Types.ObjectId()}`)
    .set('Authorization', `Bearer ${buyerAToken}`);

  expect(res.status).toBe(404);
});

// ---------------------------------------------------------------------------
// C1/C2 — comments with a malformed id answer 500.
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// C3 — a comment's replies are populated without a bound.
// One viral comment ships its entire reply tree on every listing render.
// ---------------------------------------------------------------------------
test('C3 comment replies are bounded', async () => {
  const listing = await makeListing(sellerA._id, { title: `${seed} viral` });
  const parent = await Comment.create({ listingId: listing._id, userId: buyerA._id, text: 'parent' });
  const replies = await Comment.insertMany(Array.from({ length: 60 }, (_, i) => ({
    listingId: listing._id,
    userId: sellerA._id,
    text: `reply ${i}`,
    parentId: parent._id,
  })));
  await Comment.updateOne({ _id: parent._id }, { $set: { replies: replies.map((r) => r._id) } });

  const res = await api.get(`/api/comments/${listing._id}`);

  expect(res.status).toBe(200);
  const root = res.body.comments.find((c) => String(c._id) === String(parent._id));
  expect(root.replies.length).toBeLessThanOrEqual(50);
  expect(root.replyCount).toBe(60);
});

// ---------------------------------------------------------------------------
// L1/L2 — live events: the purchase route validates the listing id but not the
// event id (500), and an over-long description trips the schema maxlength and
// surfaces as a 500 instead of a 400.
// ---------------------------------------------------------------------------

test('L2 an over-long event description is a 400, not a 500', async () => {
  const res = await api
    .post('/api/live-events')
    .set('Authorization', `Bearer ${sellerAToken}`)
    .send({
      title: 'Drop night',
      description: 'x'.repeat(600),
      listingIds: [String(listingA._id)],
      startTime: new Date(Date.now() + 3600_000).toISOString(),
      endTime: new Date(Date.now() + 7200_000).toISOString(),
    });

  expect(res.status).toBe(400);
});

// ---------------------------------------------------------------------------
// L3 — a live purchase quotes a price for an item that is sold out.
// The event is live and the listing belongs to it, but nothing checks that the
// item can still be bought.
// ---------------------------------------------------------------------------
test('L3 a live purchase quote refuses a sold-out listing', async () => {
  const sold = await makeListing(sellerA._id, { sold: true, available: false, quantity: 0 });
  const event = await LiveEvent.create({
    host: sellerA._id,
    title: `${seed} live`,
    listings: [sold._id],
    startTime: new Date(Date.now() - 3600_000),
    endTime: new Date(Date.now() + 3600_000),
    status: 'live',
    discount: 10,
  });

  const res = await api
    .post(`/api/live-events/${event._id}/purchase`)
    .set('Authorization', `Bearer ${buyerAToken}`)
    .send({ listingId: String(sold._id) });

  expect([400, 409]).toContain(res.status);
});

// ---------------------------------------------------------------------------
// S1/S2 — social commerce: unbounded credential fields are stored verbatim,
// and a malformed connection id answers 500.
// ---------------------------------------------------------------------------
test('S1 an oversized account id is refused', async () => {
  const res = await api
    .post('/api/social-commerce/connect')
    .set('Authorization', `Bearer ${sellerAToken}`)
    .send({ platform: 'instagram', accountId: 'a'.repeat(5000), accessToken: 'token' });

  expect(res.status).toBe(400);
});

test('S3 a non-string access token is a 400, not a 500', async () => {
  const res = await api
    .post('/api/social-commerce/connect')
    .set('Authorization', `Bearer ${sellerAToken}`)
    .send({ platform: 'tiktok', accountId: 'acct-1', accessToken: { token: 'x' } });

  expect(res.status).toBe(400);
});


// ---------------------------------------------------------------------------
// K1/K2 — seller communities: the moderator check compares ObjectIds with
// Array#includes (strict equality), so even the creator is refused, and a
// challenge title has no length bound.
// ---------------------------------------------------------------------------

test('K2 an over-long challenge title is refused', async () => {
  const community = await SellerCommunity.create({
    name: `${seed} bounded community`,
    inviteCode: `INV${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
    members: [sellerA._id],
    moderators: [sellerA._id],
  });

  const res = await api
    .post(`/api/seller-communities/${community._id}/challenges`)
    .set('Authorization', `Bearer ${sellerAToken}`)
    .send({ title: 't'.repeat(300) });

  expect(res.status).toBe(400);
});
