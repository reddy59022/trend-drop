const mongoose = require('mongoose');
const User = require('../models/User');
const LoyaltyProgram = require('../models/LoyaltyProgram');
const { reversePurchasePoints } = require('../services/loyaltyAwards');

const RUN = `lref_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

const mkBuyer = async (suffix) => User.create({
  name: `Loyalty Refund ${suffix}`,
  email: `loyalty_refund_${suffix}_${RUN}@test.com`,
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

afterAll(async () => {
  await LoyaltyProgram.deleteMany({});
  await User.deleteMany({ email: new RegExp(RUN) });
});

test('a refunded purchase reverses its points exactly once', async () => {
  const buyer = await mkBuyer('full');
  const transaction = new mongoose.Types.ObjectId();
  const listing = new mongoose.Types.ObjectId();
  await LoyaltyProgram.create({
    user: buyer._id,
    points: 1500,
    tier: 'Silver',
    pointsHistory: [{ amount: 1500, reason: 'purchase', transaction, listing }],
  });

  const first = await reversePurchasePoints({ _id: transaction, buyer: buyer._id, listing });
  expect(first.reversed).toBe(true);
  expect(first.points).toBe(0);

  const second = await reversePurchasePoints({ _id: transaction, buyer: buyer._id, listing });
  expect(second.reversed).toBe(false);

  const loyalty = await LoyaltyProgram.findOne({ user: buyer._id });
  expect(loyalty.points).toBe(0);
  expect(loyalty.pointsHistory.filter((entry) => entry.reason === 'refund')).toHaveLength(1);
  expect(loyalty.pointsHistory.find((entry) => entry.reason === 'refund')).toMatchObject({
    amount: -1500,
    transaction,
  });
});

test('reversing an already-redeemed award cannot be spent again', async () => {
  const buyer = await mkBuyer('redeemed');
  const transaction = new mongoose.Types.ObjectId();
  await LoyaltyProgram.create({
    user: buyer._id,
    points: 100,
    tier: 'Gold',
    pointsHistory: [
      { amount: 5000, reason: 'purchase', transaction },
      { amount: -2500, reason: 'redemption' },
      { amount: -2400, reason: 'redemption' },
    ],
  });

  const result = await reversePurchasePoints({ _id: transaction, buyer: buyer._id });
  expect(result.reversed).toBe(true);
  expect(result.points).toBe(-4900);

  const loyalty = await LoyaltyProgram.findOne({ user: buyer._id });
  expect(loyalty.points).toBe(-4900);
  expect(loyalty.tier).toBe('Silver');
});
