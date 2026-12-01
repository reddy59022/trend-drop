/**
 * One-time platform admin grant.
 *
 * Requirement: the production database had no administrator at all, so the
 * owner's account (reddy59022@gmail.com) must be able to hold the admin role
 * and reach every admin surface. There is no Render shell or database
 * credential available to this repository's operators, so the grant happens
 * once on a production boot and is recorded, never repeated.
 *
 * The dangerous failure modes are what these tests pin down:
 *   - re-promoting an account that a later admin deliberately demoted
 *     (the marker must win over the boot),
 *   - promoting deleted or suspended accounts,
 *   - writing a marker when the account did not exist yet (it must retry
 *     after the owner registers).
 */
const mongoose = require('mongoose');
const User = require('../models/User');
const AdminGrant = require('../models/AdminGrant');
const { grantAdminOnce, runPlatformAdminBootstrap, BOOTSTRAP_KEY_PREFIX } = require('../utils/adminGrant');

const RUN = `grant_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const PASS = 'password123';
const emails = [];
const keys = [];

const mkEmail = (p) => {
  const email = `${p}_${RUN}_${Math.random().toString(36).slice(2, 8)}@example.test`;
  emails.push(email);
  return email;
};

const keyFor = (email) => {
  const key = `${BOOTSTRAP_KEY_PREFIX}:${email}`;
  keys.push(key);
  return key;
};

const createUser = (email, overrides = {}) => User.create({
  name: 'Grant Candidate',
  email,
  password: PASS,
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  stats: { totalSales: 0, totalPurchases: 0, strikes: 0 },
  ...overrides,
});

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
});

afterAll(async () => {
  await User.deleteMany({ email: { $in: emails } });
  await AdminGrant.deleteMany({ key: { $in: keys } });
});

describe('grantAdminOnce — one recorded promotion, never repeated', () => {
  it('promotes an existing account to admin and records the grant', async () => {
    const email = mkEmail('granted');
    const key = keyFor(email);
    await createUser(email);

    const result = await grantAdminOnce({ email, key });

    expect(result.status).toBe('granted');
    expect(result.promoted).toBe(true);
    const user = await User.findOne({ email });
    expect(user.role).toBe('admin');
    const marker = await AdminGrant.findOne({ key });
    expect(marker).not.toBeNull();
    expect(marker.email).toBe(email);
    expect(String(marker.userId)).toBe(String(user._id));
  });

  it('does not re-promote an account that an admin demoted later', async () => {
    const email = mkEmail('demoted');
    const key = keyFor(email);
    const user = await createUser(email);

    await grantAdminOnce({ email, key });
    // A different admin deliberately demotes the account afterwards.
    await User.updateOne({ _id: user._id }, { $set: { role: 'user' } });

    const second = await grantAdminOnce({ email, key });

    expect(second.status).toBe('already_granted');
    const after = await User.findById(user._id);
    expect(after.role).toBe('user');
  });

  it('leaves no marker when the account does not exist yet, so a later boot can still grant', async () => {
    const email = mkEmail('missing');
    const key = keyFor(email);

    const first = await grantAdminOnce({ email, key });
    expect(first.status).toBe('user_missing');
    expect(await AdminGrant.findOne({ key })).toBeNull();

    await createUser(email);
    const second = await grantAdminOnce({ email, key });
    expect(second.status).toBe('granted');
    expect((await User.findOne({ email })).role).toBe('admin');
  });

  it('never resurrects a deleted account', async () => {
    const email = mkEmail('deleted');
    const key = keyFor(email);
    await createUser(email, { deletedAt: new Date() });

    const result = await grantAdminOnce({ email, key });

    expect(result.status).toBe('skipped_deleted');
    expect((await User.findOne({ email })).role).not.toBe('admin');
    expect(await AdminGrant.findOne({ key })).toBeNull();
  });

  it('never lifts a suspension by granting admin', async () => {
    const email = mkEmail('suspended');
    const key = keyFor(email);
    await createUser(email, { role: 'suspended', previousRole: 'user' });

    const result = await grantAdminOnce({ email, key });

    expect(result.status).toBe('skipped_suspended');
    expect((await User.findOne({ email })).role).toBe('suspended');
    expect(await AdminGrant.findOne({ key })).toBeNull();
  });

  it('records exactly one grant when two boots race each other', async () => {
    const email = mkEmail('race');
    const key = keyFor(email);
    await createUser(email);

    const [a, b] = await Promise.all([
      grantAdminOnce({ email, key }),
      grantAdminOnce({ email, key }),
    ]);

    expect([a.status, b.status].sort()).toEqual(['already_granted', 'granted']);
    expect(await AdminGrant.countDocuments({ key })).toBe(1);
    expect((await User.findOne({ email })).role).toBe('admin');
  });
});

describe('runPlatformAdminBootstrap — production only, env overridable', () => {
  it('does nothing outside production', async () => {
    const email = mkEmail('dev');
    await createUser(email);

    const result = await runPlatformAdminBootstrap({ env: { NODE_ENV: 'test', BOOTSTRAP_ADMIN_EMAIL: email } });

    expect(result.status).toBe('disabled');
    expect((await User.findOne({ email })).role).not.toBe('admin');
  });

  it('grants the configured address on a production boot', async () => {
    const email = mkEmail('prod');
    const key = keyFor(email);
    await createUser(email);

    const result = await runPlatformAdminBootstrap({
      env: { NODE_ENV: 'production', BOOTSTRAP_ADMIN_EMAIL: email },
    });

    expect(result.status).toBe('granted');
    expect((await User.findOne({ email })).role).toBe('admin');
    expect(await AdminGrant.findOne({ key })).not.toBeNull();
  });

  it('rejects an empty address instead of granting a wildcard', async () => {
    const result = await runPlatformAdminBootstrap({
      env: { NODE_ENV: 'production', BOOTSTRAP_ADMIN_EMAIL: '   ' },
    });
    expect(result.status).toBe('invalid_email');
  });
});
