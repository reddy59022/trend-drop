/**
 * Defect batch 12 — authentication, account settings and rate limiting.
 *
 * Each case documents a real hole in the auth surface: identities that are
 * compared without normalisation, a login throttle that counts requests which
 * never reached a password comparison (an account lockout primitive), profile
 * fields that turn a client mistake into a 500 or store an executable URL, a
 * market move that relabels a funded wallet, deleted accounts that linger in
 * other people's follow graphs, and a guest-checkout budget that can be
 * bypassed by rotating a valid-looking client-address header.
 *
 * Every test in this file failed against the code as it stood before its fix.
 */
process.env.FORCE_GUEST_INTENT_LIMIT = '1';

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const app = require('../server');
const User = require('../models/User');
const { getJwtSecret } = require('../config/security');
const {
  createGuestIntentLimiter,
  isIpAddress,
  GUEST_INTENT_MAX,
} = require('../middleware/guestIntentRateLimit');

const JWT_SECRET = getJwtSecret();
const RUN = `d12auth_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const emailFor = (tag) => `${tag}_${RUN}@example.test`;
const PASSWORD = 'StrongPass123!';

const created = [];

const tokenFor = (user) => jwt.sign(
  { id: user._id, tv: user.tokenVersion || 0 },
  JWT_SECRET,
  { expiresIn: '1h' },
);

const makeUser = async (overrides = {}) => {
  const user = await User.create({
    name: 'Batch12 Auth',
    email: emailFor(`user_${Math.random().toString(36).slice(2, 7)}`),
    password: PASSWORD,
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    ...overrides,
  });
  created.push(user._id);
  return user;
};

const login = (body) => request(app).post('/api/auth/login').send(body);

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  await User.deleteMany({ _id: { $in: created } });
});

describe('D12A.1 login normalises the submitted address', () => {
  test('an address padded with surrounding whitespace still signs in', async () => {
    const user = await makeUser();

    const res = await login({ email: `   ${user.email}  `, password: PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe(user.email);
  });
});

describe('D12A.3 the login throttle counts only password comparisons', () => {
  test('malformed requests cannot lock a known account', async () => {
    const victim = await makeUser();

    // A request with an address but no password never reaches bcrypt. Anyone
    // who knows the address could send it repeatedly and lock the real owner
    // out for the block window.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const res = await login({ email: victim.email });
      expect(res.status).toBe(400);
    }

    const real = await login({ email: victim.email, password: 'TotallyWrong123!' });

    expect(real.status).toBe(400);
    expect(real.body.message).toMatch(/invalid email or password/i);
  });

  test('repeated wrong passwords still lock the account', async () => {
    const victim = await makeUser();

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = await login({ email: victim.email, password: 'TotallyWrong123!' });
      expect(res.status).toBe(400);
    }

    const blocked = await login({ email: victim.email, password: PASSWORD });

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('D12A.4 reset and verification tokens tolerate copy/paste whitespace', () => {
  test('reset-password accepts a token wrapped in whitespace', async () => {
    const user = await makeUser();
    const token = 'c'.repeat(64);
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          passwordResetToken: token,
          passwordResetExpires: new Date(Date.now() + 60 * 60 * 1000),
        },
      },
    );

    const res = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: `  ${token}\n`, password: 'AnotherPass123!' });

    expect(res.status).toBe(200);
    const stored = await User.findById(user._id).select('passwordResetToken');
    expect(stored.passwordResetToken).toBeFalsy();
  });

  test('verify-email accepts a token wrapped in whitespace', async () => {
    const token = 'd'.repeat(64);
    const user = await makeUser({
      emailVerified: false,
      verificationToken: token,
      verificationTokenExpires: new Date(Date.now() + 60 * 60 * 1000),
    });

    const res = await request(app)
      .post('/api/auth/verify-email')
      .send({ token: ` ${token} ` });

    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
    const stored = await User.findById(user._id).select('emailVerified');
    expect(stored.emailVerified).toBe(true);
  });
});

describe('D12A.5 profile settings validate what they persist', () => {
  test('an unknown payout method type is a 400, not a 500', async () => {
    const user = await makeUser();

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ payoutMethod: { type: 'crypto' } });

    expect(res.status).toBe(400);
    expect(res.type).toMatch(/json/);
  });

  test('a PayPal payout destination must be an e-mail address', async () => {
    const user = await makeUser();

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ payoutMethod: { type: 'paypal', paypalEmail: 'not-an-email' } });

    expect(res.status).toBe(400);
  });

  test('a bank payout destination must be numeric account details', async () => {
    const user = await makeUser();

    const badAccount = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ payoutMethod: { type: 'bank', accountNumber: 'not-a-number', routingNumber: '987654321' } });
    expect(badAccount.status).toBe(400);

    const badRouting = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ payoutMethod: { type: 'bank', accountNumber: '123456789', routingNumber: 'abc' } });
    expect(badRouting.status).toBe(400);
  });

  test('a supported payout method type is still accepted', async () => {
    const user = await makeUser();

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ payoutMethod: { type: 'paypal', paypalEmail: 'seller@example.test' } });

    expect(res.status).toBe(200);
    expect(res.body.payoutMethod.type).toBe('paypal');
  });

  test('a javascript: social link is refused instead of stored', async () => {
    const user = await makeUser();

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ socialLinks: { instagram: 'javascript:alert(document.cookie)' } });

    expect(res.status).toBe(400);
    const stored = await User.findById(user._id).select('socialLinks');
    expect(stored.socialLinks.instagram).toBe('');
  });

  test('bare handles and https links are still accepted as social links', async () => {
    const user = await makeUser();

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ socialLinks: { instagram: 'testuser', tiktok: 'https://tiktok.com/@testuser' } });

    expect(res.status).toBe(200);
    expect(res.body.socialLinks.instagram).toBe('testuser');
    expect(res.body.socialLinks.tiktok).toBe('https://tiktok.com/@testuser');
  });

  test('profile text is stored without surrounding whitespace', async () => {
    const user = await makeUser();

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ name: '  Trimmed Name  ', bio: '  hello there  ', location: '  Brooklyn  ' });

    expect(res.status).toBe(200);
    const stored = await User.findById(user._id).select('name bio location');
    expect(stored.name).toBe('Trimmed Name');
    expect(stored.bio).toBe('hello there');
    expect(stored.location).toBe('Brooklyn');
  });
});

describe('D12A.6 a market move never relabels a funded wallet', () => {
  test('a seller with a balance keeps the balance currency when moving country', async () => {
    const user = await makeUser({ country: 'US', currency: 'USD' });
    await User.updateOne(
      { _id: user._id },
      { $set: { 'balance.available': 100, 'balance.currency': 'USD' } },
    );

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ country: 'GB' });

    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('GBP');

    const stored = await User.findById(user._id).select('currency balance');
    // The wallet holds USD 100. Relabelling it as GBP 100 would invent money in
    // a different currency; the market change only re-prices the marketplace.
    expect(stored.currency).toBe('GBP');
    expect(stored.balance.available).toBe(100);
    expect(stored.balance.currency).toBe('USD');
  });

  test('an empty wallet follows the new market', async () => {
    const user = await makeUser({ country: 'US', currency: 'USD' });

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ country: 'GB' });

    expect(res.status).toBe(200);
    const stored = await User.findById(user._id).select('balance');
    expect(stored.balance.currency).toBe('GBP');
  });
});

describe('D12A.7 deleting an account removes it from other follow graphs', () => {
  test('a follower no longer references the deleted account', async () => {
    const leaving = await makeUser();
    const follower = await makeUser();
    await User.updateOne({ _id: leaving._id }, { $addToSet: { followers: follower._id } });
    await User.updateOne(
      { _id: follower._id },
      { $addToSet: { following: leaving._id, followers: leaving._id } },
    );

    const res = await request(app)
      .delete('/api/auth/account')
      .set('Authorization', `Bearer ${tokenFor(leaving)}`);

    expect(res.status).toBe(200);

    const after = await User.findById(follower._id).select('following followers');
    expect(after.following.map(String)).not.toContain(String(leaving._id));
    expect(after.followers.map(String)).not.toContain(String(leaving._id));
  });
});

describe('D12A.8 the guest budget cannot be bypassed with header rotation', () => {
  test('pseudo-IPv6 strings are not accepted as client addresses', () => {
    expect(isIpAddress('dead:beef')).toBe(false);
    expect(isIpAddress('a:b')).toBe(false);
    expect(isIpAddress('2001:db8::1')).toBe(true);
    expect(isIpAddress('203.0.113.5')).toBe(true);
  });

  test('rotating valid-looking client addresses from one socket hits a backstop', async () => {
    const mini = express();
    mini.post('/guest-intent', createGuestIntentLimiter(), (req, res) => res.json({ ok: true }));
    mini.use((err, req, res, next) => res.status(err.statusCode || 500).json({ message: err.message })); // eslint-disable-line no-unused-vars

    // The primary key is the CF-Connecting-IP header. Reaching the origin
    // directly, a caller can put any real address in it and rotate it per
    // request, so the per-client budget alone is unbounded. A second bucket
    // keyed on the actual socket must stop the run.
    const backstop = GUEST_INTENT_MAX * 4;
    for (let attempt = 1; attempt <= backstop; attempt += 1) {
      const res = await request(mini)
        .post('/guest-intent')
        .set('CF-Connecting-IP', `198.51.100.${attempt}`)
        .send({});
      expect([attempt, res.status]).toEqual([attempt, 200]);
    }

    const refused = await request(mini)
      .post('/guest-intent')
      .set('CF-Connecting-IP', '203.0.113.250')
      .send({});

    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe('GUEST_CHECKOUT_RATE_LIMITED');
  });
});
