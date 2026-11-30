const mongoose = require('mongoose');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const LoyaltyProgram = require('../models/LoyaltyProgram');
const { awardPurchasePoints } = require('../services/loyaltyAwards');

const RUN = `la_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
let buyer;
let seller;
let listing;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  buyer = await User.create({
    name: 'Loyalty Buyer',
    email: `loyalty_buyer_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  seller = await User.create({
    name: 'Loyalty Seller',
    email: `loyalty_seller_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  listing = await Listing.create({
    seller: seller._id,
    title: `Loyalty Item ${RUN}`,
    description: 'd',
    price: 42,
    category: 'Men',
    condition: 'New with tags',
    available: true,
    quantity: 1,
    shipsFrom: 'US',
  });
});

afterAll(async () => {
  await Transaction.deleteMany({ buyer: buyer._id });
  await LoyaltyProgram.deleteMany({ user: buyer._id });
  await Listing.deleteOne({ _id: listing._id });
  await User.deleteMany({ _id: { $in: [buyer._id, seller._id] } });
});

test('a completed purchase awards one point per dollar and never twice', async () => {
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: seller._id,
    itemPrice: 42.75,
    currency: 'USD',
    paymentBreakdown: { subtotal: 42.75, totalPaid: 47, sellerEarnings: 39.33 },
    status: 'completed',
  });

  const first = await awardPurchasePoints(txn);
  expect(first.awarded).toBe(true);
  expect(first.points).toBe(42);

  const retry = await awardPurchasePoints(txn);
  expect(retry.awarded).toBe(false);
  expect(retry.reason).toBe('already_awarded');

  const loyalty = await LoyaltyProgram.findOne({ user: buyer._id });
  expect(loyalty.points).toBe(42);
  expect(loyalty.pointsHistory).toHaveLength(1);
  expect(String(loyalty.pointsHistory[0].transaction)).toBe(String(txn._id));
});

test('the buyer tier updates from the real earned balance', async () => {
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: seller._id,
    itemPrice: 5000,
    currency: 'USD',
    paymentBreakdown: { subtotal: 5000, totalPaid: 5250, sellerEarnings: 4600 },
    status: 'completed',
  });

  const result = await awardPurchasePoints(txn);
  expect(result.awarded).toBe(true);
  expect(result.totalPoints).toBe(5042);
  expect(result.tier).toBe('Gold');
});
