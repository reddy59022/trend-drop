/**
 * R36 — money rounding + cash-out guard.
 *
 * Proven defects:
 *   roundToCurrency(1.005,'USD') -> 1     (expected 1.01; 1.005*100 is
 *                                          100.49999999999999 in binary float)
 *   roundToCurrency(2.675,'USD') -> 2.68  (inconsistent with the above)
 *   utils/balances.round2(1.005) -> 1.01  (the other "round to grid" helper
 *                                          adds EPSILON, so the two disagree)
 *   withdrawAvailable(user,'-50') -> filter {$gte:-50} always matches and
 *                                    $inc credits 50 — a negative cash-out
 *                                    creates money.
 */
const mongoose = require('mongoose');
const User = require('../models/User');
const { roundToCurrency } = require('../utils/money');
const { withdrawAvailable } = require('../utils/balances');
const { sellerReadyFields } = require('./support/sellerReady');

describe('R36 money rounding', () => {
  test('R36.20 rounds a float-boundary half cent UP, not down', () => {
    expect(roundToCurrency(1.005, 'USD')).toBe(1.01);
    expect(roundToCurrency(2.675, 'USD')).toBe(2.68);
    expect(roundToCurrency(0.145, 'USD')).toBe(0.15);
    expect(roundToCurrency(10.075, 'USD')).toBe(10.08);
  });

  test('R36.21 keeps rounding ordinary amounts and negative amounts correctly', () => {
    expect(roundToCurrency(1.004, 'USD')).toBe(1);
    expect(roundToCurrency(1.006, 'USD')).toBe(1.01);
    expect(roundToCurrency(-1.005, 'USD')).toBe(-1.01);
    expect(roundToCurrency(192.86, 'JPY')).toBe(193);
    expect(roundToCurrency(1.005, 'KWD')).toBe(1.005);
  });

  test('R36.22 a negative or zero amount cannot be rounded into Infinity/NaN', () => {
    expect(roundToCurrency(undefined, 'USD')).toBe(0);
    expect(roundToCurrency('abc', 'USD')).toBe(0);
  });
});

describe('R36 cash-out guard', () => {
  let user;

  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
    }
    user = await User.create({
      ...sellerReadyFields(),
      name: 'R36 Cash Seller',
      email: 'r36_cash@test.com',
      password: 'password123',
      emailVerified: true,
      country: 'US',
      currency: 'USD',
      balance: { available: 100, pending: 0, totalEarned: 100, totalPaidOut: 0, currency: 'USD' },
    });
  });

  afterAll(async () => {
    await User.deleteMany({ email: 'r36_cash@test.com' });
  });

  test.each([['negative', -50], ['zero', 0]])(
    'R36.23 withdrawAvailable refuses a %s amount and leaves the balance untouched',
    async (_label, amount) => {
      await User.updateOne({ _id: user._id }, { $set: { 'balance.available': 100 } });

      const result = await withdrawAvailable(user._id, amount);
      expect(result).toBeNull();

      const fresh = await User.findById(user._id).lean();
      expect(fresh.balance.available).toBe(100);
    },
  );

  test('R36.24 withdrawAvailable still pays out a valid amount', async () => {
    await User.updateOne({ _id: user._id }, { $set: { 'balance.available': 100 } });
    const result = await withdrawAvailable(user._id, 40);
    expect(result).toBeTruthy();
    const fresh = await User.findById(user._id).lean();
    expect(fresh.balance.available).toBe(60);
  });
});
