/**
 * USD-denominated reward amounts must be paid in the member's money.
 *
 * Referral rewards ($10) and insurance premiums/coverage limits ($100/$500/
 * $2000) are platform amounts quoted in USD. Both features credited the raw
 * USD number straight into a local-currency balance, so an Italian referrer was
 * paid €10 for a $10 reward (more than promised) and an Italian seller's €1000
 * shipment insured for $100 could be paid €100 of cover.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Referral = require('../models/Referral');
const ShippingInsurance = require('../models/ShippingInsurance');
const { convertPrice, convertPriceFloor } = require('../config/currencies');

const RUN = `mcf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const DAY = 24 * 60 * 60 * 1000;

let referrer;
let invited;
let admin;
let seller;
let listing;

const makeUser = (name, overrides = {}) => User.create({
  name,
  email: `${name.toLowerCase()}_${RUN}@test.com`,
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'IT',
  currency: 'EUR',
  shippingAddress: {
    fullName: name, street1: 'Via Roma 1', city: 'Milano', state: 'MI',
    postalCode: '20121', country: 'IT',
  },
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'EUR' },
  ...overrides,
});

beforeAll(async () => {
  referrer = await makeUser('RewardReferrer');
  invited = await makeUser('RewardInvited');
  admin = await makeUser('RewardAdmin', { role: 'admin' });
  seller = await makeUser('InsuranceSeller');
  listing = await Listing.create({
    title: `Insurance item ${RUN}`, description: 'insured', price: 1000,
    currency: 'EUR', category: 'Women', condition: 'Good', seller: seller._id,
    shipsFrom: 'IT', available: true, status: 'active',
  });
});

afterAll(async () => {
  if (!referrer?._id) return;
  await Referral.deleteMany({ referrer: referrer._id });
  await ShippingInsurance.deleteMany({ seller: seller._id });
  await Transaction.deleteMany({ seller: seller._id });
  await Listing.deleteMany({ seller: seller._id });
  await User.deleteMany({ _id: { $in: [referrer._id, invited._id, admin._id, seller._id] } });
});

describe('USD reward amounts paid in the member currency', () => {
  test('the invited member is credited the EUR value of the $10 signup reward', async () => {
    await Referral.create({
      referrer: referrer._id,
      code: `REF${Date.now() % 1000000}`,
      uses: 0,
      maxUses: null,
      rewardAmount: 10,
      currency: 'USD',
      status: 'active',
      expiresAt: new Date(Date.now() + 30 * DAY),
    });
    const code = await Referral.findOne({ referrer: referrer._id });
    const res = await request(app)
      .post('/api/referrals/apply')
      .set('Authorization', `Bearer ${tokenFor(invited._id)}`)
      .send({ code: code.code });

    expect(res.status).toBe(200);
    const after = await User.findById(invited._id);
    expect(after.balance.available).toBe(convertPriceFloor(10, 'EUR'));
    expect(after.balance.currency).toBe('EUR');
    expect(res.body.currency).toBe('EUR');
  });

  test('claiming a referral pays the referrer in EUR, not USD units', async () => {
    const res = await request(app)
      .post('/api/referrals/claim')
      .set('Authorization', `Bearer ${tokenFor(referrer._id)}`)
      .send({});

    expect(res.status).toBe(200);
    const after = await User.findById(referrer._id);
    expect(after.balance.available).toBe(convertPriceFloor(10, 'EUR'));
    expect(after.balance.available).toBeLessThan(10);
    expect(res.body.message).toContain('EUR');
  });

  test('an insurance payout is capped and premium-deducted in the sale currency', async () => {
    const txn = await Transaction.create({
      listing: listing._id,
      buyer: invited._id,
      seller: seller._id,
      itemPrice: 1000,
      currency: 'EUR',
      quantity: 1,
      status: 'paid',
      paymentBreakdown: {
        subtotal: 1000, shippingCost: 0, buyerProtectionFee: 0, tax: 0,
        totalPaid: 1000, platformFee: 80, platformFeePercent: 8, sellerEarnings: 920,
      },
    });

    const purchase = await request(app)
      .post('/api/shipping-insurance/purchase')
      .set('Authorization', `Bearer ${tokenFor(seller._id)}`)
      .send({ transactionId: String(txn._id), coverageType: 'basic' });
    expect(purchase.status).toBe(201);
    const insurance = await ShippingInsurance.findById(purchase.body.insurance._id);

    await request(app)
      .post(`/api/shipping-insurance/${insurance._id}/claim`)
      .set('Authorization', `Bearer ${tokenFor(seller._id)}`)
      .send({ reason: 'lost', description: 'Carrier lost the parcel' });

    const review = await request(app)
      .put(`/api/shipping-insurance/${insurance._id}/claim/review`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`)
      .send({ status: 'approved' });
    expect(review.status).toBe(200);

    const refund = await request(app)
      .post(`/api/shipping-insurance/${insurance._id}/refund`)
      .set('Authorization', `Bearer ${tokenFor(seller._id)}`)
      .send({});
    expect(refund.status).toBe(200);

    // Basic cover is $100 → €92 at the platform rate; the $15-ish premium is
    // deducted in the same local currency.
    const limitLocal = convertPrice(ShippingInsurance.getCoverageLimit('basic'), 'EUR');
    const premiumLocal = convertPrice(insurance.premium, 'EUR');
    const expected = round2(Math.max(0, limitLocal - premiumLocal));
    const after = await User.findById(seller._id);
    expect(after.balance.available).toBe(expected);
    expect(after.balance.available).toBeLessThanOrEqual(limitLocal);

    const settled = await ShippingInsurance.findById(insurance._id);
    expect(settled.claim.payoutCurrency).toBe('EUR');
  }, 30000);
});
