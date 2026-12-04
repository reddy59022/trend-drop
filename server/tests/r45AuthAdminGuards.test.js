/**
 * R45 — auth and admin guard regressions.
 *
 * Each case is a state machine hole a user can walk through, not a styling
 * preference: an attacker-controlled password on a verified account, a Google
 * token that was never verified, and two admin actions that lock the platform
 * out of its own panel or silently end a suspension.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const app = require('../server');
const User = require('../models/User');
const PendingUser = require('../models/PendingUser');
const { getJwtSecret } = require('../config/security');

jest.mock('google-auth-library', () => ({
  OAuth2Client: class {
    // eslint-disable-next-line class-methods-use-this
    async verifyIdToken() {
      return { getPayload: () => global.__googlePayload || {} };
    }
  },
}));

const JWT_SECRET = getJwtSecret();
const LEGAL = {
  termsVersion: '2026-09-18.1',
  privacyVersion: '2026-09-18.1',
  termsAccepted: true,
  privacyAccepted: true,
  ageConfirmed: true,
};

const mkEmail = (tag) => `${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;

const makeUser = async (overrides = {}) => {
  const email = overrides.email || mkEmail('u');
  const user = await User.create({
    name: 'R45 User', email, password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email', ...overrides,
  });
  const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
  return { user, token };
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('R45 — pending registration', () => {
  test('R45.1 the password from the LATEST registration is the one that works', async () => {
    const email = mkEmail('reregister');

    const first = await request(app).post('/api/auth/register')
      .send({ name: 'First Name', email, password: 'firstpass1', country: 'US', ...LEGAL });
    expect(first.status).toBe(201);

    // Same address, same person retrying with a different password.
    const second = await request(app).post('/api/auth/register')
      .send({ name: 'Second Name', email, password: 'secondpass2', country: 'US', ...LEGAL });
    expect(second.status).toBe(200);

    // What is stored must be the second password, not the first.
    const pending = await PendingUser.findOne({ email }).select('+password');
    expect(await bcrypt.compare('secondpass2', pending.password)).toBe(true);
    expect(await bcrypt.compare('firstpass1', pending.password)).toBe(false);

    const verified = await request(app).post('/api/auth/verify-email')
      .send({ token: pending.verificationToken });
    expect([200, 201]).toContain(verified.status);

    const withSecond = await request(app).post('/api/auth/login')
      .send({ email, password: 'secondpass2' });
    expect(withSecond.status).toBe(200);

    const withFirst = await request(app).post('/api/auth/login')
      .send({ email, password: 'firstpass1' });
    expect(withFirst.status).toBe(400);
  });
});

describe('R45 — Google sign-in', () => {
  test('R45.2 a token whose email_verified is false cannot take over an existing account', async () => {
    const email = mkEmail('googlevictim');
    const victim = await makeUser({ email, emailVerified: false });
    global.__googlePayload = {
      email, sub: 'google-sub-r45', email_verified: false, name: 'Google Attacker',
    };

    const res = await request(app).post('/api/auth/google')
      .send({ idToken: 'fake-token', email, name: 'Google Attacker' });

    expect(res.status).toBe(401);
    const after = await User.findById(victim.user._id);
    expect(after.googleId).toBeFalsy();
    expect(after.emailVerified).toBe(false);
  });
});

describe('R45 — admin guard rails', () => {
  test('R45.3 an admin cannot suspend their own account', async () => {
    const admin = await makeUser({ role: 'admin', email: mkEmail('selfadmin') });

    const res = await request(app).post(`/api/admin/users/${admin.user._id}/suspend`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({});

    expect([400, 409]).toContain(res.status);
    const after = await User.findById(admin.user._id);
    expect(after.role).toBe('admin');

    // And the panel still works for them.
    const list = await request(app).get('/api/admin/users?limit=1')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(list.status).toBe(200);
  });

  test('R45.4 changing a suspended user\'s role does not silently end the suspension', async () => {
    const admin = await makeUser({ role: 'admin', email: mkEmail('admin2') });
    const target = await makeUser({ email: mkEmail('suspendee') });

    const suspended = await request(app).post(`/api/admin/users/${target.user._id}/suspend`)
      .set('Authorization', `Bearer ${admin.token}`).send({});
    expect(suspended.status).toBe(200);

    const res = await request(app).put(`/api/admin/users/${target.user._id}/role`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ role: 'user' });

    // Either refused, or a full unsuspend — never "role changed, still hidden".
    expect([400, 409]).toContain(res.status);
    const after = await User.findById(target.user._id);
    expect(after.role).toBe('suspended');
    expect(after.stats.strikes).toBe(3);
  });
});
