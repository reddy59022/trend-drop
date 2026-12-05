/**
 * R61 — no revenue leaks in the return/payout unwinds.
 *
 * Three ways the return paths could still lose money, all fixed here:
 *   1. the legacy auto-return cron clawed back with its own inline math that
 *      floored `pending` at zero, forgiving the shortfall when the seller had
 *      already withdrawn the earnings (the platform paid the buyer and kept
 *      nothing to collect);
 *   2. that same clawback ignored vendor splits, so co-vendors kept the share of
 *      a sale that was refunded in full;
 *   3. a multi-vendor clawback that failed on the second partner re-clawed the
 *      first partner on retry, taking money the platform was never owed.
 */
const mongoose = require('mongoose');

jest.mock('../config/payments', () => {
  const actual = jest.requireActual('../config/payments');
  return {
    ...actual,
    issueRefund: jest.fn(),
    releaseAuthorization: jest.fn(),
    retrievePaymentIntent: jest.fn(),
    findPaymentIntent: jest.fn(),
    capturePaymentIntent: jest.fn(),
  };
});

const payments = require('../config/payments');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const { autoProcessReturns } = require('../config/cron');
const { orderStates } = require('../config/orderLifecycle');
const { clawbackVendorShares } = require('../utils/returnSettlement');
const { runReturnStep } = require('../utils/returnSettlement');
const { markPayoutRefunded } = require('../routes/orderLifecycle');

const tag = () => `${Date.now()}${Math.floor(Math.random() * 100000)}`;
const PI = 'pi_r61_auto_return';
const TOTAL = 105;

