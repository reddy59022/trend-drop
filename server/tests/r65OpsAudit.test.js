/**
 * R65 — operations/settlement defects found by reading the money jobs.
 *
 * R65.1 `reconcileSettlements` scans candidates in `createdAt` order, so rows it
 *   has already audited but could not pay (`unknown`, `conflict`,
 *   `out_of_scope`) permanently occupy the front of a limited window. Once
 *   `limit` such rows exist, a NEW withheld order is never scanned at all: the
 *   repair reports "nothing to pay" forever while sellers stay unpaid.
 *
 * R65.2 After the money moved, `stampReconciled`'s write was not isolated: a
 *   single failed stamp threw out of the loop and abandoned every remaining row
 *   in the batch — the run paid one seller and reported nothing.
 *
 * R65.3 The return-settlement audit stamped a stalled row and the verdict
 *   terminal-ly excluded it: the stall was reported exactly ONCE, then invisible
 *   to every later audit, alert and admin view even though nothing had been
 *   fixed. An unresolved stall must keep being reported.
 *
 * R65.4 A return settlement whose claims are all fresh (`in_progress`) is
 *   re-scanned on every run and never stamped, so a handful of live settlements
 *   filled the whole limited window and hid an older, genuinely stalled one.
 *
 * R65.5 The auction hold-retry job walked the N newest closed auctions instead of
 *   the holds themselves, so a hold stuck on an auction beyond that window was
 *   never retried: the bidder's money stayed frozen.
 *
 * R65.6 The label-refund retry job had no per-row isolation: one carrier error
 *   aborted the whole batch, so every later label was never refunded (postage
 *   the platform had already paid for).
 *
 * R65.7 `releaseReserves` read the seller document, computed a new balance and
 *   saved the whole stale subdocument. A credit that landed in between (payout,
 *   refund, insurance) was silently overwritten: money the seller was owed
 *   vanished from `available`.
 *
 * R65.8 `Payout` has no `refundedAt` path, so every `$set: { refundedAt }` on a
 *   payout was silently dropped by strict mode — refunded payouts carried no
 *   refund date at all.
 */
jest.mock('../utils/settlement', () => ({
  releaseSellerSettlement: jest.fn(async () => ({ paid: true })),
}));

jest.mock('../services/labelRefunds', () => ({
  retryQueuedLabelRefunds: jest.fn(async () => ({ recovered: 0 })),
}));

jest.mock('../services/shippingPurchase', () => ({
  refundTransactionLabel: jest.fn(),
}));

jest.mock('../config/payments', () => {
  const actual = jest.requireActual('../config/payments');
  return {
    ...actual,
    releaseAuthorization: jest.fn(async () => ({ released: true })),
  };
});

const mongoose = require('mongoose');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const Auction = require('../models/Auction');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const { reconcileSettlements } = require('../utils/settlementAudit');
const { reconcileReturnSettlements } = require('./../utils/returnSettlementAudit');
const {
  retryAuctionAuthorizationReleases,
  retryPendingLabelRefunds,
  releaseReserves,
} = require('../config/cron');
const { CLAIM_STALE_MS } = require('../utils/claims');

const RUN = `r65_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const PAYOUT_PAST = new Date(Date.now() - 60 * 60 * 1000);
const MINUTE_AGO = new Date(Date.now() - 60 * 1000);
const OLD_CLAIM = new Date(Date.now() - CLAIM_STALE_MS * 3);

const makeUser = (label, balance = {}) => User.create({
  name: `R65 ${label}`,
  email: `r65_${label}_${RUN}@test.com`,
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
  balance: { available: 0, pending: 0, totalEarned: 0, ...balance },
});

const makeListing = (seller, extra = {}) => Listing.create({
  title: `R65 ${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  description: 'r65 listing',
  price: 100, currency: 'USD', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 10, shipsFrom: 'US', ...extra,
});

