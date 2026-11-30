const mongoose = require('mongoose');
const Subscription = require('../models/Subscription');
const User = require('../models/User');
const { calculatePaymentBreakdown } = require('../config/payments');
const { sellerPlatformFeePercent, PLATFORM_FEE_PERCENT } = require('../services/subscriptionEntitlements');

const RUN = `sf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
let seller;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await User.create({
    name: 'Fee Seller',
    email: `fee_seller_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
});

afterAll(async () => {
  await Subscription.deleteMany({ seller: seller._id });
  await User.deleteOne({ _id: seller._id });
});

beforeEach(async () => {
  await Subscription.deleteMany({ seller: seller._id });
});

describe('subscription platform fee entitlement', () => {
  test('a seller without a paid subscription pays the free-plan 8%', async () => {
    expect(await sellerPlatformFeePercent(seller._id)).toBe(8);
  });

  test('a settled, unexpired basic plan lowers the fee to 6%', async () => {
    await Subscription.create({
      seller: seller._id,
      tier: 'basic',
      status: 'active',
      paymentIntentId: 'pi_fee_basic',
      endDate: new Date(Date.now() + 86400000),
    });
    expect(await sellerPlatformFeePercent(seller._id)).toBe(6);
  });

  test('a stored tier without a settled payment is not an entitlement', async () => {
    await Subscription.create({
      seller: seller._id,
      tier: 'pro',
      status: 'active',
      paymentIntentId: null,
      endDate: new Date(Date.now() + 86400000),
    });
    expect(await sellerPlatformFeePercent(seller._id)).toBe(8);
  });

  test('an expired paid period falls back to 8%', async () => {
    await Subscription.create({
      seller: seller._id,
      tier: 'enterprise',
      status: 'active',
      paymentIntentId: 'pi_fee_expired',
      endDate: new Date(Date.now() - 1000),
    });
    expect(await sellerPlatformFeePercent(seller._id)).toBe(8);
  });

  test('the checkout breakdown uses the server-resolved rate for both fees and net', () => {
    const discounted = calculatePaymentBreakdown(100, 'US', 'US', 1, 1, {
      platformFeePercent: PLATFORM_FEE_PERCENT.pro,
    });
    expect(discounted.seller.platformFeePercent).toBe(5);
    expect(discounted.seller.platformFee).toBe(5);
    expect(discounted.seller.sellerEarnings).toBe(95);
    expect(discounted.platform.commission).toBe(5);
  });

  test('an out-of-range rate cannot be supplied through options', () => {
    const breakdown = calculatePaymentBreakdown(100, 'US', 'US', 1, 1, {
      platformFeePercent: 500,
    });
    expect(breakdown.seller.platformFeePercent).toBe(8);
    expect(breakdown.seller.platformFee).toBe(8);
  });
});
