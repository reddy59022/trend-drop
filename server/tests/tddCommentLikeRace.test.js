/**
 * PUT /api/comments/:id/like toggled an array by reading the document, splicing
 * or pushing, then save(). Mongoose version-checks array saves, so two
 * overlapping toggles (a double tap) made the loser throw VersionError, which
 * the generic catch turned into a 500 "Failed to update like status".
 *
 * This test widens the read-then-save window deterministically so both
 * requests read the same likes array before either commits.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Comment = require('../models/Comment');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `clike_${Date.now()}`;
const ids = { users: [], listings: [], comments: [] };

const makeUser = async (name) => {
  const user = await User.create({
    name, email: `${name.toLowerCase().replace(/\s+/g, '')}_${RUN}@test.com`,
    password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email',
  });
  ids.users.push(user._id);
  return { user, token: jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' }) };
};

let originalSave;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  originalSave = Comment.prototype.save;
  Comment.prototype.save = async function delayedSave(...args) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return originalSave.apply(this, args);
  };
});

afterAll(async () => {
  Comment.prototype.save = originalSave;
  await Comment.deleteMany({ _id: { $in: ids.comments } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

describe('comment like toggle under concurrency', () => {
  test('a double tap answers 200 twice instead of failing a save', async () => {
    const seller = await makeUser('Like Seller');
    const reader = await makeUser('Like Reader');

    const listing = await Listing.create({
      title: `Like ${RUN}`, description: 'x', price: 20, currency: 'USD', category: 'Men',
      size: 'M', condition: 'Good', images: ['https://example.com/a.jpg'], seller: seller.user._id,
      status: 'active', available: true, sold: false, quantity: 1, shipsFrom: 'US',
    });
    ids.listings.push(listing._id);

    const comment = await Comment.create({
      listingId: listing._id, userId: seller.user._id, text: `Nice ${RUN}`,
    });
    ids.comments.push(comment._id);

    const [a, b] = await Promise.all([
      request(app).put(`/api/comments/${comment._id}/like`).set('Authorization', `Bearer ${reader.token}`),
      request(app).put(`/api/comments/${comment._id}/like`).set('Authorization', `Bearer ${reader.token}`),
    ]);

    expect([a.status, b.status]).toEqual([200, 200]);
    const fresh = await Comment.findById(comment._id);
    // A toggle may legitimately end liked or not liked depending on the order,
    // but one person must never occupy two like slots (the old read-modify-save
    // pushed the same user twice when both requests read an unliked comment).
    const likeSlots = fresh.likes.map(String).filter((id) => id === String(reader.user._id));
    expect(likeSlots.length).toBeLessThanOrEqual(1);
  });
});