/** A completed sale whose payout was deferred and never swept. */
const makeWithheldSale = async (seller, { audit = null, createdAt = new Date() } = {}) => {
  const listing = await makeListing(seller);
  return Transaction.create({
    buyer: new mongoose.Types.ObjectId(),
    seller: seller._id,
    listing: listing._id,
    quantity: 1,
    itemPrice: 100,
    currency: 'USD',
    amount: 100,
    status: 'completed',
    createdAt,
    paymentBreakdown: {
      subtotal: 100, shippingCost: 0, buyerProtectionFee: 0, tax: 0,
      totalPaid: 108, sellerEarnings: 92, shippingPayout: 0,
    },
    settlementHold: { reason: 'new_seller', releaseAfter: PAYOUT_PAST, releasedAt: null },
    ...(audit ? { settlementAudit: audit } : {}),
  });
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('R65.1 — an already-audited row cannot starve the settlement scan', () => {
  test('a new withheld order is scanned even when the window is full of audited rows', async () => {
    // A brand-new seller, so the 14-day hold was genuinely possible.
    const seller = await makeUser('starve', { pending: 1000 });
    // Two rows the audit already concluded it cannot pay, older than the new one.
    await makeWithheldSale(seller, {
      createdAt: new Date(Date.now() - 40 * 86400000),
      audit: { verdict: 'unknown', reconciledAt: new Date(Date.now() - 3600 * 1000) },
    });
    await makeWithheldSale(seller, {
      createdAt: new Date(Date.now() - 30 * 86400000),
      audit: { verdict: 'conflict', reconciledAt: new Date(Date.now() - 3600 * 1000) },
    });
    const payable = await makeWithheldSale(seller, { createdAt: new Date() });

    const report = await reconcileSettlements({ apply: false, limit: 2 });

    expect(report.scanned).toBe(2);
    const row = report.findings.find((f) => f.transactionId === String(payable._id));
    expect(row).toBeTruthy();
    expect(row.verdict).toBe('unpaid');
    expect(row.action).toBe('would_release');
  });
});

describe('R65.2 — one failed stamp cannot abandon the rest of the batch', () => {
  test('a stamp write failure still releases every remaining withheld row', async () => {
    const seller = await makeUser('stampfail', { pending: 1000 });
    const first = await makeWithheldSale(seller, { createdAt: new Date(Date.now() - 3000) });
    const second = await makeWithheldSale(seller, { createdAt: new Date(Date.now() - 2000) });

    const realUpdateOne = Transaction.updateOne.bind(Transaction);
    let rejected = false;
    const spy = jest.spyOn(Transaction, 'updateOne').mockImplementation((filter, update, ...rest) => {
      const set = update && update.$set ? update.$set : null;
      const isStamp = set && set['settlementHold.releasedAt'] && set['settlementAudit.reconciledAt'];
      if (isStamp && !rejected) {
        rejected = true;
        return Promise.reject(new Error('stamp write failed'));
      }
      return realUpdateOne(filter, update, ...rest);
    });

    let report;
    try {
      report = await reconcileSettlements({ apply: true, limit: 10 });
    } finally {
      spy.mockRestore();
    }

    expect(report).toBeTruthy();
    // Both orders' money moved: the poisoned stamp must not stop the queue.
    const releasedIds = report.released.map((row) => row.transactionId);
    expect(releasedIds).toEqual(expect.arrayContaining([String(first._id), String(second._id)]));
    expect(report.counts.failed).toBeGreaterThanOrEqual(1);
  });
});

describe('R65.3 — an unresolved stall keeps being reported', () => {
  test('the second audit run still lists a stall that was never fixed', async () => {
    const seller = await makeUser('restall');
    const listing = await makeListing(seller);
    const txn = await Transaction.create({
      buyer: new mongoose.Types.ObjectId(),
      seller: seller._id,
      listing: listing._id,
      quantity: 1,
      itemPrice: 100,
      currency: 'USD',
      amount: 100,
      status: 'refunded',
      paymentBreakdown: { subtotal: 100, shippingCost: 0, buyerProtectionFee: 0, tax: 0, totalPaid: 100, sellerEarnings: 92 },
      returnSettlement: {
        confirmed: ['inventoryRestoredAt', 'sellerClawedBackAt'],
        inventoryRestoredAt: OLD_CLAIM,
        sellerClawedBackAt: OLD_CLAIM,
      },
    });

    const first = await reconcileReturnSettlements({ apply: true, limit: 200 });
    expect(first.stalled.some((row) => row.transactionId === String(txn._id))).toBe(true);

    // Nobody fixed it, so the next nightly run must still page for it.
    const second = await reconcileReturnSettlements({ apply: true, limit: 200 });
    expect(second.stalled.some((row) => row.transactionId === String(txn._id))).toBe(true);
  });
});

describe('R65.4 — live settlements cannot hide an older stall', () => {
  test('a fresh in_progress settlement does not consume the only scan slot', async () => {
    const seller = await makeUser('live-vs-stall');
    const listingA = await makeListing(seller);
    const listingB = await makeListing(seller);

    // Claimed a minute ago: still live, must not be reported as a stall.
    const live = await Transaction.create({
      buyer: new mongoose.Types.ObjectId(),
      seller: seller._id,
      listing: listingA._id,
      quantity: 1,
      itemPrice: 100,
      currency: 'USD',
      amount: 100,
      status: 'refunded',
      paymentBreakdown: { subtotal: 100, shippingCost: 0, buyerProtectionFee: 0, tax: 0, totalPaid: 100, sellerEarnings: 92 },
      returnSettlement: {
        confirmed: ['inventoryRestoredAt'],
        inventoryRestoredAt: MINUTE_AGO,
      },
    });
    const stalled = await Transaction.create({
      buyer: new mongoose.Types.ObjectId(),
      seller: seller._id,
      listing: listingB._id,
      quantity: 1,
      itemPrice: 100,
      currency: 'USD',
      amount: 100,
      status: 'refunded',
      paymentBreakdown: { subtotal: 100, shippingCost: 0, buyerProtectionFee: 0, tax: 0, totalPaid: 100, sellerEarnings: 92 },
      returnSettlement: {
        confirmed: ['sellerClawedBackAt'],
        sellerClawedBackAt: OLD_CLAIM,
      },
    });
    // Only this test's two rows may compete for the single slot.
    await Transaction.updateMany(
      { _id: { $nin: [live._id, stalled._id] }, 'returnSettlement.confirmed.0': { $exists: true } },
      {
        $set: {
          'returnSettlement.audit.verdict': 'complete',
          'returnSettlement.audit.checkedAt': new Date(),
        },
      },
    );

    // First run: the live settlement is the one in the window, and it is
    // reported as in-progress (not as a stall).
    const firstRun = await reconcileReturnSettlements({ apply: true, limit: 1 });
    expect(firstRun.counts.in_progress).toBe(1);
    expect(firstRun.stalled.length).toBe(0);

    // Second run: the live settlement must not win the same slot again, or the
    // older abandoned settlement behind it is never audited.
    const report = await reconcileReturnSettlements({ apply: true, limit: 1 });

    expect(report.scanned).toBe(1);
    expect(report.stalled.some((row) => row.transactionId === String(stalled._id))).toBe(true);
    expect(live._id).toBeTruthy();
  });
});

describe('R65.5 — auction hold retries follow the holds, not the newest auctions', () => {
  test('a stuck hold on an older auction is released', async () => {
    const seller = await makeUser('hold-seller');
    const bidder = await makeUser('hold-bidder');
    const winner = await makeUser('hold-winner');

    // A closed auction with no stuck holds fills the "newest auctions" window.
    const fillerListing = await makeListing(seller);
    await Auction.create({
      listing: fillerListing._id, seller: seller._id,
      startTime: new Date(Date.now() - 7200000), endTime: new Date(Date.now() - 3600000),
      status: 'closed',
    });

    const listing = await makeListing(seller);
    const auction = await Auction.create({
      listing: listing._id, seller: seller._id,
      startTime: new Date(Date.now() - 7200000), endTime: new Date(Date.now() - 3600000),
      status: 'closed', winner: winner._id,
    });
    const hold = await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: bidder._id,
      paymentIntentId: `pi_r65_hold_${RUN}`,
      bidAmount: 50,
      totalAmount: 58,
      currency: 'USD',
      status: 'authorized',
    });

    const released = await retryAuctionAuthorizationReleases(1);

    expect(released).toBe(1);
    const after = await AuctionBidAuthorization.findById(hold._id).lean();
    expect(after.status).toBe('released');
    expect(after.releasedAt).toBeTruthy();
  });
});