const mkUser = (name, available = 0) => User.create({
  name, email: `${name.replace(/\s/g, '')}_${tag()}@test.com`, password: 'password123',
  emailVerified: true, country: 'US', currency: 'USD', authProvider: 'email',
  balance: { available, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

const mkListing = (seller) => Listing.create({
  seller: seller._id, title: `R61 listing ${tag()}`, description: 'r61',
  price: 100, currency: 'USD', category: 'Men', condition: 'Good',
  quantity: 1, quantitySold: 1, available: false, sold: true,
  shipsFrom: 'US', status: 'sold',
});

const mkTxn = async ({ seller, listing, vendorSplits }) => Transaction.create({
  buyer: (await buyerOf())._id,
  seller: seller._id,
  listing: listing._id,
  itemPrice: 100, currency: 'USD', status: orderStates.RETURN_IN_TRANSIT, quantity: 1,
  vendorSplits: vendorSplits || undefined,
  paymentBreakdown: {
    subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
    totalPaid: TOTAL, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
    paymentIntentId: PI,
  },
  payout: { status: 'pending' },
});

let buyer;
const buyerOf = async () => {
  if (!buyer) buyer = await mkUser('R61 Buyer', 0);
  return buyer;
};

// The legacy job only looks at pre-returnId, long-shipped in-transit returns.
const ageForLegacyJob = (txnId) => Transaction.collection.updateOne(
  { _id: txnId },
  {
    $set: {
      updatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      'returnDetails.buyerShippedAt': new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    },
    $unset: { 'returnDetails.returnId': '' },
  },
);

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  payments.issueRefund.mockResolvedValue({ id: 're_r61', status: 'succeeded', amount: TOTAL * 100 });
  payments.releaseAuthorization.mockResolvedValue({ id: PI, status: 'canceled' });
  payments.retrievePaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded' });
  payments.findPaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded' });
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  const sellers = await User.find({ name: /^R61 / }, '_id').lean();
  const ids = sellers.map((doc) => doc._id);
  await Transaction.deleteMany({ seller: { $in: ids } });
  await Listing.deleteMany({ seller: { $in: ids } });
  await Payout.deleteMany({ seller: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
});

describe('R61 — the auto-return clawback cannot forgive a shortfall', () => {
  test('R61.1 withdrawn earnings stay a receivable instead of being forgiven', async () => {
    const seller = await mkUser('R61 Shortfall Seller', 0);
    const listing = await mkListing(seller);
    const txn = await mkTxn({ seller, listing });
    await ageForLegacyJob(txn._id);

    await autoProcessReturns();

    const after = await User.findById(seller._id).lean();
    // 92 of earnings, nothing available to take: pending must carry the -92
    // receivable (future sale credits offset it). Flooring it at 0 meant the
    // platform funded the buyer's refund out of its own money.
    expect(after.balance.available).toBe(0);
    expect(after.balance.pending).toBe(-92);
    expect((await Transaction.findById(txn._id).lean()).status).toBe(orderStates.REFUNDED);
  });

  test('R61.2 a refunded multi-vendor sale is clawed back from every vendor', async () => {
    const primary = await mkUser('R61 Primary Seller', 100);
    const partner = await mkUser('R61 Partner Seller', 100);
    const listing = await mkListing(primary);
    const txn = await mkTxn({
      seller: primary,
      listing,
      vendorSplits: [
        { seller: primary._id, amount: 60, commissionPercent: 0, isPrimary: true },
        { seller: partner._id, amount: 32, commissionPercent: 0, isPrimary: false },
      ],
    });
    await ageForLegacyJob(txn._id);

    await autoProcessReturns();

    const afterPrimary = await User.findById(primary._id).lean();
    const afterPartner = await User.findById(partner._id).lean();
    expect(afterPrimary.balance.available).toBe(40);
    expect(afterPartner.balance.available).toBe(68);
    expect(afterPartner.balance.pending).toBe(0);
  });
});

describe('R61 — a partial vendor clawback resumes without taking twice', () => {
  test('R61.3 the partner that already paid is not clawed back again', async () => {
    const primary = await mkUser('R61 Resume Primary', 0);
    const partner = await mkUser('R61 Resume Partner', 0);
    const listing = await mkListing(primary);
    const txn = await mkTxn({ seller: primary, listing });
    const shares = [
      { seller: String(primary._id), amount: 60, isPrimary: true },
      { seller: String(partner._id), amount: 32, isPrimary: false },
    ];

    const calls = [];
    let failedOnce = false;
    const claw = async (sellerId, amount) => {
      calls.push(`${sellerId}:${amount}`);
      if (sellerId === String(partner._id) && !failedOnce) {
        failedOnce = true;
        throw new Error('ledger write failed');
      }
    };

    await expect(clawbackVendorShares({ txnId: txn._id, shares, claw }))
      .rejects.toThrow('ledger write failed');

    // The partner's failed claim was released; the primary's was kept.
    const parked = await Transaction.findById(txn._id).lean();
    expect(parked.returnSettlement.clawedBackVendors.map((entry) => String(entry.seller)))
      .toEqual([String(primary._id)]);

    await clawbackVendorShares({ txnId: txn._id, shares, claw });

    expect(calls.filter((call) => call.startsWith(String(primary._id)))).toHaveLength(1);
    expect(calls.filter((call) => call.startsWith(String(partner._id)))).toHaveLength(2);
    const done = await Transaction.findById(txn._id).lean();
    expect(done.returnSettlement.clawedBackVendors).toHaveLength(2);
  });
});

describe('R61 — a payout row that fails to become refunded is not swallowed', () => {
  test('R61.4 the step stays retryable instead of being marked applied', async () => {
    const seller = await mkUser('R61 Payout Seller', 0);
    const listing = await mkListing(seller);
    const txn = await mkTxn({ seller, listing });

    const spy = jest.spyOn(Payout, 'updateMany').mockRejectedValueOnce(new Error('payout write failed'));
    await expect(runReturnStep(txn, 'payoutRefundedAt', () => markPayoutRefunded(txn)))
      .rejects.toThrow('payout write failed');
    spy.mockRestore();

    const parked = await Transaction.findById(txn._id).lean();
    expect(parked.returnSettlement.payoutRefundedAt).toBeFalsy();
    expect(parked.returnSettlement.applied.payoutRefundedAt).toBeFalsy();

    const payout = await Payout.create({
      seller: seller._id, transaction: txn._id, listing: txn.listing,
      salePrice: 100, commissionAmount: 8, payoutAmount: 92, amount: 92,
      currency: 'USD', status: 'pending',
    });
    expect(await runReturnStep(parked, 'payoutRefundedAt', () => markPayoutRefunded(parked))).toBe(true);

    const refunded = await Payout.findById(payout._id).lean();
    expect(refunded.status).toBe('refunded');
    expect((await Transaction.findById(txn._id).lean()).returnSettlement.applied.payoutRefundedAt)
      .toBeTruthy();
  });
});
