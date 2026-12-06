/**
 * Defect batch 14 — background jobs and scheduled maintenance.
 *
 * One test per defect. Every case below fails against the code as it stood
 * before the fix that accompanies it; the comment states the user-visible (or
 * money-visible) wrong behaviour, not the implementation detail.
 */
const mongoose = require('mongoose');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Auction = require('../models/Auction');
const Return = require('../models/Return');
const { sellerReadyFields } = require('./support/sellerReady');
const { buildMetricReset } = require('../services/testDataReset');

const {
  expireListings,
  cleanExpiredTokens,
  activateAuctions,
  autoCancelUnshippedOrders,
  autoProcessOrders,
  autoProcessReturns,
  settleDeliveredReturn,
} = require('../config/cron');

const DAY = 24 * 60 * 60 * 1000;
let seller;
let buyer;

const makeUser = async (label) => User.create({
  ...sellerReadyFields(),
  name: `${label} user`,
  email: `${label}_${Date.now()}_${Math.random().toString(36).slice(2)}@test.com`,
  password: 'password123',
  country: 'US',
  currency: 'USD',
  emailVerified: true,
  authProvider: 'email',
});

const makeListing = (overrides = {}) => Listing.create({
  seller: seller._id,
  title: `Cron fixture ${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  description: 'fixture',
  price: 100,
  category: 'Women',
  condition: 'Good',
  quantity: 1,
  quantitySold: 0,
  available: true,
  sold: false,
  status: 'active',
  shipsFrom: 'US',
  currency: 'USD',
  ...overrides,
});

const makeIntent = (status = 'requires_capture', amountCents = 11000) => {
  const id = `pi_cron_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  // The mock registry is created lazily by the payment harness; tests seed it
  // directly so the job sees a real provider status.
  if (!global.__mockPaymentIntents) global.__mockPaymentIntents = {};
  global.__mockPaymentIntents[id] = {
    id,
    status,
    amount: amountCents,
    metadata: { buyerId: String(buyer._id) },
  };
  return id;
};

const makeTxn = async (listing, overrides = {}) => Transaction.create({
  listing: listing._id,
  buyer: buyer._id,
  seller: seller._id,
  itemPrice: 100,
  currency: 'USD',
  quantity: 1,
  paymentBreakdown: {
    subtotal: 100,
    originalSubtotal: 100,
    discountAmount: 0,
    shippingCost: 5,
    buyerProtectionFee: 5,
    totalPaid: 110,
    platformFee: 8,
    platformFeePercent: 8,
    sellerEarnings: 92,
  },
  status: 'paid',
  ...overrides,
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await makeUser('b14seller');
  buyer = await makeUser('b14buyer');
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 50));
});

afterEach(() => {
  jest.restoreAllMocks();
  delete global.__mockRefunds;
});

