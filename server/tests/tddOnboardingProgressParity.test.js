/**
 * One account, one setup percentage.
 *
 * Two endpoints report onboarding progress: GET /api/users/me/onboarding/progress
 * and GET /api/seller/status. The first counted EVERY completed step
 * (including the optional identity verification) over five setup steps, so a
 * seller who uploaded identity documents reached "100% complete" while still
 * unable to publish, and the two endpoints disagreed for the same account.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const SellerVerification = require('../models/SellerVerification');
const { getJwtSecret } = require('../config/security');
const { sellerReadyFields } = require('./support/sellerReady');

const RUN = `progress_${Date.now()}`;
const users = [];
const tokenFor = (id) => jwt.sign({ id }, getJwtSecret(), { expiresIn: '1d' });

const makeSeller = async (label) => {
  const user = await User.create({
    name: `Progress ${label}`,
    email: `progress_${label}_${RUN}@example.test`,
    password: 'StrongPass123!',
    emailVerified: true,
    role: 'user',
    country: 'US',
    currency: 'USD',
    ...sellerReadyFields(),
  });
  users.push(user._id);
  return user;
};

const ALL_STEPS = ['profileSetup', 'firstListing', 'shippingSetup', 'paymentSetup', 'tipsReview', 'identityVerification'];

// sellerReadyFields() starts every test user fully onboarded, so clear every
// step first and then complete only the ones this case asks for.
const completeSteps = async (user, stepNames) => {
  const reset = Object.fromEntries(ALL_STEPS.map((name) => [
    `onboarding.steps.${name}`,
    { completed: false, completedAt: null },
  ]));
  const done = Object.fromEntries(stepNames.map((name) => [
    `onboarding.steps.${name}`,
    { completed: true, completedAt: new Date() },
  ]));
  await User.updateOne({ _id: user._id }, {
    $set: {
      'onboarding.completed': false,
      'onboarding.completedAt': null,
      ...reset,
      ...done,
    },
  });
};

const submitIdentity = async (user) => {
  await SellerVerification.create({
    seller: user._id,
    status: 'pending',
    legalName: 'Progress Tester',
    documentType: 'passport',
    submittedAt: new Date(),
    documents: [],
  });
  await User.updateOne({ _id: user._id }, {
    $set: { 'onboarding.steps.identityVerification': { completed: true, completedAt: new Date() } },
  });
};

const progressOf = async (user) => {
  const [status, progress] = await Promise.all([
    request(app).get('/api/seller/status').set('Authorization', `Bearer ${tokenFor(user._id)}`),
    request(app).get('/api/users/me/onboarding/progress').set('Authorization', `Bearer ${tokenFor(user._id)}`),
  ]);
  expect(status.status).toBe(200);
  expect(progress.status).toBe(200);
  return { status: status.body.onboarding.progress, progress: progress.body.progress };
};

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
});

afterAll(async () => {
  await SellerVerification.deleteMany({ seller: { $in: users } });
  await User.deleteMany({ _id: { $in: users } });
});

describe('onboarding progress parity', () => {
  test('optional identity documents do not count toward setup progress', async () => {
    const user = await makeSeller('identity');
    await completeSteps(user, ['profileSetup', 'shippingSetup']);
    await submitIdentity(user);

    const { status, progress } = await progressOf(user);

    // 2 of 5 setup steps; the optional document step is not setup progress.
    expect(progress).toBe(40);
    expect(status).toBe(40);
  });

  test('a seller who can publish reports complete on both endpoints', async () => {
    const user = await makeSeller('nolisting');
    await completeSteps(user, ['profileSetup', 'shippingSetup', 'paymentSetup', 'tipsReview']);
    await User.updateOne({ _id: user._id }, {
      $set: { 'onboarding.completed': true, 'onboarding.completedAt': new Date() },
    });
    await submitIdentity(user);

    const { status, progress } = await progressOf(user);

    expect(progress).toBe(100);
    expect(status).toBe(100);
  });

  test('both endpoints reach 100 together once the first listing exists', async () => {
    const user = await makeSeller('listed');
    await completeSteps(user, ['profileSetup', 'shippingSetup', 'paymentSetup', 'tipsReview', 'firstListing']);
    await submitIdentity(user);

    const { status, progress } = await progressOf(user);

    expect(progress).toBe(100);
    expect(status).toBe(100);
  });
});
