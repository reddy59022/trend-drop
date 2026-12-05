/**
 * R60 — claimed but never applied: the settlement ledger can say it.
 *
 * The ledger claims a step before running it, so a crash between the claim and
 * the action leaves a marker every retry honours: stock never restored, seller
 * never clawed back, order refunded. Re-running the step is not an option (that
 * is what double-applied it before), so the gap has to be *detected* and handed
 * to a human.
 *
 * These tests prove the confirmation stamps exist, that a claim without one is
 * reported as stalled, that the audit moves no money, and that a missing stamp
 * is only backfilled when a durable record proves the effect happened.
 */
const mongoose = require('mongoose');

const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');

const {
  claimReturnStep,
  returnStepApplied,
  runReturnStep,
} = require('../utils/returnSettlement');
const {
  auditReturnSettlement,
  reconcileReturnSettlements,
  verdicts,
} = require('../utils/returnSettlementAudit');

const STALE_MS = 15 * 60 * 1000;
const tag = () => `${Date.now()}${Math.floor(Math.random() * 100000)}`;
const mkEmail = (name) => `${name}_${tag()}@test.com`;

const mkUser = (name) => User.create({
  name, email: mkEmail(name.replace(/\s/g, '')), password: 'password123',
  emailVerified: true, country: 'US', currency: 'USD', authProvider: 'email',
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

let buyer;
let seller;

const mkListing = () => Listing.create({
  seller: seller._id, title: `R60 listing ${tag()}`, description: 'r60',
  price: 100, currency: 'USD', category: 'Men', condition: 'Good',
  quantity: 1, quantitySold: 1, available: false, sold: true,
  shipsFrom: 'US', status: 'sold',
});

const mkTxn = async ({ status = 'return_delivered' } = {}) => {
  const listing = await mkListing();
  return Transaction.create({
    buyer: buyer._id, seller: seller._id, listing: listing._id,
    itemPrice: 100, currency: 'USD', status, quantity: 1,
    paymentBreakdown: {
      subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
      totalPaid: 105, platformFee: 8, sellerEarnings: 92,
    },
    payout: { status: 'pending' },
  });
};

const findAll = (id) => Transaction.findById(id).lean();

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  buyer = await mkUser('R60 Buyer');
  seller = await mkUser('R60 Seller');
});