describe('14 · background jobs', () => {
  test('B14.1 expiry does not pull a listing out from under a live auction', async () => {
    // Bids are binding and the close job crowns a winner. Expiring the listing
    // mid-auction leaves every bidder holding a card authorization for an item
    // that can no longer be sold, and settlement then builds an order from a
    // draft listing.
    const listing = await makeListing({ expiresAt: new Date(Date.now() - DAY) });
    await Auction.create({
      listing: listing._id,
      seller: seller._id,
      startTime: new Date(Date.now() - DAY),
      endTime: new Date(Date.now() + DAY),
      status: 'active',
    });

    await expireListings();

    const after = await Listing.findById(listing._id);
    expect(after.status).toBe('active');
    expect(after.available).toBe(true);
  });

  test('B14.2 an unavailable listing past its expiry still stops being active', async () => {
    // The job filtered on `available: true`, so a listing the seller paused
    // before it expired stayed `active` forever: it kept its place in the
    // seller's active list and was never re-drafted.
    const listing = await makeListing({
      expiresAt: new Date(Date.now() - DAY),
      available: false,
    });

    await expireListings();

    const after = await Listing.findById(listing._id);
    expect(after.status).toBe('draft');
    expect(after.available).toBe(false);
  });

  test('B14.3 token cleanup clears an expired e-mail verification token', async () => {
    // Password-reset material is cleaned here, verification material was not:
    // an expired verification token stayed on the account (and in every dump)
    // indefinitely.
    const user = await makeUser('b14verify');
    await User.updateOne({ _id: user._id }, {
      $set: {
        verificationToken: 'deadbeef',
        verificationTokenExpires: new Date(Date.now() - DAY),
      },
    });
    const live = await makeUser('b14verifylive');
    await User.updateOne({ _id: live._id }, {
      $set: {
        verificationToken: 'stillvalid',
        verificationTokenExpires: new Date(Date.now() + DAY),
      },
    });

    await cleanExpiredTokens();

    const cleared = await User.findById(user._id);
    expect(cleared.verificationToken).toBeNull();
    expect(cleared.verificationTokenExpires).toBeNull();
    const kept = await User.findById(live._id);
    expect(kept.verificationToken).toBe('stillvalid');
  });

  test('B14.4 a scheduled auction on a deleted listing is cancelled, not activated', async () => {
    // Activating it opened bidding on an item that cannot be bought; the
    // settlement then created an order for a listing the seller (or an admin)
    // had removed.
    const listing = await makeListing({ status: 'deleted', sold: true, quantity: 0 });
    const auction = await Auction.create({
      listing: listing._id,
      seller: seller._id,
      startTime: new Date(Date.now() - 60 * 1000),
      endTime: new Date(Date.now() + DAY),
      status: 'scheduled',
    });

    await activateAuctions();

    const after = await Auction.findById(auction._id);
    expect(after.status).toBe('cancelled');
  });

  test('B14.5 auto-cancel does not resurrect a listing the seller deleted', async () => {
    // Restocking set `available: true` unconditionally, so a soft-deleted
    // listing came back into the catalogue — buyable again — while its seller
    // had removed it.
    const listing = await makeListing({
      status: 'deleted',
      sold: true,
      available: false,
      quantity: 0,
      quantitySold: 1,
    });
    const txn = await makeTxn(listing, {
      createdAt: new Date(Date.now() - 8 * DAY),
      paymentBreakdown: {
        subtotal: 100,
        originalSubtotal: 100,
        discountAmount: 0,
        shippingCost: 5,
        buyerProtectionFee: 5,
        totalPaid: 110,
        platformFee: 8,
        platformFeePercent: 8,
        sellerEarnings: 92,
        paymentIntentId: makeIntent('requires_capture'),
      },
    });

    await autoCancelUnshippedOrders();

    const after = await Listing.findById(listing._id);
    expect(after.status).toBe('deleted');
    expect(after.available).toBe(false);
    expect((await Transaction.findById(txn._id)).status).toBe('auto_cancelled');
  });

  test('B14.6 auto-cancel never drives quantitySold below zero', async () => {
    // A multi-quantity listing whose earlier units were already restocked (a
    // return, a previous cancellation) went negative, which corrupts every
    // sales figure the seller sees.
    const listing = await makeListing({ quantity: 5, quantitySold: 0, sold: false });
    await makeTxn(listing, {
      quantity: 2,
      createdAt: new Date(Date.now() - 8 * DAY),
      paymentBreakdown: {
        subtotal: 200,
        originalSubtotal: 200,
        discountAmount: 0,
        shippingCost: 5,
        buyerProtectionFee: 5,
        totalPaid: 210,
        platformFee: 16,
        platformFeePercent: 8,
        sellerEarnings: 184,
        paymentIntentId: makeIntent('requires_capture'),
      },
    });

    await autoCancelUnshippedOrders();

    const after = await Listing.findById(listing._id);
    expect(after.quantity).toBe(7);
    expect(after.quantitySold).toBe(0);
  });

  test('B14.7 return settlement keeps the payout\'s provider reference', async () => {
    // Replacing the payout subdocument dropped `transactionId`, the only link
    // back to the refunded charge — so later reconciliation and disputes could
    // no longer find the payment.
    const listing = await makeListing({ sold: true, available: false, quantity: 0, quantitySold: 1 });
    const paymentIntentId = makeIntent('succeeded');
    const txn = await makeTxn(listing, {
      status: 'return_in_transit',
      payout: { status: 'completed', transactionId: paymentIntentId, processedAt: new Date() },
      paymentBreakdown: {
        subtotal: 100,
        originalSubtotal: 100,
        discountAmount: 0,
        shippingCost: 5,
        buyerProtectionFee: 5,
        totalPaid: 110,
        platformFee: 8,
        platformFeePercent: 8,
        sellerEarnings: 92,
        paymentIntentId,
      },
      returnDetails: { trackingNumber: `RET${Date.now()}`, buyerShippedAt: new Date(Date.now() - 2 * DAY) },
    });
    const returnRequest = await Return.create({
      transaction: txn._id,
      buyer: buyer._id,
      seller: seller._id,
      listing: listing._id,
      reason: 'Defective',
      refundAmount: 110,
      returnShippingResponsibility: 'seller',
      status: 'shipped',
      trackingNumber: txn.returnDetails.trackingNumber,
      returnTrackingNumber: txn.returnDetails.trackingNumber,
    });
    txn.returnDetails.returnId = returnRequest._id;
    await txn.save();

    const settled = await settleDeliveredReturn(txn, returnRequest, Date.now());
    expect(settled).toBe(true);

    const after = await Transaction.findById(txn._id);
    expect(after.status).toBe('refunded');
    expect(after.payout.status).toBe('refunded');
    expect(String(after.payout.transactionId)).toBe(String(paymentIntentId));
  });

  test('B14.8 return settlement refunds only the cash part and restores the credit', async () => {
    // The buyer paid 30 of the 110 with account credit, so the card only ever
    // held 80. Refunding 110 to the card paid them the credit twice, and the
    // credit itself was never restored.
    const listing = await makeListing({ sold: true, available: false, quantity: 0, quantitySold: 1 });
    const paymentIntentId = makeIntent('succeeded');
    const txn = await makeTxn(listing, {
      status: 'return_in_transit',
      payout: { status: 'completed', transactionId: paymentIntentId },
      paymentBreakdown: {
        subtotal: 100,
        originalSubtotal: 100,
        discountAmount: 0,
        shippingCost: 5,
        buyerProtectionFee: 5,
        totalPaid: 110,
        accountCredit: 30,
        platformFee: 8,
        platformFeePercent: 8,
        sellerEarnings: 92,
        paymentIntentId,
      },
      returnDetails: { trackingNumber: `RET${Date.now()}`, buyerShippedAt: new Date(Date.now() - 2 * DAY) },
    });
    const returnRequest = await Return.create({
      transaction: txn._id,
      buyer: buyer._id,
      seller: seller._id,
      listing: listing._id,
      reason: 'Defective',
      refundAmount: 110,
      returnShippingResponsibility: 'seller',
      status: 'shipped',
      trackingNumber: txn.returnDetails.trackingNumber,
      returnTrackingNumber: txn.returnDetails.trackingNumber,
    });
    txn.returnDetails.returnId = returnRequest._id;
    await txn.save();
    await User.updateOne({ _id: buyer._id }, { $set: { 'balance.available': 0, 'balance.currency': 'USD' } });

    await settleDeliveredReturn(txn, returnRequest, Date.now());

    // The card only held 80 of the 110; the other 30 was account credit.
    expect(global.__mockRefunds?.[paymentIntentId]?.amount).toBe(8000);
    const after = await Transaction.findById(txn._id);
    expect(after.paymentBreakdown.accountCreditRestoredAt).toBeTruthy();
    const freshBuyer = await User.findById(buyer._id);
    expect(freshBuyer.balance.available).toBe(30);
  });

  test('B14.9 a test-data reset clears the inbox whose orders it deleted', () => {
    // The reset wipes every collection except users, so every notification a
    // kept account still holds points at a transaction, listing or offer the
    // same reset removed: the inbox renders dead links, and the daily
    // orphan-notification audit raises alerts about the database it just reset.
    const reset = buildMetricReset();
    expect(reset.notifications).toEqual([]);
  });

  test('B14.10 one failing return does not stop every other return in the run', async () => {
    // 5a had no per-return isolation and notified the buyer with a
    // whole-document save(). One failure threw out of the loop, so 5b/5c never
    // ran for ANY seller that hour and no return was ever rejected again.
    const firstListing = await makeListing({ sold: true, available: false, quantity: 0, quantitySold: 1 });
    const firstTxn = await makeTxn(firstListing, {
      status: 'return_requested',
      returnDetails: { requestedAt: new Date(Date.now() - 4 * DAY) },
    });
    const secondListing = await makeListing({ sold: true, available: false, quantity: 0, quantitySold: 1 });
    const secondTxn = await makeTxn(secondListing, {
      status: 'return_requested',
      returnDetails: { requestedAt: new Date(Date.now() - 4 * DAY) },
    });
    jest.spyOn(User.prototype, 'save').mockRejectedValue(new Error('VersionError: No matching document found'));

    await autoProcessReturns();

    jest.restoreAllMocks();
    const rejected = await Transaction.find({
      _id: { $in: [firstTxn._id, secondTxn._id] },
      status: 'return_rejected',
    });
    expect(rejected).toHaveLength(2);
  });
});
