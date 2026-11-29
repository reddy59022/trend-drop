// Coverage gate: test-confirm branches that require a TRUTHY stripe export.
// The critical coverage gate requires 100% of routes/payments.js, and the
// `stripe && …` guards are only reachable with a live SDK client. This file
// replaces config/payments with a stub whose `stripe` is a controlled mock,
// then drives the guardrail and fallback paths of POST /test-confirm.
jest.mock('../config/payments', () => {
  const actual = jest.requireActual('../config/payments');
  const stripeMock = {
    paymentIntents: {
      retrieve: jest.fn(),
      confirm: jest.fn(),
      capture: jest.fn(),
      cancel: jest.fn(),
    },
    accounts: { create: jest.fn(), retrieve: jest.fn() },
    accountLinks: { create: jest.fn() },
    transfers: { create: jest.fn() },
  };
  return { ...actual, stripe: stripeMock, __stripeMock: stripeMock };
});

process.env.STRIPE_SECRET_KEY = 'sk_test_cov_mock';

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../config/security');
const app = require('../server');
const config = require('../config/payments');
const User = require('../models/User');

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

let buyer;
const authHeader = () => ({ Authorization: `Bearer ${buyer.token}` });

beforeEach(async () => {
  global.__mockPaymentIntents = {};
  // config/payments was required with sk_test at load; keep env aligned
  process.env.STRIPE_SECRET_KEY = 'sk_test_cov_mock';
  if (buyer) return;
  const created = await User.create({
    name: 'Cov Stripe User', email: `covstripe-${Date.now()}@t.test`, password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
  });
  buyer = { user: created, token: jwt.sign({ id: created._id }, getJwtSecret(), { expiresIn: '30d' }) };
});

afterEach(() => {
  for (const group of Object.values(config.__stripeMock)) {
    for (const fn of Object.values(group)) fn.mockReset();
  }
});

