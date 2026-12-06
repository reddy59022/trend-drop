/**
 * Defect batch 6 — realtime & messaging.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents (see each test's comment for the defect).
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Message = require('../models/Message');
const LiveEvent = require('../models/LiveEvent');
const Video = require('../models/Video');
const PushDevice = require('../models/PushDevice');
const pushService = require('../services/pushService');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b6r_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
let seq = 0;

let seller;
let buyer;
let other;
let sellerToken;
let buyerToken;
let otherToken;
let listing;

const mkUser = async (name) => {
  seq += 1;
  return User.create({
    name,
    email: `${name.toLowerCase()}_${RUN}_${seq}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await mkUser('B6 Seller');
  buyer = await mkUser('B6 Buyer');
  other = await mkUser('B6 Other');
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '30d' });
  otherToken = jwt.sign({ id: other._id }, SECRET, { expiresIn: '30d' });
  listing = await Listing.create({
    title: `B6 realtime item ${RUN}`,
    description: 'For defect batch 6',
    price: 100,
    category: 'Men',
    condition: 'New with tags',
    images: ['https://example.com/b6.jpg'],
    seller: seller._id,
    quantity: 3,
    currency: 'USD',
    status: 'active',
  });
});

afterAll(async () => {
  await Promise.all([
    Message.deleteMany({ listing: listing && listing._id }),
    Video.deleteMany({ seller: seller && seller._id }),
    LiveEvent.deleteMany({ host: seller && seller._id }),
    PushDevice.deleteMany({ token: { $regex: `^b6tok_${RUN}` } }),
  ]);
  if (listing) await Listing.deleteOne({ _id: listing._id });
  await User.deleteMany({ _id: { $in: [seller, buyer, other].filter(Boolean).map((u) => u._id) } });
});

describe('Defect batch 6 — realtime & messaging', () => {
  test('B6R.1 legacy listing-scoped thread rejects a malformed listingId with 400, not 500', async () => {
    // Defect: the global ObjectId guard only sees the first capture group on
    // /api/messages/conversation/:userId/:listingId, so the listingId reached
    // Mongoose unvalidated and threw a CastError (500).
    const res = await request(app)
      .get(`/api/messages/conversation/${seller._id}/not-a-listing-id`)
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(res.status).toBe(400);
  });

  test('B6R.2 opening a conversation with your own user id is rejected', async () => {
    // Defect: `participants: { $all: [me, me] }` matches ANY thread the caller
    // is in, so asking for a conversation with yourself returned a thread with
    // somebody else — and marked that thread read.
    await Message.create({
      participants: [buyer._id, seller._id],
      listing: listing._id,
      threadKey: `${listing._id}:${[String(buyer._id), String(seller._id)].sort().join(':')}`,
      messages: [{ sender: seller._id, text: 'hello there' }],
    });

    const res = await request(app)
      .get(`/api/messages/conversation/${buyer._id}`)
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(res.status).toBe(400);

    const thread = await Message.findOne({ listing: listing._id });
    expect(thread.messages[0].read).toBe(false);
  });

  test('B6R.3 creating a live event accepts duplicate listingIds', async () => {
    // Defect: `listings.length === listingIds.length` counted the duplicate,
    // so an honest host who picked the same item twice got a false 403.
    const start = new Date(Date.now() + 60 * 60 * 1000);
    const res = await request(app)
      .post('/api/live-events')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({
        title: 'Duplicate pick event',
        listingIds: [String(listing._id), String(listing._id)],
        startTime: start.toISOString(),
        endTime: new Date(start.getTime() + 60 * 60 * 1000).toISOString(),
      });
    expect(res.status).toBe(201);
    expect(res.body.listings).toHaveLength(1);
  });

  test('B6R.4 live purchase quote refuses a deleted listing', async () => {
    // Defect: the live quote only checked sold/quantity, so a deleted (or
    // draft) listing was still quoted and discounted during the event.
    const draft = await Listing.create({
      title: `B6 deleted item ${RUN}`,
      description: 'hidden',
      price: 50,
      category: 'Men',
      condition: 'New with tags',
      seller: seller._id,
      quantity: 1,
      currency: 'USD',
      status: 'deleted',
    });
    const start = new Date(Date.now() - 5 * 60 * 1000);
    const event = await LiveEvent.create({
      host: seller._id,
      title: 'Deleted listing event',
      listings: [draft._id],
      startTime: start,
      endTime: new Date(Date.now() + 60 * 60 * 1000),
      status: 'live',
      discount: 10,
    });

    const res = await request(app)
      .post(`/api/live-events/${event._id}/purchase`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ listingId: String(draft._id) });
    expect(res.status).toBe(409);
    await Listing.deleteOne({ _id: draft._id });
  });

  test('B6R.5 a private or non-active video is not readable by another user', async () => {
    // Defect: GET /api/video-shopping/:id returned any video to any signed-in
    // user, including unlisted (isPublic false) and unprocessed/rejected ones.
    const video = await Video.create({
      listing: listing._id,
      seller: seller._id,
      videoUrl: 'https://example.com/private.mp4',
      isPublic: false,
      status: 'active',
    });

    const res = await request(app)
      .get(`/api/video-shopping/${video._id}`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(res.status).toBe(404);
  });

  test('B6R.6 updating a video rejects a non-http thumbnail and a negative duration', async () => {
    // Defect: PUT /api/video-shopping/:id type-checked these fields but never
    // validated their value, so `javascript:` URLs and negative durations were
    // stored (and served back to viewers).
    const video = await Video.create({
      listing: listing._id,
      seller: seller._id,
      videoUrl: 'https://example.com/clip.mp4',
      isPublic: true,
      status: 'active',
    });

    const badThumb = await request(app)
      .put(`/api/video-shopping/${video._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ thumbnailUrl: 'javascript:alert(1)' });
    expect(badThumb.status).toBe(400);

    const badDuration = await request(app)
      .put(`/api/video-shopping/${video._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ duration: -5 });
    expect(badDuration.status).toBe(400);
  });

  test('B6R.7 a push token cannot be reassigned to another account', async () => {
    // Defect: registerDevice upserted on `{ token }` alone, so any signed-in
    // account could claim another user's device token and silently receive
    // (and divert) that device's pushes.
    const token = `b6tok_${RUN}_takeover`;
    await pushService.registerDevice(seller._id, { token, platform: 'Android' });

    await expect(
      pushService.registerDevice(buyer._id, { token, platform: 'Android' }),
    ).rejects.toMatchObject({ status: 409 });

    const device = await PushDevice.findOne({ token });
    expect(String(device.userId)).toBe(String(seller._id));
  });

  test('B6R.10 mobile push-token registration surfaces a token takeover as 409, not 500', async () => {
    // Defect: routes/mobile.js only translated error.status === 400, so the new
    // 409 from registerDevice was swallowed into a generic 500 (and it also
    // defaulted a missing platform to Android, hiding client errors).
    const token = `b6tok_${RUN}_mobile`;
    await pushService.registerDevice(seller._id, { token, platform: 'iOS' });

    const takeover = await request(app)
      .post('/api/mobile/push-token')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ token, platform: 'iOS' });
    expect(takeover.status).toBe(409);

    const missingPlatform = await request(app)
      .post('/api/mobile/push-token')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ token: `b6tok_${RUN}_noplat` });
    expect(missingPlatform.status).toBe(400);
  });

  test('B6R.8 a non-numeric least price while auto-respond is off is a 400, not a 500', async () => {
    // Defect: parseAutoRespondBody turns 'abc' into NaN, and the disabled
    // branch of buildAutoRespondForUpdate copied that NaN into the update,
    // where Mongoose failed to cast it and the route answered 500.
    const res = await request(app)
      .put(`/api/listings/${listing._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ autoRespondEnabled: false, autoRespondMinPrice: 'abc' });
    expect(res.status).toBe(400);
  });

  test('B6R.9 an over-long auto-respond message is rejected instead of stored', async () => {
    // Defect: autoRespondMessage had no length bound; a client could store an
    // arbitrarily large message on every listing (and ship it in every read).
    const res = await request(app)
      .put(`/api/listings/${listing._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({
        autoRespondEnabled: true,
        autoRespondMinPrice: 50,
        autoRespondMessage: 'x'.repeat(2000),
      });
    expect(res.status).toBe(400);
  });
});