describe('R65.6 — one carrier failure cannot abort the label-refund batch', () => {
  test('a later label is still refunded after an earlier row throws', async () => {
    const seller = await makeUser('label-seller');
    const firstListing = await makeListing(seller);
    const secondListing = await makeListing(seller);
    const makePending = (listing) => Transaction.create({
      buyer: new mongoose.Types.ObjectId(),
      seller: seller._id,
      listing: listing._id,
      quantity: 1,
      itemPrice: 100,
      currency: 'USD',
      amount: 100,
      status: 'cancelled',
      paymentBreakdown: { subtotal: 100, shippingCost: 0, buyerProtectionFee: 0, tax: 0, totalPaid: 100, sellerEarnings: 92 },
      shipping: { labelRefundPending: true, shipmentId: `shp_r65_${RUN}_${Math.random().toString(36).slice(2, 7)}` },
    });
    await makePending(firstListing);
    const second = await makePending(secondListing);

    const { refundTransactionLabel } = require('../services/shippingPurchase');
    refundTransactionLabel.mockReset();
    refundTransactionLabel.mockImplementationOnce(async () => {
      throw new Error('carrier unavailable');
    });
    refundTransactionLabel.mockImplementation(async (txn) => {
      txn.shipping.labelRefundPending = false;
      txn.shipping.labelRefunded = true;
      return { requested: true, refunded: true };
    });

    const recovered = await retryPendingLabelRefunds(10);

    expect(recovered).toBeGreaterThanOrEqual(1);
    const after = await Transaction.findById(second._id).lean();
    expect(after.shipping.labelRefundPending).toBe(false);
  });
});