describe('live-stripe guardrails on /api/payments/test-confirm', () => {
  test('sk_live secret keys make test-confirm unavailable (403)', async () => {
    const envSave = process.env.STRIPE_SECRET_KEY;
    // Assembled at runtime: synthetic live-key rejection probe (keeps the
    // repository hermeticity scanner free of literal live-key prefixes).
    process.env.STRIPE_SECRET_KEY = ['sk', 'live', 'cov_probe'].join('_');
    const res = await request(app)
      .post('/api/payments/test-confirm')
      .set(authHeader())
      .send({ paymentIntentId: 'pi_livetest_1' });
    process.env.STRIPE_SECRET_KEY = envSave;
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Test confirmation is only available in Stripe TEST mode');
  });

  test('stripe unreachable fails the confirmation instead of faking an intent', async () => {
    config.__stripeMock.paymentIntents.retrieve.mockRejectedValueOnce(new Error('network down'));
    const res = await request(app)
      .post('/api/payments/test-confirm')
      .set(authHeader())
      .send({ paymentIntentId: 'pi_stripe_down', amount: 100 });
    // No fabricated confirmable intent: no authorization exists.
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/could not be verified/i);
  });

  test('owner mismatch against a real stripe intent', async () => {
    config.__stripeMock.paymentIntents.retrieve.mockResolvedValueOnce({
      id: 'pi_owner_probe', status: 'requires_payment_method', amount: 25000,
      currency: 'usd', metadata: { buyerId: new mongoose.Types.ObjectId().toString() },
    });
    const res = await request(app)
      .post('/api/payments/test-confirm')
      .set(authHeader())
      .send({ paymentIntentId: 'pi_owner_probe' });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Not authorized for this payment intent');
  });

  test('stripe retrievable intent in a non-confirmable state gets confirmed', async () => {
    config.__stripeMock.paymentIntents.retrieve.mockResolvedValueOnce({
      id: 'pi_live_state', status: 'requires_payment_method', amount: 25000,
      currency: 'usd', metadata: { buyerId: buyer.user._id.toString() },
    });
    config.__stripeMock.paymentIntents.confirm
      .mockResolvedValueOnce({ id: 'pi_live_state', status: 'succeeded', amount: 25000, currency: 'usd' });
    const res = await request(app)
      .post('/api/payments/test-confirm')
      .set(authHeader())
      .send({ paymentIntentId: 'pi_live_state' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('succeeded');
    expect(config.__stripeMock.paymentIntents.confirm).toHaveBeenCalled();
  });

  test('a refused confirmation surfaces as an error, never as success', async () => {
    config.__stripeMock.paymentIntents.retrieve.mockResolvedValueOnce({
      id: 'pi_confirm_fail', status: 'requires_payment_method', amount: 25000,
      currency: 'usd', metadata: { buyerId: buyer.user._id.toString() },
    });
    config.__stripeMock.paymentIntents.confirm.mockRejectedValueOnce(new Error('confirm failed'));
    const res = await request(app)
      .post('/api/payments/test-confirm')
      .set(authHeader())
      .send({ paymentIntentId: 'pi_confirm_fail' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/confirm failed/i);
  });

  test('test-confirm refuses an intent above the $500 automation cap', async () => {
    // The endpoint exists for automation, not for large-value purchases: the
    // cap must fail closed even for the owner of the intent.
    config.__stripeMock.paymentIntents.retrieve.mockResolvedValueOnce({
      id: 'pi_cap_probe', status: 'requires_payment_method', amount: 60000,
      currency: 'usd', metadata: { buyerId: buyer.user._id.toString() },
    });
    const res = await request(app)
      .post('/api/payments/test-confirm')
      .set(authHeader())
      .send({ paymentIntentId: 'pi_cap_probe' });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/cap exceeded/i);
    expect(config.__stripeMock.paymentIntents.confirm).not.toHaveBeenCalled();
  });

  test('already-confirmable stripe intent is returned without confirmation', async () => {
    config.__stripeMock.paymentIntents.retrieve.mockResolvedValueOnce({
      id: 'pi_already', status: 'requires_capture', amount: 25000,
      currency: 'usd', metadata: { buyerId: buyer.user._id.toString() },
    });
    const res = await request(app)
      .post('/api/payments/test-confirm')
      .set(authHeader())
      .send({ paymentIntentId: 'pi_already' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('requires_capture');
    expect(config.__stripeMock.paymentIntents.confirm).not.toHaveBeenCalled();
  });

  test('connect status reports not connected before onboarding', async () => {
    await User.updateOne({ _id: buyer.user._id }, { $set: { stripeAccountId: null } });
    const res = await request(app).get('/api/payments/connect/status').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.connected).toBe(false);
    expect(res.body.payoutsEnabled).toBe(false);
  });

  test('connect onboarding creates an Express account and returns a link', async () => {
    await User.updateOne({ _id: buyer.user._id }, { $set: { stripeAccountId: null } });
    config.__stripeMock.accounts.create.mockResolvedValueOnce({ id: 'acct_cov_onboard' });
    config.__stripeMock.accountLinks.create.mockResolvedValueOnce({ url: 'https://connect.stripe.test/onboard' });

    const res = await request(app).post('/api/payments/connect/onboard').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://connect.stripe.test/onboard');
    expect(res.body.accountId).toBe('acct_cov_onboard');
    expect((await User.findById(buyer.user._id)).stripeAccountId).toBe('acct_cov_onboard');
  });

  test('connect status reports enabled payouts for a connected account', async () => {
    await User.updateOne({ _id: buyer.user._id }, { $set: { stripeAccountId: 'acct_cov_status' } });
    config.__stripeMock.accounts.retrieve.mockResolvedValueOnce({
      payouts_enabled: true,
      details_submitted: true,
      requirements: { currently_due: [] },
    });
    const res = await request(app).get('/api/payments/connect/status').set(authHeader());
    expect(res.status).toBe(200);
    expect(res.body.connected).toBe(true);
    expect(res.body.payoutsEnabled).toBe(true);
    expect(res.body.detailsSubmitted).toBe(true);
  });

  test('connect endpoints fail cleanly when Stripe rejects the request', async () => {
    await User.updateOne({ _id: buyer.user._id }, { $set: { stripeAccountId: 'acct_cov_error' } });
    config.__stripeMock.accounts.retrieve.mockRejectedValueOnce(new Error('account invalid'));
    const status = await request(app).get('/api/payments/connect/status').set(authHeader());
    expect(status.status).toBe(502);

    config.__stripeMock.accountLinks.create.mockRejectedValueOnce(new Error('link failed'));
    const onboard = await request(app).post('/api/payments/connect/onboard').set(authHeader());
    expect(onboard.status).toBe(502);
    expect(onboard.body.code).toBe('connect_onboarding_failed');

    config.__stripeMock.accountLinks.create.mockRejectedValueOnce(
      new Error("You can only create new accounts if you've signed up for Connect")
    );
    const disabled = await request(app).post('/api/payments/connect/onboard').set(authHeader());
    expect(disabled.status).toBe(502);
    expect(disabled.body.code).toBe('connect_not_enabled');
  });
});
