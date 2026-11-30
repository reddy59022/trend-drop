const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../server');
const User = require('../models/User');
const Subscription = require('../models/Subscription');
const SubscriptionPayment = require('../models/SubscriptionPayment');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';

let user;
let userToken;
let other;
let otherToken;

const makeUser = async (name, suffix) => {
  const doc = await User.create({
    name, email: `sub_${suffix}_${Date.now()}@test.com`, password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    shippingAddress: { fullName: 'Seller', street1: '123 St', city: 'City', state: 'CA', postalCode: '90210', country: 'US' },
  });
  return { doc, token: jwt.sign({ id: doc._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const checkout = (token, tier, billingCycle = 'monthly') => request(app)
  .post('/api/subscriptions/checkout')
  .set('Authorization', `Bearer ${token}`)
  .send({ tier, billingCycle });

const markConfirmed = (paymentIntentId) => {
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  const intent = global.__mockPaymentIntents[paymentIntentId];
  if (!intent) throw new Error(`mock intent ${paymentIntentId} not found`);
  intent.status = 'requires_capture';
  return intent;
};

const confirm = (token, paymentIntentId) => request(app)
  .post('/api/subscriptions/confirm')
  .set('Authorization', `Bearer ${token}`)
  .send({ paymentIntentId });

const buy = async (token, tier, billingCycle = 'monthly') => {
  const started = await checkout(token, tier, billingCycle);
  expect(started.status).toBe(200);
  markConfirmed(started.body.paymentIntentId);
  const activated = await confirm(token, started.body.paymentIntentId);
  return { started, activated };
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  ({ doc: user, token: userToken } = await makeUser('Sub Seller', 'seller'));
  ({ doc: other, token: otherToken } = await makeUser('Other Seller', 'other'));
});

afterAll(async () => {
  if (user) await User.findByIdAndDelete(user._id);
  if (other) await User.findByIdAndDelete(other._id);
  await Subscription.deleteMany({ seller: { $in: [user?._id, other?._id].filter(Boolean) } });
  await SubscriptionPayment.deleteMany({ user: { $in: [user?._id, other?._id].filter(Boolean) } });
  await mongoose.connection.close();
});

describe('v51.0 Subscription Seller Plans', () => {
  test('v51.1 - Should list available plans', async () => {
    const res = await request(app).get('/api/subscriptions/plans');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBe(4);
  });

  test('v51.1a - annual plans expose discounted annual prices', async () => {
    const res = await request(app).get('/api/subscriptions/plans');
    const pro = res.body.find((plan) => plan.id === 'pro');
    expect(pro.annualPrice).toBe(287.90);
  });

  test('v51.2 - Should require auth for subscription', async () => {
    const res = await request(app).get('/api/subscriptions');
    expect(res.status).toBe(401);
  });

  test('v51.3 - Should get/create default free subscription', async () => {
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${userToken}`);

    expect(res.status).toBe(200);
    expect(res.body.tier).toBe('free');
    expect(res.body.paymentIntentId).toBeNull();
  });

  test('v51.4 - self-activation without a payment is refused', async () => {
    const res = await request(app)
      .post('/api/subscriptions/subscribe')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ tier: 'pro', billingCycle: 'monthly' });

    expect(res.status).toBe(402);
    const active = await Subscription.findOne({ seller: user._id, status: 'active', tier: 'pro' });
    expect(active).toBeNull();
  });

  test('v51.4a - checkout authorizes the exact plan price without activating it', async () => {
    const res = await checkout(userToken, 'pro', 'monthly');

    expect(res.status).toBe(200);
    expect(res.body.amount).toBe(29.99);
    expect(res.body.clientSecret).toBeDefined();
    expect(res.body.paymentIntentId).toMatch(/^pi_/);

    const stored = global.__mockPaymentIntents[res.body.paymentIntentId];
    expect(stored.amount).toBe(2999);
    expect(stored.metadata).toMatchObject({
      type: 'subscription',
      sellerId: String(user._id),
      tier: 'pro',
      billingCycle: 'monthly',
    });

    const stillFree = await request(app).get('/api/subscriptions')
      .set('Authorization', `Bearer ${userToken}`);
    expect(stillFree.body.tier).toBe('free');
  });

  test('v51.4b - a confirmed payment activates the paid period', async () => {
    const { started, activated } = await buy(userToken, 'pro', 'monthly');

    expect(activated.status).toBe(200);
    expect(activated.body.subscription.tier).toBe('pro');
    expect(activated.body.subscription.paymentIntentId).toBe(started.body.paymentIntentId);
    expect(new Date(activated.body.subscription.endDate).getTime()).toBeGreaterThan(Date.now());
    expect(activated.body.payment.amount).toBe(29.99);

    const charge = await SubscriptionPayment.findOne({
      paymentIntentId: started.body.paymentIntentId,
    }).lean();
    expect(charge).toBeTruthy();
    expect(charge.user.toString()).toBe(user._id.toString());
  });

  test('v51.4c - the same payment cannot activate a second period', async () => {
    const { started, activated } = await buy(userToken, 'basic', 'monthly');
    expect(activated.status).toBe(200);

    const replay = await confirm(userToken, started.body.paymentIntentId);
    expect(replay.status).toBe(409);

    const charges = await SubscriptionPayment.countDocuments({
      paymentIntentId: started.body.paymentIntentId,
    });
    expect(charges).toBe(1);
  });

  test('v51.4d - switching plans charges the new plan and refreshes entitlements', async () => {
    const { activated } = await buy(userToken, 'enterprise', 'annual');

    expect(activated.status).toBe(200);
    expect(activated.body.subscription.tier).toBe('enterprise');
    expect(activated.body.subscription.billingCycle).toBe('annual');
    expect(activated.body.subscription.price).toBe(959.90);
    expect(activated.body.subscription.features).toEqual(expect.objectContaining({
      customDomain: false,
      enhancedPromotions: false,
      prioritySupport: false,
      reducedFees: true,
    }));
  });

  test('v51.4e - an underpaid or foreign intent cannot activate a plan', async () => {
    const started = await checkout(userToken, 'basic', 'annual');
    const stored = markConfirmed(started.body.paymentIntentId);

    stored.amount = 1;
    const underpaid = await confirm(userToken, started.body.paymentIntentId);
    expect(underpaid.status).toBe(400);

    stored.amount = 999;
    const foreign = await confirm(otherToken, started.body.paymentIntentId);
    expect(foreign.status).toBe(403);

    const noIntent = await confirm(userToken, 'pi_does_not_exist');
    expect(noIntent.status).toBe(404);
  });

  test('v51.5 - Should reject invalid tier', async () => {
    const res = await checkout(userToken, 'invalid', 'monthly');
    expect(res.status).toBe(400);
  });

  test('v51.5a - Should reject invalid billing cycle', async () => {
    const res = await checkout(userToken, 'basic', 'weekly');
    expect(res.status).toBe(400);
  });

  test('v51.6 - cancel keeps the paid period and stops renewal', async () => {
    const before = await request(app).get('/api/subscriptions')
      .set('Authorization', `Bearer ${userToken}`);
    const periodEnd = before.body.endDate;

    const res = await request(app)
      .post('/api/subscriptions/cancel')
      .set('Authorization', `Bearer ${userToken}`);

    expect(res.status).toBe(200);
    expect(res.body.subscription.status).toBe('active');
    expect(res.body.subscription.cancelAtPeriodEnd).toBe(true);
    expect(res.body.subscription.endDate).toBe(periodEnd);
  });

  test('v51.7 - an expired paid period falls back to free without losing the record', async () => {
    await Subscription.updateOne(
      { seller: user._id, status: 'active' },
      { $set: { endDate: new Date(Date.now() - 1000) } },
    );

    const res = await request(app).get('/api/subscriptions')
      .set('Authorization', `Bearer ${userToken}`);
    expect(res.status).toBe(200);
    expect(res.body.tier).toBe('free');
    expect(res.body.features.reducedFees).toBe(false);

    const expired = await Subscription.findOne({
      seller: user._id,
      tier: 'enterprise',
      status: 'expired',
    });
    expect(expired).toBeTruthy();
  });
});
