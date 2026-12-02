/**
 * POST /api/users/:id/follow is a toggle. Unfollowing never removed the
 * "started following you" notification, and two requests in the same burst
 * (double click, retry, second tab) added then removed the follow — leaving the
 * seller told that someone follows them while their follower list and the
 * visitor's following list both say otherwise.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `followrace_${Date.now()}`;
const ids = [];

const makeUser = async (name, email) => {
  const user = await User.create({
    name, email, password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email',
  });
  ids.push(user._id);
  return { user, token: jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' }) };
};

const state = async (followerId, targetId) => {
  const follower = await User.findById(followerId).select('following');
  const target = await User.findById(targetId).select('followers notifications');
  return {
    isFollowing: follower.following.some((id) => String(id) === String(targetId)),
    isFollower: target.followers.some((id) => String(id) === String(followerId)),
    followNotes: (target.notifications || []).filter((n) => n.type === 'follow').length,
  };
};

afterAll(async () => {
  await User.deleteMany({ _id: { $in: ids } });
  await mongoose.connection.close();
});

describe('follow toggle consistency', () => {
  test('unfollowing clears the "started following you" notification', async () => {
    const follower = await makeUser('Toggle Follower', `toggle_follower_${RUN}@test.com`);
    const target = await makeUser('Toggle Target', `toggle_target_${RUN}@test.com`);

    await request(app).post(`/api/users/${target.user._id}/follow`).set('Authorization', `Bearer ${follower.token}`);
    expect(await state(follower.user._id, target.user._id)).toEqual({ isFollowing: true, isFollower: true, followNotes: 1 });

    const unfollow = await request(app)
      .post(`/api/users/${target.user._id}/follow`)
      .set('Authorization', `Bearer ${follower.token}`);

    expect(unfollow.status).toBe(200);
    expect(await state(follower.user._id, target.user._id)).toEqual({ isFollowing: false, isFollower: false, followNotes: 0 });
  });

  test('two simultaneous toggles leave a consistent follow state', async () => {
    const follower = await makeUser('Race Follower', `race_follower_${RUN}@test.com`);
    const target = await makeUser('Race Target', `race_target_${RUN}@test.com`);

    const [first, second] = await Promise.all([
      request(app).post(`/api/users/${target.user._id}/follow`).set('Authorization', `Bearer ${follower.token}`),
      request(app).post(`/api/users/${target.user._id}/follow`).set('Authorization', `Bearer ${follower.token}`),
    ]);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(typeof first.body.following).toBe('boolean');
    expect(typeof second.body.following).toBe('boolean');

    const final = await state(follower.user._id, target.user._id);
    expect(final.isFollowing).toBe(final.isFollower);
    expect(final.followNotes).toBe(final.isFollowing ? 1 : 0);
  });
});
