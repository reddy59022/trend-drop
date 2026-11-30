/**
 * A cash-out must be idempotent per WITHDRAWAL, not per amount. Two separate
 * $50 withdrawals inside Stripe's 24h window previously shared one idempotency
 * key, so the provider returned the first transfer while the route debited the
 * seller's balance a second time.
 */
const mockTransfersCreate = jest.fn();

jest.mock('stripe', () => jest.fn(() => ({
  transfers: { create: mockTransfersCreate },
})));

jest.mock('../models/User', () => ({
  findById: jest.fn(async () => ({ stripeAccountId: 'acct_withdrawal_test' })),
}));

describe('PAYOUT-IDEM.1 withdrawal-scoped idempotency', () => {
  const previousEnv = process.env.NODE_ENV;
  const previousKey = process.env.STRIPE_SECRET_KEY;
  const previousE2E = process.env.E2E_IN_MEMORY;
  let processSellerPayout;

  beforeAll(() => {
    process.env.NODE_ENV = 'production';
    process.env.STRIPE_SECRET_KEY = 'sk_test_withdrawal_idempotency';
    delete process.env.E2E_IN_MEMORY;
    processSellerPayout = require('../config/payments').processSellerPayout;
  });

  afterAll(() => {
    process.env.NODE_ENV = previousEnv;
    if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previousKey;
    if (previousE2E === undefined) delete process.env.E2E_IN_MEMORY;
    else process.env.E2E_IN_MEMORY = previousE2E;
  });

  test('two same-amount withdrawals produce two distinct transfers', async () => {
    const byKey = new Map();
    let sequence = 0;
    mockTransfersCreate.mockImplementation(async (params, options) => {
      const key = options.idempotencyKey;
      if (!byKey.has(key)) {
        sequence += 1;
        byKey.set(key, { id: `tr_withdrawal_${sequence}`, status: 'paid' });
      }
      return byKey.get(key);
    });

    const first = await processSellerPayout('seller_1', 50, 'USD', 'bank', 'withdrawal-a');
    const second = await processSellerPayout('seller_1', 50, 'USD', 'bank', 'withdrawal-b');

    expect(first.id).not.toBe(second.id);
    expect(byKey.size).toBe(2);
  });
});