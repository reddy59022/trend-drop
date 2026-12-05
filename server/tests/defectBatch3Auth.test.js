/**
 * Defect batch 3 — auth & account security.
 *
 * Every test here failed on the code as it stood before the fix it documents.
 * They are grouped by root cause, not by route, so a regression in a shared
 * helper (email normalisation, ObjectId guards) fails the whole class.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const PendingUser = require('../models/PendingUser');
const Party = require('../models/Party');

const RUN = `d3auth_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const emailFor = (name) => `${name}_${RUN}@example.com`;
const password = 'StrongPass123!';
const JWT_SECRET = process.env.JWT_SECRET;
const tokenFor = (id, tv = 0) => jwt.sign({ id, tv }, JWT_SECRET, { expiresIn: '1h' });

const createUser = async (overrides = {}) => User.create({
  name: 'Batch3 User',
  email: emailFor(`user_${Math.random().toString(36).slice(2, 7)}`),
  password,
  country: 'US',
  emailVerified: true,
  authProvider: 'email',
  ...overrides,
});

const register = (body) => {
  const req = request(app).post('/api/auth/register');
  Object.entries(body).forEach(([key, value]) => req.field(key, value));
  return req;
};

const registerBody = (overrides = {}) => ({
  name: 'Batch3 Registrant',
  email: emailFor(`reg_${Math.random().toString(36).slice(2, 7)}`),
  password,
  country: 'US',
  termsVersion: '2026-09-18.1',
  privacyVersion: '2026-09-18.1',
  termsAccepted: 'true',
  privacyAccepted: 'true',
  ageConfirmed: 'true',
  ...overrides,
});

const shipFrom = {
  fullName: 'Batch Three Seller',
  street1: '123 Main Street',
  city: 'Los Angeles',
  state: 'CA',
  postalCode: '90001',
  country: 'US',
  phone: '+13105550100',
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

afterAll(async () => {
  const suffix = new RegExp(`_${RUN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@example\\.com$`);
  await User.deleteMany({ email: suffix });
  await PendingUser.deleteMany({ email: suffix });
});

describe('D3.1 login must not 500 for accounts without a password', () => {
  test('D3.1.1 an OAuth-only account gets 400 invalid credentials, never 500', async () => {
    const oauthUser = await createUser({
      email: emailFor('oauthonly'),
      authProvider: 'google',
      googleId: `google_${RUN}`,
      password: undefined,
    });

    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: oauthUser.email, password: 'AnyPassword123!' });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid email or password');
  });
});

describe('D3.2 pending-registration lookups are normalised', () => {
  // Login and forgot-password normalise for free: User.email has a schema
  // trim setter, which Mongoose also applies when casting a query value.
  // PendingUser.email does not, so only the pending path was broken.
  test('D3.2.3 resend-verification rotates the token for a padded email', async () => {
    const email = emailFor('paddedresend');
    const pending = await PendingUser.create({
      name: 'Padded Pending',
      email,
      password,
      country: 'US',
      verificationToken: `original_${RUN}`,
      verificationTokenExpires: new Date(Date.now() + 60 * 60 * 1000),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const res = await request(app)
      .post('/api/auth/resend-verification')
      .send({ email: ` ${email} ` });

    expect(res.status).toBe(200);
    const stored = await PendingUser.findById(pending._id);
    expect(stored.verificationToken).not.toBe(`original_${RUN}`);
  });
});

describe('D3.8 suspended accounts are not discoverable people', () => {
  test('D3.8.1 user search omits suspended accounts', async () => {
    const name = `Suspended${RUN}`;
    const suspended = await createUser({
      name,
      email: emailFor('suspendedsearch'),
      role: 'suspended',
    });

    const res = await request(app).get(`/api/users/search?q=${encodeURIComponent(name)}`);
    expect(res.status).toBe(200);
    expect(res.body.some((user) => String(user._id) === String(suspended._id))).toBe(false);
  });

  test('D3.8.2 a suspended account cannot be followed', async () => {
    const suspended = await createUser({
      email: emailFor('suspendedfollow'),
      role: 'suspended',
    });
    const follower = await createUser({ email: emailFor('suspendedfollower') });

    const res = await request(app)
      .post(`/api/users/${suspended._id}/follow`)
      .set('Authorization', `Bearer ${tokenFor(follower._id)}`);

    expect(res.status).toBe(404);
  });

  test('D3.8.3 a suspended account has no public profile', async () => {
    const suspended = await createUser({
      email: emailFor('suspendedprofile'),
      role: 'suspended',
    });

    const res = await request(app).get(`/api/users/${suspended._id}`);
    expect(res.status).toBe(404);
  });
});

describe('D3.9 sharing a party follows the same rules as joining', () => {
  const hostUser = async () => createUser({ email: emailFor(`host_${Math.random().toString(36).slice(2, 7)}`) });

  test('D3.9.1 a private party cannot be shared by a non-host', async () => {
    const host = await hostUser();
    const outsider = await createUser({ email: emailFor('partyoutsider') });
    const party = await Party.create({
      hostId: host._id,
      hostName: host.name,
      title: 'Private Party',
      category: 'Women',
      startTime: new Date(Date.now() + 60 * 60 * 1000),
      endTime: new Date(Date.now() + 2 * 60 * 60 * 1000),
      isPublic: false,
    });

    const res = await request(app)
      .post(`/api/parties/${party._id}/share`)
      .set('Authorization', `Bearer ${tokenFor(outsider._id)}`);

    expect(res.status).toBe(404);
  });

  test('D3.9.2 a cancelled party cannot be shared', async () => {
    const host = await hostUser();
    const party = await Party.create({
      hostId: host._id,
      hostName: host.name,
      title: 'Cancelled Party',
      category: 'Women',
      startTime: new Date(Date.now() + 60 * 60 * 1000),
      endTime: new Date(Date.now() + 2 * 60 * 60 * 1000),
      status: 'cancelled',
    });

    const res = await request(app)
      .post(`/api/parties/${party._id}/share`)
      .set('Authorization', `Bearer ${tokenFor(host._id)}`);

    expect(res.status).toBe(400);
  });
});

describe('D3.5 onboarding cannot self-certify payment setup', () => {
  test('D3.5.1 paymentSetup is refused until a payout method exists', async () => {
    const seller = await createUser({
      email: emailFor('paymentstep'),
      shippingAddress: shipFrom,
    });
    const auth = { Authorization: `Bearer ${tokenFor(seller._id)}` };

    await request(app).post('/api/users/me/onboarding/complete-step').set(auth).send({ step: 'profileSetup' });
    await request(app).post('/api/users/me/onboarding/complete-step').set(auth).send({ step: 'shippingSetup' });
    const payment = await request(app)
      .post('/api/users/me/onboarding/complete-step')
      .set(auth)
      .send({ step: 'paymentSetup' });

    expect(payment.status).toBe(428);
    expect(payment.body.code).toBe('PAYOUT_METHOD_REQUIRED');
    const stored = await User.findById(seller._id).select('onboarding');
    expect(stored.onboarding.steps.paymentSetup.completed).not.toBe(true);
  });
});

describe('D3.6 shipping estimate validates its inputs', () => {
  test('D3.6.1 a negative weight is rejected instead of producing a negative price', async () => {
    const res = await request(app).get('/api/mobile/shipping-estimate?country=US&weight=-5');
    expect(res.status).toBe(400);
  });

  test('D3.6.2 an unknown destination country is rejected', async () => {
    const res = await request(app).get('/api/mobile/shipping-estimate?country=ZZ&weight=1');
    expect(res.status).toBe(400);
  });
});

describe('D3.7 production refuses a brute-forceable JWT secret', () => {
  test('D3.7.1 a short JWT_SECRET is fatal in production', () => {
    const previous = { nodeEnv: process.env.NODE_ENV, secret: process.env.JWT_SECRET };
    try {
      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = 'too-short';
      jest.isolateModules(() => {
        expect(() => require('../config/security').getJwtSecret()).toThrow(/JWT_SECRET/i);
      });
    } finally {
      process.env.NODE_ENV = previous.nodeEnv;
      process.env.JWT_SECRET = previous.secret;
    }
  });
});

describe('D3.10 legal acceptance records only documents the account was shown', () => {
  const acceptBody = (overrides = {}) => ({
    termsVersion: '2026-09-18.1',
    privacyVersion: '2026-09-18.1',
    ageConfirmed: true,
    ...overrides,
  });

  test('D3.10.1 a seller version that is not current is rejected', async () => {
    const user = await createUser({ email: emailFor('legalstale') });

    const res = await request(app)
      .post('/api/legal/accept')
      .set('Authorization', `Bearer ${tokenFor(user._id)}`)
      .send(acceptBody({ sellerVersion: '1999-01-01.1' }));

    expect(res.status).toBe(400);
    const stored = await User.findById(user._id).select('legalConsent');
    expect(stored.legalConsent?.sellerVersion || null).not.toBe('1999-01-01.1');
  });

  test('D3.10.2 a non-string seller version is a 400, not a 500', async () => {
    const user = await createUser({ email: emailFor('legalobject') });

    const res = await request(app)
      .post('/api/legal/accept')
      .set('Authorization', `Bearer ${tokenFor(user._id)}`)
      .send(acceptBody({ sellerVersion: { version: '2026-09-18.1' } }));

    expect(res.status).toBe(400);
  });
});

describe('D3.11 public follower lists are bounded', () => {
  test('D3.11.1 an oversized follower list is capped', async () => {
    const seller = await createUser({ email: emailFor('followed') });
    const followers = await User.insertMany(Array.from({ length: 60 }, (_, i) => ({
      name: `Follower ${i}`,
      email: emailFor(`follower_${i}`),
      country: 'US',
    })));
    await User.updateOne({ _id: seller._id }, { $set: { followers: followers.map((f) => f._id) } });

    const res = await request(app).get(`/api/users/${seller._id}/followers`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(0);
    expect(res.body.length).toBeLessThanOrEqual(50);
  });

  test('D3.11.2 the page size is honoured', async () => {
    const seller = await createUser({ email: emailFor('followed2') });
    const followers = await User.insertMany(Array.from({ length: 30 }, (_, i) => ({
      name: `Page Follower ${i}`,
      email: emailFor(`pagefollower_${i}`),
      country: 'US',
    })));
    await User.updateOne({ _id: seller._id }, { $set: { followers: followers.map((f) => f._id) } });

    const res = await request(app).get(`/api/users/${seller._id}/followers?limit=5`);

    expect(res.status).toBe(200);
    expect(res.body.length).toBe(5);
  });
});
