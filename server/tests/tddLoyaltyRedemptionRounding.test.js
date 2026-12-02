/**
 * TDD — redeeming points must never pay out more USD value than the points hold.
 *
 * Points are worth $0.01 each, and the credit is paid into the member's account
 * currency. Converting $0.07 to pounds gives £0.0553, which the currency grid
 * rounds to £0.06 — worth $1.0139. Redeeming one point at a time repeats that
 * rounding gain on every single redemption: a pound member could redeem 100
 * points as 100 separate transactions for £1.00 ($1.27) instead of £0.79, a 27%
 * payout the points never earned. Yen has the same problem in the other
 * direction (£ displayed vs paid) and every currency rounds somewhere.
 *
 * The credit is therefore truncated onto the target currency's own grid, so the
 * platform never pays out more than it collected and the account is never
 * credited a value the points do not cover.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const LoyaltyProgram = require('../models/LoyaltyProgram');
const { toUsdAmount } = require('../config/currencies');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `loyround_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const cleanup = { userIds: [] };

const mkUser = async (tag, points, currency) => {
  const user = await User.create({
    name: `Loyalty round ${tag}`,
    email: `loyalty_round_${tag}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency,
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  cleanup.userIds.push(user._id);
  if (points > 0) {
    await LoyaltyProgram.create({ user: user._id, points, tier: 'Silver', pointsHistory: [] });
  }
  return user;
};

const tokenFor = (id) => jwt.sign({ id }, JWT_SECRET, { expiresIn: '30d' });

const redeem = (user, amount) => request(app)
  .post('/api/loyalty/redeem')
  .set('Authorization', `Bearer ${tokenFor(user._id)}`)
  .send({ amount });

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

afterAll(async () => {
  await LoyaltyProgram.deleteMany({ user: { $in: cleanup.userIds } });
  await User.deleteMany({ _id: { $in: cleanup.userIds } });
});

describe('loyalty redemption rounding never overpays', () => {
  test('one point is refused in pounds instead of rounding up to £0.01', async () => {
    const member = await mkUser('gbp1', 10, 'GBP');
    const res = await redeem(member, 1);

    // $0.01 is £0.0079: less than the smallest pound unit, so no money moves.
    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(/enough points/i);

    const fresh = await User.findById(member._id).lean();
    expect(fresh.balance.available).toBe(0);
    const loyalty = await LoyaltyProgram.findOne({ user: member._id }).lean();
    expect(loyalty.points).toBe(10);
    expect(loyalty.pointsHistory).toHaveLength(0);
  });

  test('pounds are truncated, so 100 points pay £0.79 rather than £0.80', async () => {
    const member = await mkUser('gbp100', 100, 'GBP');
    const res = await redeem(member, 100);

    expect(res.status).toBe(200);
    expect(res.body.creditUsd).toBe(1);
    expect(res.body.credit).toBe(0.79);
    expect(res.body.currency).toBe('GBP');
    expect(toUsdAmount(res.body.credit, 'GBP')).toBeLessThanOrEqual(1.0000001);

    const fresh = await User.findById(member._id).lean();
    expect(fresh.balance.available).toBe(0.79);
  });

  test('yen are truncated to whole yen', async () => {
    const member = await mkUser('jpy100', 100, 'JPY');
    const res = await redeem(member, 100);

    expect(res.status).toBe(200);
    // $1 = ¥149.5 — paying ¥150 would give the member $1.0033 for $1.00.
    expect(res.body.credit).toBe(149);
    expect(Number.isInteger(res.body.credit)).toBe(true);
    expect(toUsdAmount(res.body.credit, 'JPY')).toBeLessThanOrEqual(1.0000001);
  });

  test('each currency pays at most the USD value of the points redeemed', async () => {
    const cases = [
      ['EUR', 25], ['GBP', 7], ['JPY', 333], ['KRW', 1234], ['INR', 99],
      ['BRL', 41], ['HUF', 51], ['CHF', 13], ['AUD', 88], ['KWD', 60],
      ['TND', 45], ['SEK', 19], ['NGN', 77], ['IDR', 250],
    ];
    for (const [currency, points] of cases) {
      const member = await mkUser(`sweep_${currency}`, points, currency);
      const res = await redeem(member, points);
      expect(res.status).toBe(200);

      const usdValue = toUsdAmount(res.body.credit, currency);
      expect(usdValue).toBeLessThanOrEqual(points / 100 + 1e-9);
      const fresh = await User.findById(member._id).lean();
      expect(fresh.balance.available).toBe(res.body.credit);
    }
  });
});
