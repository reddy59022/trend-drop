const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const LoyaltyProgram = require('../models/LoyaltyProgram');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `lr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
let user;
let token;

const mkUser = async (suffix, points = 0, currency = 'USD') => {
  const doc = await User.create({
    name: `Loyalty Redeem ${suffix}`,
    email: `loyalty_redeem_${suffix}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency,
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  if (points > 0) {
    await LoyaltyProgram.create({ user: doc._id, points, tier: 'Silver', pointsHistory: [] });
  }
  return doc;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  user = await mkUser('main', 5000);
  token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
});

afterAll(async () => {
  await LoyaltyProgram.deleteMany({ user: { $in: [user._id] } });
  await User.deleteMany({ email: new RegExp(RUN) });
});

test('redeeming points credits the account at $0.01 per point and debits the points', async () => {
  const res = await request(app)
    .post('/api/loyalty/redeem')
    .set('Authorization', `Bearer ${token}`)
    .send({ amount: 2500 });

  expect(res.status).toBe(200);
  expect(res.body.credit).toBe(25);
  expect(res.body.points).toBe(2500);
  expect(res.body.tier).toBe('Silver');

  const fresh = await User.findById(user._id).lean();
  expect(fresh.balance.available).toBe(25);

  const loyalty = await LoyaltyProgram.findOne({ user: user._id });
  expect(loyalty.points).toBe(2500);
  expect(loyalty.pointsHistory).toHaveLength(1);
  expect(loyalty.pointsHistory[0]).toMatchObject({ amount: -2500, reason: 'redemption' });
});

test('insufficient points are rejected without crediting money', async () => {
  const poor = await mkUser('poor', 10);
  const poorToken = jwt.sign({ id: poor._id }, JWT_SECRET, { expiresIn: '30d' });

  const res = await request(app)
    .post('/api/loyalty/redeem')
    .set('Authorization', `Bearer ${poorToken}`)
    .send({ amount: 100 });

  expect(res.status).toBe(400);
  const fresh = await User.findById(poor._id).lean();
  expect(fresh.balance.available).toBe(0);
});

test('two concurrent redemptions cannot spend the same points twice', async () => {
  const racer = await mkUser('racer', 300);
  const racerToken = jwt.sign({ id: racer._id }, JWT_SECRET, { expiresIn: '30d' });

  const [a, b] = await Promise.all([
    request(app).post('/api/loyalty/redeem').set('Authorization', `Bearer ${racerToken}`).send({ amount: 200 }),
    request(app).post('/api/loyalty/redeem').set('Authorization', `Bearer ${racerToken}`).send({ amount: 200 }),
  ]);

  expect([a.status, b.status].sort()).toEqual([200, 400]);
  const fresh = await User.findById(racer._id).lean();
  expect(fresh.balance.available).toBe(2);
  const loyalty = await LoyaltyProgram.findOne({ user: racer._id });
  expect(loyalty.points).toBe(100);
});

test('a tier bookkeeping failure does not fail a redemption that already credited the account', async () => {
  const member = await mkUser('tierfail', 5000);
  const memberToken = jwt.sign({ id: member._id }, JWT_SECRET, { expiresIn: '30d' });
  await LoyaltyProgram.updateOne({ user: member._id }, { $set: { tier: 'Gold' } });
  const save = jest.spyOn(LoyaltyProgram.prototype, 'save').mockRejectedValueOnce(new Error('tier write failed'));

  try {
    const res = await request(app)
      .post('/api/loyalty/redeem')
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ amount: 100 });

    expect(res.status).toBe(200);
    expect(res.body.credit).toBe(1);
    expect(res.body.points).toBe(4900);
    const fresh = await User.findById(member._id).lean();
    expect(fresh.balance.available).toBe(1);
  } finally {
    save.mockRestore();
  }
});

test('credit is returned in the account currency instead of being assumed USD', async () => {
  const member = await mkUser('eur', 100, 'EUR');
  const memberToken = jwt.sign({ id: member._id }, JWT_SECRET, { expiresIn: '30d' });

  const status = await request(app)
    .get('/api/loyalty')
    .set('Authorization', `Bearer ${memberToken}`);
  expect(status.status).toBe(200);
  expect(status.body.currency).toBe('EUR');

  const res = await request(app)
    .post('/api/loyalty/redeem')
    .set('Authorization', `Bearer ${memberToken}`)
    .send({ amount: 100 });

  expect(res.status).toBe(200);
  // 100 points are worth $1, which converts to €0.92 — the account is credited
  // the USD value in its own currency, not one euro per dollar of points.
  expect(res.body.creditUsd).toBe(1);
  expect(res.body.credit).toBe(0.92);
  expect(res.body.currency).toBe('EUR');
  const fresh = await User.findById(member._id).lean();
  expect(fresh.balance.available).toBe(0.92);
  expect(fresh.balance.currency).toBe('EUR');
});
