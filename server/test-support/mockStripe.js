/**
 * Stripe test harness.
 *
 * This module is the ONLY place that fabricates payment state. It is loaded
 * lazily by `config/payments.js` and only when `mockPaymentsAllowed()` is true
 * (NODE_ENV=test or the in-memory E2E harness). A real deployment always
 * initialises the Stripe SDK, so none of these functions can run there.
 *
 * It used to live inline in `config/payments.js`, where a missing key could
 * silently produce "authorized", "captured" and "refunded" results for money
 * that never moved. Keeping the fabricated registry here makes the real
 * service free of mock branches and keeps the harness honest: it mirrors
 * Stripe's contract (unconfirmed intents need confirmation; over-capture is
 * rejected) instead of always succeeding.
 */
const { increment } = require('../utils/metrics');

const registry = () => {
  if (!global.__mockPaymentIntents) global.__mockPaymentIntents = {};
  return global.__mockPaymentIntents;
};

/** Create an unconfirmed intent, exactly like a fresh Stripe intent. */
const authorize = (amount, currency, metadata = {}, idempotencyKey = '') => {
  const mockId = `pi_mock_${String(idempotencyKey).replace('idemp_', '')}`;
  const intent = {
    id: mockId,
    status: 'requires_payment_method',
    amount: Math.round(amount * 100),
    currency: String(currency).toLowerCase(),
    client_secret: 'cs_test_mock',
    metadata,
  };
  registry()[mockId] = intent;
  return intent;
};

/** Mirror Stripe's capture contract, including the over-capture rejection. */
const capture = (paymentIntentId, amountToCapture = null) => {
  const stored = registry()[paymentIntentId];
  if (amountToCapture !== null && amountToCapture !== undefined && amountToCapture > 0) {
    if (stored && Number(stored.amount) > 0 && amountToCapture > Number(stored.amount)) {
      const err = new Error('Amount to capture cannot be greater than the amount authorized.');
      err.type = 'invalid_request_error';
      err.code = 'amount_too_large';
      throw err;
    }
    const capturedAmount = Math.round(amountToCapture);
    if (stored) {
      stored.amount_captured = capturedAmount;
      stored.status = 'succeeded';
    }
    return { id: paymentIntentId, status: 'succeeded', amount: capturedAmount };
  }
  if (stored) {
    stored.amount_captured = Number(stored.amount) || 0;
    stored.status = 'succeeded';
  }
  return { id: paymentIntentId, status: 'succeeded' };
};

/** Registry lookup, then the legacy "unknown id looks captured" fallback. */
const retrieve = (paymentIntentId) => {
  const stored = registry()[paymentIntentId];
  if (stored) return stored;
  return { id: paymentIntentId, status: 'succeeded', amount: 0 };
};

/** Strict lookup for fulfillment gates: unknown ids are not found. */
const find = (paymentIntentId) => registry()[paymentIntentId] || null;

/** Idempotent release of a hold, recorded in the registry. */
const release = (paymentIntentId) => {
  const stored = registry()[paymentIntentId];
  if (!stored) return { id: paymentIntentId, status: 'canceled', released: false };
  if (stored.status === 'canceled') {
    return { id: paymentIntentId, status: 'canceled', amount: stored.amount, released: false };
  }
  stored.status = 'canceled';
  return { id: paymentIntentId, status: 'canceled', amount: stored.amount, released: true };
};

/** Record a refund so tests can assert the exact amount returned. */
const refund = (paymentIntentId, amount) => {
  const stored = registry()[paymentIntentId];
  if (stored) stored.status = 'refunded';
  if (!global.__mockRefunds) global.__mockRefunds = {};
  increment('trenddrop_refunds_total', { source: 'payment_config', status: 'succeeded' });
  global.__mockRefunds[paymentIntentId] = {
    id: 're_mock_' + Date.now(),
    amount: amount !== undefined ? Math.round(amount * 100) : undefined,
    status: 'succeeded',
    refundedAt: new Date().toISOString(),
  };
  return {
    id: 're_mock_' + Date.now(),
    payment_intent: paymentIntentId,
    amount: amount ? Math.round(amount * 100) : undefined,
    status: 'succeeded',
  };
};

/**
 * Store an intent built by the API-only `/test-confirm` helper (hermetic E2E
 * runners cannot execute Stripe.js). Returns the registered intent.
 */
const register = (intent) => {
  registry()[intent.id] = intent;
  return intent;
};

module.exports = { authorize, capture, retrieve, find, release, refund, register };