afterAll(async () => {
  const ids = [buyer?._id, seller?._id].filter(Boolean);
  const txns = await Transaction.find({ seller: { $in: ids } }, '_id').lean();
  await Payout.deleteMany({ transaction: { $in: txns.map((txn) => txn._id) } });
  await Transaction.deleteMany({ seller: { $in: ids } });
  await Listing.deleteMany({ seller: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
});

describe('R60 — the ledger records that a step was applied', () => {
  test('R60.1 a completed step is both claimed and confirmed, and never runs twice', async () => {
    const txn = await mkTxn();
    let runs = 0;
    const action = async () => { runs += 1; };

    expect(await runReturnStep(txn, 'inventoryRestoredAt', action)).toBe(true);
    expect(runs).toBe(1);

    const stored = await findAll(txn._id);
    expect(stored.returnSettlement.inventoryRestoredAt).toBeTruthy();
    expect(stored.returnSettlement.applied.inventoryRestoredAt).toBeTruthy();
    expect(stored.returnSettlement.confirmed).toContain('inventoryRestoredAt');

    // A retry (or a concurrent path) sees the claim and skips the action.
    expect(await runReturnStep(stored, 'inventoryRestoredAt', action)).toBe(false);
    expect(runs).toBe(1);
    expect(returnStepApplied(stored, 'inventoryRestoredAt')).toBe(true);
  });

  test('R60.2 a failing action releases its claim and leaves no confirmation', async () => {
    const txn = await mkTxn();
    let runs = 0;
    const failing = async () => { runs += 1; throw new Error('ledger write failed'); };

    await expect(runReturnStep(txn, 'sellerClawedBackAt', failing)).rejects.toThrow('ledger write failed');
    const stored = await findAll(txn._id);
    // Releasing a claim unsets it, so the next attempt owns the step again.
    expect(stored.returnSettlement.sellerClawedBackAt).toBeFalsy();
    expect(stored.returnSettlement.applied.sellerClawedBackAt).toBeFalsy();

    // Releasing the claim is what keeps the step retryable.
    const retry = async () => { runs += 1; };
    expect(await runReturnStep(stored, 'sellerClawedBackAt', retry)).toBe(true);
    expect(runs).toBe(2);
  });
});

describe('R60 — a claim without an application is detected', () => {
  test('R60.3 a stale claim is stalled, a fresh one is still in progress', async () => {
    const stale = await mkTxn();
    await claimReturnStep(stale._id, 'inventoryRestoredAt'); // crash before the action

    const fresh = await mkTxn();
    await claimReturnStep(fresh._id, 'inventoryRestoredAt');

    const staleStored = await findAll(stale._id);
    const freshStored = await findAll(fresh._id);

    const staleAudit = auditReturnSettlement({ txn: staleStored, now: Date.now() + STALE_MS + 1000 });
    expect(staleAudit.verdict).toBe(verdicts.STALLED);
    expect(staleAudit.unapplied.map((entry) => entry.step)).toEqual(['inventoryRestoredAt']);
    expect(staleAudit.blockers.join(',')).toMatch(/claimed_not_applied:inventoryRestoredAt/);

    const freshAudit = auditReturnSettlement({ txn: freshStored, now: Date.now() });
    expect(freshAudit.verdict).toBe(verdicts.IN_PROGRESS);
  });

  test('R60.4 the audit reports and stamps, but never moves money', async () => {
    const txn = await mkTxn();
    const before = await findAll(txn._id);
    await claimReturnStep(txn._id, 'inventoryRestoredAt');
    const afterClaim = await findAll(txn._id);

    const dry = await reconcileReturnSettlements({ apply: false, now: Date.now() + STALE_MS + 1000 });
    const dryFinding = dry.findings.find((row) => row.transactionId === String(txn._id));
    expect(dryFinding.verdict).toBe(verdicts.STALLED);
    expect(dryFindingsExpectNoWrite(await findAll(txn._id))).toBe(true);

    const applied = await reconcileReturnSettlements({ apply: true, now: Date.now() + STALE_MS + 1000 });
    expect(applied.counts.stalled).toBeGreaterThanOrEqual(1);
    expect(applied.stalled.some((row) => row.transactionId === String(txn._id))).toBe(true);

    const stored = await findAll(txn._id);
    expect(stored.returnSettlement.audit.verdict).toBe(verdicts.STALLED);
    expect(stored.returnSettlement.audit.unapplied).toEqual(['inventoryRestoredAt']);
    expect(stored.returnSettlement.audit.checkedAt).toBeTruthy();
    // No confirmation was invented, no stock was restored, no balance moved.
    expect(stored.returnSettlement.applied.inventoryRestoredAt).toBeNull();
    expect(stored.status).toBe(before.status);
    const listing = await Listing.findById(stored.listing).lean();
    expect(listing.quantity).toBe(1);
    expect(listing.sold).toBe(true);
    expect(afterClaim.returnSettlement.applied.inventoryRestoredAt).toBeNull();
  });

  test('R60.5 a claimed step with durable proof is backfilled, never re-run', async () => {
    const txn = await mkTxn();
    await claimReturnStep(txn._id, 'payoutRefundedAt'); // crashed after the payout write
    const payout = await Payout.create({
      seller: seller._id, transaction: txn._id, listing: txn.listing,
      salePrice: 100, commissionAmount: 8, payoutAmount: 92, amount: 92,
      currency: 'USD', status: 'refunded', refundedAt: new Date(),
    });

    const audit = auditReturnSettlement({
      txn: await findAll(txn._id),
      payoutRefunded: true,
      now: Date.now() + STALE_MS + 1000,
    });
    expect(audit.verdict).toBe(verdicts.APPLIED_UNSTAMPED);
    expect(audit.unapplied[0].proved).toBe(true);

    await reconcileReturnSettlements({ apply: true, now: Date.now() + STALE_MS + 1000 });
    const stored = await findAll(txn._id);
    expect(stored.returnSettlement.applied.payoutRefundedAt).toBeTruthy();
    expect(stored.returnSettlement.audit.verdict).toBe(verdicts.APPLIED_UNSTAMPED);
    const payouts = await Payout.find({ transaction: txn._id }).lean();
    expect(payouts).toHaveLength(1);
    expect(String(payouts[0]._id)).toBe(String(payout._id));
    expect(payouts[0].status).toBe('refunded');
  });

  test('R60.6 claims from before confirmation stamps are not reported as gaps', async () => {
    const txn = await mkTxn();
    // What an older deploy wrote: the claim date without any confirmation trail.
    await Transaction.updateOne(
      { _id: txn._id },
      { $set: { 'returnSettlement.inventoryRestoredAt': new Date(Date.now() - STALE_MS * 4) } },
    );
    const stored = await findAll(txn._id);
    expect(stored.returnSettlement.confirmed || []).toHaveLength(0);

    const audit = auditReturnSettlement({ txn: stored, now: Date.now() + STALE_MS * 10 });
    expect(audit.verdict).toBe(verdicts.LEGACY_UNVERIFIED);
    expect(audit.legacy).toEqual(['inventoryRestoredAt']);

    const report = await reconcileReturnSettlements({ apply: true, now: Date.now() + STALE_MS * 10 });
    expect(report.findings.some((row) => row.transactionId === String(txn._id))).toBe(false);
    expect((await findAll(txn._id)).returnSettlement.audit.checkedAt).toBeNull();
  });

  test('R60.7 a fully confirmed settlement is complete', async () => {
    const txn = await mkTxn();
    await runReturnStep(txn, 'inventoryRestoredAt', async () => {});
    await runReturnStep(txn, 'sellerClawedBackAt', async () => {});
    const stored = await findAll(txn._id);
    const audit = auditReturnSettlement({ txn: stored, now: Date.now() + STALE_MS * 4 });
    expect(audit.verdict).toBe(verdicts.COMPLETE);
    expect(audit.unapplied).toHaveLength(0);
  });
});

// Small helper so the dry-run assertion reads as one statement.
function dryFindingsExpectNoWrite(afterDryRun) {
  return afterDryRun.returnSettlement.audit.checkedAt == null
    && afterDryRun.returnSettlement.audit.verdict === '';
}