describe('R65.7 — reserve release cannot clobber a concurrent credit', () => {
  test('a credit that lands mid-run survives the release', async () => {
    const seller = await makeUser('reserve-seller', {
      available: 0,
      reserve: 10,
      reserveReleaseDate: [{
        amount: 10,
        releaseDate: new Date(Date.now() - 3600000),
        transactionId: new mongoose.Types.ObjectId(),
      }],
    });

    // A credit lands between the job's read and its write. The read-modify-save
    // implementation writes back the stale snapshot and loses it.
    const realFind = User.find.bind(User);
    const spy = jest.spyOn(User, 'find').mockImplementationOnce((...args) => {
      const query = realFind(...args);
      const originalThen = query.then.bind(query);
      query.then = (onFulfilled, onRejected) => originalThen(async (docs) => {
        await User.updateOne({ _id: seller._id }, { $inc: { 'balance.available': 7 } });
        return onFulfilled ? onFulfilled(docs) : docs;
      }, onRejected);
      return query;
    });

    try {
      await releaseReserves();
    } finally {
      spy.mockRestore();
    }

    const after = await User.findById(seller._id).lean();
    expect(after.balance.available).toBe(17);
    expect(after.balance.reserve).toBe(0);
    expect(after.balance.reserveReleaseDate.length).toBe(0);
  });
});

describe('R65.8 — a refunded payout records when it was refunded', () => {
  test('refundedAt survives the update instead of being stripped by the schema', async () => {
    const seller = await makeUser('payout-seller');
    const listing = await makeListing(seller);
    const txn = await Transaction.create({
      buyer: new mongoose.Types.ObjectId(),
      seller: seller._id,
      listing: listing._id,
      quantity: 1,
      itemPrice: 100,
      currency: 'USD',
      amount: 100,
      status: 'refunded',
      paymentBreakdown: { subtotal: 100, shippingCost: 0, buyerProtectionFee: 0, tax: 0, totalPaid: 100, sellerEarnings: 92 },
    });
    const payout = await Payout.create({
      seller: seller._id,
      transaction: txn._id,
      listing: listing._id,
      salePrice: 100,
      commissionAmount: 8,
      payoutAmount: 92,
      status: 'pending',
    });

    const refundedAt = new Date('2026-12-01T10:00:00.000Z');
    await Payout.updateMany(
      { transaction: txn._id, status: { $ne: 'refunded' } },
      { $set: { status: 'refunded', refundedAt } },
    );

    const after = await Payout.findById(payout._id).lean();
    expect(after.status).toBe('refunded');
    expect(after.refundedAt).toBeTruthy();
    expect(new Date(after.refundedAt).toISOString()).toBe(refundedAt.toISOString());
  });
});
