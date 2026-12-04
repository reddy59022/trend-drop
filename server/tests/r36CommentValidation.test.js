/**
 * R36 — comment text validation.
 *
 * Proven defects:
 *   POST /api/comments/:listingId {text:123}
 *     -> text.trim() throws TypeError -> 500 "Failed to create comment"
 *     (server/routes/comments.js: `if (!text || text.trim().length === 0)` runs
 *      before any typeof check)
 *   POST /api/listings/:id/comment {text:"   "}
 *     -> 200, a blank bubble is stored in listing.comments
 *     (server/routes/listings.js only checks `if (!text)`, never trims)
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Comment = require('../models/Comment');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';

let seller;
let reader;
let readerToken;
let listing;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await User.create({
    ...sellerReadyFields(),
    name: 'R36 Comment Seller',
    email: 'r36_comment_seller@test.com',
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  reader = await User.create({
    name: 'R36 Comment Reader',
    email: 'r36_comment_reader@test.com',
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  readerToken = jwt.sign({ id: reader._id }, SECRET, { expiresIn: '30d' });

  listing = await Listing.create({
    seller: seller._id,
    title: 'R36 Comment Target',
    description: 'r36',
    price: 20,
    currency: 'USD',
    images: ['https://test.image.url/r36-comment.jpg'],
    category: 'Men',
    condition: 'Good',
    quantity: 1,
    status: 'active',
    available: true,
  });
});

afterAll(async () => {
  await Comment.deleteMany({ listingId: listing._id });
  await Listing.deleteMany({ _id: listing._id });
  await User.deleteMany({ email: { $in: ['r36_comment_seller@test.com', 'r36_comment_reader@test.com'] } });
});

describe('R36 comment validation', () => {
  test.each([
    ['a number', 123],
    ['an object', { $gt: '' }],
    ['an array', ['hi']],
    ['false', false],
  ])('R36.9 POST /api/comments rejects %s as text with 400', async (_label, text) => {
    const res = await request(app)
      .post(`/api/comments/${listing._id}`)
      .set('Authorization', `Bearer ${readerToken}`)
      .send({ text });

    expect(res.status).toBe(400);
    expect(await Comment.countDocuments({ listingId: listing._id })).toBe(0);
  });

  test('R36.10 POST /api/listings/:id/comment rejects a whitespace-only comment', async () => {
    const res = await request(app)
      .post(`/api/listings/${listing._id}/comment`)
      .set('Authorization', `Bearer ${readerToken}`)
      .send({ text: '    ' });

    expect(res.status).toBe(400);
    const fresh = await Listing.findById(listing._id).lean();
    expect(fresh.comments.length).toBe(0);
  });

  test('R36.11 POST /api/listings/:id/comment stores the trimmed text', async () => {
    const res = await request(app)
      .post(`/api/listings/${listing._id}/comment`)
      .set('Authorization', `Bearer ${readerToken}`)
      .send({ text: '   love this   ' });

    expect(res.status).toBe(200);
    const fresh = await Listing.findById(listing._id).lean();
    expect(fresh.comments[0].text).toBe('love this');
  });

  test('R36.12 POST /api/listings/:id/comment rejects a non-string comment', async () => {
    const res = await request(app)
      .post(`/api/listings/${listing._id}/comment`)
      .set('Authorization', `Bearer ${readerToken}`)
      .send({ text: { $ne: null } });

    expect(res.status).toBe(400);
  });

  test('R36.13 a valid comment still succeeds on both routes', async () => {
    const a = await request(app)
      .post(`/api/comments/${listing._id}`)
      .set('Authorization', `Bearer ${readerToken}`)
      .send({ text: '  nice find  ' });
    expect(a.status).toBe(201);

    const b = await request(app)
      .post(`/api/listings/${listing._id}/comment`)
      .set('Authorization', `Bearer ${readerToken}`)
      .send({ text: 'great' });
    expect(b.status).toBe(200);
  });
});
