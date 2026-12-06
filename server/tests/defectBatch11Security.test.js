/**
 * Defect batch 11 — account, session and admin-authorization hardening.
 *
 * Each case documents a state-machine hole rather than a style preference:
 * a soft-deleted account that can still sign in, request resets or reset its
 * password; a blocked social sign-in that mutates the account before it is
 * refused; profile updates that turn hostile input into a 500 or store
 * unbounded values; social-graph endpoints that keep serving a suspended
 * account; and an admin gate whose e-mail fallback ignores account state.
 *
 * Every test in this file failed on the code as it stood before its fix.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const { getJwtSecret } = require('../config/security');
const { adminAuth } = require('../middleware/admin');

jest.mock('google-auth-library', () => ({
  OAuth2Client: class {
    // eslint-disable-next-line class-methods-use-this
    async verifyIdToken() {
      if (global.__googleVerifyError) throw new Error(global.__googleVerifyError);
      return { getPayload: () => global.__googlePayload || {} };
    }
  },
}));

const JWT_SECRET = getJwtSecret();
const RUN = `d11sec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const emailFor = (tag) => `${tag}_${RUN}@example.test`;
const PASSWORD = 'StrongPass123!';

const created = [];

const tokenFor = (id, tv = 0) => jwt.sign({ id, tv }, JWT_SECRET, { expiresIn: '1h' });

const makeUser = async (overrides = {}) => {
  const user = await User.create({
    name: 'Batch11 Security',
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

const softDelete = (user) => User.updateOne(
  { _id: user._id },
  { $set: { deletedAt: new Date(), role: 'user' } },
);

const fakeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    headers: {},
    status(code) { res.statusCode = code; return res; },
    set(name, value) { res.headers[name.toLowerCase()] = value; return res; },
    json(payload) { res.body = payload; return res; },
  };
  return res;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  delete global.__googlePayload;
  delete global.__googleVerifyError;
  await User.deleteMany({ _id: { $in: created } });
});

describe('B11S.1 soft-deleted accounts cannot obtain a session', () => {
  test('login refuses an anonymized account instead of issuing a token', async () => {
    const user = await makeUser();
    await softDelete(user);

    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: user.email, password: PASSWORD });

    expect([400, 401]).toContain(res.status);
    expect(res.body.token).toBeUndefined();
  });
});

describe('B11S.2 soft-deleted accounts cannot start a password reset', () => {
  test('forgot-password does not mint a reset token for an anonymized account', async () => {
    const user = await makeUser();
    await softDelete(user);

    const res = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: user.email });

    // The response stays indistinguishable from a hit, but no credential may
    // be created for an account that can no longer authenticate.
    expect(res.status).toBe(200);
    const stored = await User.findById(user._id).select('passwordResetToken passwordResetExpires');
    expect(stored.passwordResetToken).toBeFalsy();
    expect(stored.passwordResetExpires).toBeFalsy();
  });
});

describe('B11S.3 soft-deleted accounts cannot reset their password', () => {
  test('reset-password refuses a valid token on an anonymized account', async () => {
    const user = await makeUser();
    const token = 'a'.repeat(64);
    const before = await User.findById(user._id).select('password');
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          deletedAt: new Date(),
          passwordResetToken: token,
          passwordResetExpires: new Date(Date.now() + 60 * 60 * 1000),
        },
      },
    );

    const res = await request(app)
      .post('/api/auth/reset-password')
      .send({ token, password: 'AnotherPass123!' });

    expect(res.status).toBe(400);
    const stored = await User.findById(user._id).select('password passwordResetToken');
    expect(stored.password).toBe(before.password);
    expect(stored.passwordResetToken).toBe(token);
  });
});

describe('B11S.4 a refused social sign-in must not mutate the account', () => {
  test('Google: a suspended account is not linked before the 403', async () => {
    const user = await makeUser({ role: 'suspended', googleId: null, emailVerified: false });
    global.__googlePayload = {
      email: user.email,
      sub: `google-sub-${RUN}`,
      email_verified: true,
      name: 'Suspended Person',
    };

    const res = await request(app)
      .post('/api/auth/google')
      .send({ idToken: 'valid-looking-token', email: user.email });

    expect(res.status).toBe(403);

    const after = await User.findById(user._id).select('googleId authProvider emailVerified');
    expect(after.googleId).toBeFalsy();
    expect(after.authProvider).toBe('email');
    expect(after.emailVerified).toBe(false);
  });

  test('Facebook: a suspended account is not linked before the 403', async () => {
    const user = await makeUser({ role: 'suspended', facebookId: null, emailVerified: false });
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ id: `fb-${RUN}`, name: 'Suspended Person', email: user.email }),
    }));

    try {
      const res = await request(app)
        .post('/api/auth/facebook')
        .send({ accessToken: 'fb-access-token' });

      expect(res.status).toBe(403);

      const after = await User.findById(user._id).select('facebookId authProvider emailVerified');
      expect(after.facebookId).toBeFalsy();
      expect(after.authProvider).toBe('email');
      expect(after.emailVerified).toBe(false);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe('B11S.5 Google sign-in compares the verified e-mail exactly', () => {
  test('a token whose address differs only in case still signs the account in', async () => {
    const user = await makeUser({ authProvider: 'email', emailVerified: true });
    global.__googlePayload = {
      email: user.email.toUpperCase(),
      sub: `google-case-${RUN}`,
      email_verified: true,
      name: 'Case Person',
    };

    // The client sends the address it typed; Google's claim is the same
    // mailbox in a different case. The two must be compared case-insensitively.
    const res = await request(app)
      .post('/api/auth/google')
      .send({ idToken: 'valid-looking-token', email: user.email });

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe(user.email);
  });
});

describe('B11S.6 profile updates reject hostile nested values with a 4xx', () => {
  test('an object where a store string belongs is a 400, not a 500', async () => {
    const user = await makeUser();
    const token = tokenFor(user._id);

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ store: { tagline: { not: 'a string' } } });

    expect(res.status).toBe(400);
    expect(res.type).toMatch(/json/);
  });

  test('an object where a social link string belongs is a 400, not a 500', async () => {
    const user = await makeUser();
    const token = tokenFor(user._id);

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ socialLinks: { instagram: ['not', 'a', 'string'] } });

    expect(res.status).toBe(400);
  });
});

describe('B11S.7 profile fields are length-bounded', () => {
  test('an oversized closetName is refused instead of stored', async () => {
    const user = await makeUser();
    const token = tokenFor(user._id);

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ closetName: 'x'.repeat(5000) });

    expect(res.status).toBe(400);
    const after = await User.findById(user._id).select('closetName');
    expect((after.closetName || '').length).toBeLessThanOrEqual(50);
  });

  test('an oversized location is refused instead of stored', async () => {
    const user = await makeUser();
    const token = tokenFor(user._id);

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ location: 'y'.repeat(5000) });

    expect(res.status).toBe(400);
  });
});

describe('B11S.8 notification routes accept the owner id in any hex case', () => {
  test('GET notifications succeeds for an upper-cased own id', async () => {
    const user = await makeUser();
    const token = tokenFor(user._id);

    const res = await request(app)
      .get(`/api/users/${String(user._id).toUpperCase()}/notifications`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
  });

  test('PUT notifications/read succeeds for an upper-cased own id', async () => {
    const user = await makeUser();
    const token = tokenFor(user._id);

    const res = await request(app)
      .put(`/api/users/${String(user._id).toUpperCase()}/notifications/read`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
  });
});

describe('B11S.9 a suspended account has no public follow graph', () => {
  test('followers and following answer 404 while the profile does', async () => {
    const owner = await makeUser({ role: 'suspended' });
    const follower = await makeUser();
    await User.updateOne({ _id: owner._id }, { $addToSet: { followers: follower._id } });
    await User.updateOne({ _id: follower._id }, { $addToSet: { following: owner._id } });

    const followers = await request(app).get(`/api/users/${owner._id}/followers`);
    const following = await request(app).get(`/api/users/${owner._id}/following`);
    const profile = await request(app).get(`/api/users/${owner._id}`);

    expect(profile.status).toBe(404);
    expect(followers.status).toBe(404);
    expect(following.status).toBe(404);
  });
});

describe('B11S.10 the admin gate honours account state on the e-mail fallback', () => {
  const originalAdminEmails = process.env.ADMIN_EMAILS;

  afterEach(() => {
    if (originalAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = originalAdminEmails;
  });

  test('a suspended address listed in ADMIN_EMAILS is still refused', async () => {
    const user = await makeUser({ role: 'suspended' });
    process.env.ADMIN_EMAILS = user.email;

    const res = fakeRes();
    const next = jest.fn();
    await adminAuth({ user: { _id: user._id } }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect([401, 403]).toContain(res.statusCode);
  });

  test('an anonymized address listed in ADMIN_EMAILS is still refused', async () => {
    const user = await makeUser({ role: 'admin' });
    await softDelete(user);
    process.env.ADMIN_EMAILS = user.email;

    const res = fakeRes();
    const next = jest.fn();
    await adminAuth({ user: { _id: user._id } }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect([401, 403]).toContain(res.statusCode);
  });

  test('a live admin listed in ADMIN_EMAILS is still admitted', async () => {
    const user = await makeUser({ role: 'admin' });
    process.env.ADMIN_EMAILS = user.email;

    const res = fakeRes();
    const next = jest.fn();
    await adminAuth({ user: { _id: user._id } }, res, next);

    expect(next).toHaveBeenCalled();
  });
});
