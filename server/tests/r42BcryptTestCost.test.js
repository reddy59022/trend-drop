/**
 * R42 — bcrypt is pure JavaScript. At cost 10 every User.create burns ~120ms
 * of CPU, and the suite creates thousands of users, so password hashing was a
 * large slice of the run time. Tests hash at a low cost instead; production
 * must stay at cost 10 and must never honour the test override.
 */
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const PendingUser = require('../models/PendingUser');
const { bcryptRounds, DEFAULT_ROUNDS } = require('../config/hashing');

const costOf = (hash) => Number(String(hash).split('$')[2]);

describe('R42 — bcrypt cost is lowered only for tests', () => {
  test('production always uses the default cost, whatever the env says', () => {
    expect(bcryptRounds({ NODE_ENV: 'production', BCRYPT_ROUNDS: '4' })).toBe(DEFAULT_ROUNDS);
    expect(bcryptRounds({ NODE_ENV: 'development' })).toBe(DEFAULT_ROUNDS);
    expect(bcryptRounds({})).toBe(DEFAULT_ROUNDS);
  });

  test('the test environment honours BCRYPT_ROUNDS and rejects unsafe values', () => {
    expect(bcryptRounds({ NODE_ENV: 'test', BCRYPT_ROUNDS: '4' })).toBe(4);
    expect(bcryptRounds({ NODE_ENV: 'test', BCRYPT_ROUNDS: '6' })).toBe(6);
    ['abc', '3', '99', '', '4.5'].forEach((value) => {
      expect(bcryptRounds({ NODE_ENV: 'test', BCRYPT_ROUNDS: value })).toBe(DEFAULT_ROUNDS);
    });
  });

  test('User and PendingUser hash at the configured cost and still verify', async () => {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
    }
    const user = await User.create({
      name: 'R42 low cost',
      email: `r42_cost_${Date.now()}@test.com`,
      password: 'password123',
      country: 'US',
      currency: 'USD',
      emailVerified: true,
      authProvider: 'email',
    });
    const expectedCost = bcryptRounds();
    expect(expectedCost).toBeLessThan(DEFAULT_ROUNDS);
    expect(costOf(user.password)).toBe(expectedCost);
    // A cheaper hash is still a real bcrypt hash: the password must verify.
    expect(await user.comparePassword('password123')).toBe(true);
    expect(await user.comparePassword('wrong-password')).toBe(false);

    const pending = await PendingUser.create({
      name: 'R42 pending',
      email: `r42_pending_${Date.now()}@test.com`,
      password: 'password123',
      verificationToken: `r42-token-${Date.now()}`,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    expect(costOf(pending.password)).toBe(expectedCost);
    expect(await bcrypt.compare('password123', pending.password)).toBe(true);
  });
});
