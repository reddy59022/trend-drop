/**
 * Defect batch 11 — media / social / messaging / AI (media agent).
 *
 * Each test below failed against the code as it stood before the fix it
 * documents: engagement counters that could be inflated by one account and
 * lost under concurrency, unbounded create payloads, videos and showroom items
 * leaking hidden listings, a live-event quote served after the event ended,
 * replies that never notified the person replied to, trending hashtags built
 * from hidden listings, stale live events that still accepted joins or quotes,
 * and a simulated social sync whose stats grew on every press.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Video = require('../models/Video');
const Comment = require('../models/Comment');
const LiveEvent = require('../models/LiveEvent');
const ARShowroom = require('../models/ARShowroom');
const SocialCommerce = require('../models/SocialCommerce');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b11m${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
const api = request(app);
let seq = 0;

const mkUser = async (name) => {
  seq += 1;
  return User.create({
    name,
    email: `${name.toLowerCase().replace(/\s+/g, '')}_${RUN}_${seq}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
};
const tokenFor = (user) => jwt.sign({ id: user._id }, SECRET, { expiresIn: '1h' });
const authed = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });

const mkListing = (sellerId, overrides = {}) => Listing.create({
  title: `B11 media item ${RUN} ${++seq}`,
  description: 'Batch 11 listing',
  price: 50,
  category: 'Women',
  condition: 'Good',
  images: ['https://example.com/b11.jpg'],
  seller: sellerId,
  quantity: 2,
  currency: 'USD',
  status: 'active',
  ...overrides,
});

let seller;
let buyer;
let buyer2;
let listing;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await mkUser('B11 Seller');
  buyer = await mkUser('B11 Buyer');
  buyer2 = await mkUser('B11 Buyer Two');
  listing = await mkListing(seller._id);
});

afterAll(async () => {
  await mongoose.connection.close();
});

describe('video engagement', () => {
  test('B11M.1 one account cannot inflate a video like count', async () => {
    const video = await Video.create({
      listing: listing._id,
      seller: seller._id,
      videoUrl: 'https://example.com/b11-like.mp4',
      status: 'active',
    });

    const first = await api.post(`/api/video-shopping/${video._id}/like`).set(authed(buyer));
    expect(first.status).toBe(200);
    expect(first.body.likes).toBe(1);

    const second = await api.post(`/api/video-shopping/${video._id}/like`).set(authed(buyer));
    expect(second.status).toBe(200);
    expect(second.body.likes).toBe(1);

    const other = await api.post(`/api/video-shopping/${video._id}/like`).set(authed(buyer2));
    expect(other.status).toBe(200);
    expect(other.body.likes).toBe(2);
  });

  test('B11M.2 parallel shares are all counted, not lost to a save race', async () => {
    const video = await Video.create({
      listing: listing._id,
      seller: seller._id,
      videoUrl: 'https://example.com/b11-share.mp4',
      status: 'active',
    });

    const results = await Promise.all(
      [1, 2, 3, 4].map(() => api.post(`/api/video-shopping/${video._id}/share`).set(authed(buyer)))
    );
    expect(results.every((res) => res.status === 200)).toBe(true);

    const stored = await Video.findById(video._id).lean();
    expect(stored.analytics.shares).toBe(4);
  });
});

describe('video upload bounds and visibility', () => {
  test('B11M.3 the create path bounds title, description, tags and effects', async () => {
    const longTitle = await api
      .post('/api/video-shopping/upload')
      .set(authed(seller))
      .send({ listingId: listing._id, videoUrl: 'https://example.com/b11.mp4', title: 'x'.repeat(300) });
    expect(longTitle.status).toBe(400);

    const manyTags = await api
      .post('/api/video-shopping/upload')
      .set(authed(seller))
      .send({
        listingId: listing._id,
        videoUrl: 'https://example.com/b11.mp4',
        tags: Array.from({ length: 100 }, (_, i) => `tag-${i}`),
      });
    expect(manyTags.status).toBe(400);
  });

  test('B11M.4 a video cannot be attached to a draft or deleted listing', async () => {
    const draft = await mkListing(seller._id, { status: 'draft' });
    const res = await api
      .post('/api/video-shopping/upload')
      .set(authed(seller))
      .send({ listingId: draft._id, videoUrl: 'https://example.com/b11-draft.mp4' });
    expect(res.status).toBe(404);
  });

  test('B11M.5 the public feed drops videos whose listing became hidden', async () => {
    const doomed = await mkListing(seller._id);
    const video = await Video.create({
      listing: doomed._id,
      seller: seller._id,
      videoUrl: 'https://example.com/b11-hidden.mp4',
      isPublic: true,
      status: 'active',
    });
    await Listing.updateOne({ _id: doomed._id }, { $set: { status: 'deleted' } });

    const res = await api.get('/api/video-shopping/public').set(authed(buyer));
    expect(res.status).toBe(200);
    expect(res.body.map((entry) => String(entry._id))).not.toContain(String(video._id));
  });
});

describe('live event quotes', () => {
  test('B11M.6 a live event past its end time no longer quotes a discount', async () => {
    const event = await LiveEvent.create({
      host: seller._id,
      title: `B11 ended ${RUN}`,
      listings: [listing._id],
      startTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      endTime: new Date(Date.now() - 60 * 60 * 1000),
      status: 'live',
      discount: 20,
    });

    const res = await api
      .post(`/api/live-events/${event._id}/purchase`)
      .set(authed(buyer))
      .send({ listingId: listing._id });
    expect([400, 409]).toContain(res.status);
    expect(res.body.discountedPrice).toBeUndefined();
  });
});

describe('AR showrooms', () => {
  test('B11M.7 parallel showroom reads do not lose views', async () => {
    const room = await ARShowroom.create({ seller: seller._id, name: `B11 views ${RUN}`, roomType: 'closet' });

    const results = await Promise.all(
      [1, 2, 3].map(() => api.get(`/api/ar-showrooms/${room._id}`).set(authed(buyer)))
    );
    expect(results.every((res) => res.status === 200)).toBe(true);

    const stored = await ARShowroom.findById(room._id).lean();
    expect(stored.viewCount).toBe(3);
  });

  test('B11M.8 a showroom stops showing an item once its listing is deleted', async () => {
    const itemListing = await mkListing(seller._id);
    const room = await ARShowroom.create({
      seller: seller._id,
      name: `B11 items ${RUN}`,
      roomType: 'closet',
      items: [{ listing: itemListing._id }],
    });
    await Listing.updateOne({ _id: itemListing._id }, { $set: { status: 'deleted' } });

    const res = await api.get(`/api/ar-showrooms/${room._id}`).set(authed(buyer));
    expect(res.status).toBe(200);
    const visible = (res.body.items || []).filter((item) => item.listing);
    expect(visible).toHaveLength(0);
  });

  test('B11M.9 an array body is rejected instead of being a silent no-op', async () => {
    const room = await ARShowroom.create({ seller: seller._id, name: `B11 array ${RUN}`, roomType: 'closet' });
    const res = await api
      .put(`/api/ar-showrooms/${room._id}`)
      .set(authed(seller))
      .send([{ name: 'Not a body' }]);
    expect(res.status).toBe(400);
  });
});

describe('comments', () => {
  test('B11M.10 a reply notifies the author of the comment it answers', async () => {
    const parent = await Comment.create({
      listingId: listing._id,
      userId: buyer._id,
      text: `#b11 question ${RUN}`,
    });

    const res = await api
      .post(`/api/comments/${listing._id}`)
      .set(authed(buyer2))
      .send({ text: 'Here is the answer', parentId: parent._id });
    expect(res.status).toBe(201);

    const author = await User.findById(buyer._id).lean();
    const notified = (author.notifications || []).some(
      (n) => n.type === 'comment' && String(n.from) === String(buyer2._id)
    );
    expect(notified).toBe(true);
  });

  test('B11M.11 trending hashtags exclude comments on hidden listings', async () => {
    const hidden = await mkListing(seller._id);
    const tag = `b11tag${RUN}`.toLowerCase();
    for (let i = 0; i < 25; i += 1) {
      await Comment.create({
        listingId: hidden._id,
        userId: buyer._id,
        text: `#${tag} comment ${i}`,
      });
    }

    const before = await api.get('/api/comments/trending');
    expect(before.status).toBe(200);
    expect(before.body.map((entry) => entry.tag)).toContain(tag);

    await Listing.updateOne({ _id: hidden._id }, { $set: { status: 'deleted' } });

    const after = await api.get('/api/comments/trending');
    expect(after.status).toBe(200);
    expect(after.body.map((entry) => entry.tag)).not.toContain(tag);
  });
});

describe('live event access', () => {
  test('B11M.12 an event whose end time passed cannot be joined even if the status is stale', async () => {
    const event = await LiveEvent.create({
      host: seller._id,
      title: `B11 stale ${RUN}`,
      listings: [listing._id],
      startTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      endTime: new Date(Date.now() - 60 * 60 * 1000),
      status: 'scheduled',
    });

    const res = await api.post(`/api/live-events/${event._id}/join`).set(authed(buyer));
    expect(res.status).toBe(400);

    const stored = await LiveEvent.findById(event._id).lean();
    expect(stored.viewers.map(String)).not.toContain(String(buyer._id));
  });

  test('B11M.13 a scheduled event stream URL is not exposed to the public', async () => {
    const event = await LiveEvent.create({
      host: seller._id,
      title: `B11 stream ${RUN}`,
      listings: [listing._id],
      startTime: new Date(Date.now() + 60 * 60 * 1000),
      endTime: new Date(Date.now() + 2 * 60 * 60 * 1000),
      status: 'scheduled',
      streamUrl: `https://stream.example.com/${RUN}/secret-key`,
    });

    const anonymous = await api.get(`/api/live-events/${event._id}`);
    expect(anonymous.status).toBe(200);
    expect(anonymous.body.streamUrl).toBeUndefined();

    const hostView = await api.get(`/api/live-events/${event._id}`).set(authed(seller));
    expect(hostView.body.streamUrl).toBe(event.streamUrl);
  });
});

describe('AI stylist outfits', () => {
  test('B11M.14 outfit name and item list are bounded', async () => {
    const longName = await api
      .post('/api/ai-stylist/outfits')
      .set(authed(buyer))
      .send({ name: 'x'.repeat(300), items: [listing._id] });
    expect(longName.status).toBe(400);

    const tooMany = await api
      .post('/api/ai-stylist/outfits')
      .set(authed(buyer))
      .send({ name: 'Too many', items: Array.from({ length: 50 }, () => listing._id) });
    expect(tooMany.status).toBe(400);
  });
});

describe('social commerce sync', () => {
  test('B11M.15 syncing twice does not double the reported post count', async () => {
    const connection = await SocialCommerce.create({
      seller: seller._id,
      platform: 'instagram',
      accountId: `b11-${RUN}`,
    });

    const first = await api.post(`/api/social-commerce/${connection._id}/sync`).set(authed(seller));
    expect(first.status).toBe(200);
    const firstPosts = first.body.stats.totalPosts;
    expect(firstPosts).toBeGreaterThan(0);

    const second = await api.post(`/api/social-commerce/${connection._id}/sync`).set(authed(seller));
    expect(second.status).toBe(200);
    expect(second.body.stats.totalPosts).toBe(firstPosts);
  });
});
