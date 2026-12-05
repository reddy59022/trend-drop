const Transaction = require('../models/Transaction');

// Per-step return settlement ledger.
//
// A return settlement unwinds several independent things: the card refund, the
// restored listing stock, the reversed boost fee, the refunded payout row, the
// seller's ledger clawback, the seller-fault postage and the restored account
// credit. The provider refund already has its own marker, but a retry after a
// later write failed used to re-run every local step: stock came back twice and
// the seller was clawed back twice.
//
// Each local step is claimed atomically on the transaction BEFORE it runs, so
// the first writer owns it and a retry (or a concurrent webhook) sees the
// marker and skips it. If the action throws, the claim is released so the step
// is retried instead of being silently lost. That makes the settlement
// resumable at the exact step that failed.
//
// A claim alone cannot say whether the action ran: a crash between the claim and
// the action leaves a claim that every retry honours, so the step is skipped
// forever (stock never restored, seller never clawed back) and the platform
// silently keeps the loss. `applied.<step>` is therefore stamped AFTER the
// action returns, and `confirmed` records which claims were taken by this
// confirmation-aware code, so utils/returnSettlementAudit.js can tell "done" from
// "claimed but never applied" without ever re-running a claimed step.
const RETURN_SETTLEMENT_STEPS = [
  'inventoryRestoredAt',
  'boostReversedAt',
  'payoutRefundedAt',
  'sellerClawedBackAt',
  'postageChargedAt',
];

const stepPath = (step) => `returnSettlement.${step}`;
const appliedPath = (step) => `returnSettlement.applied.${step}`;

const returnStepDone = (txn, step) => Boolean(txn?.returnSettlement?.[step]);
const returnStepApplied = (txn, step) => Boolean(txn?.returnSettlement?.applied?.[step]);

/**
 * Claim one settlement step. True only for the caller that now owns it.
 */
async function claimReturnStep(txnId, step) {
  if (!txnId || !RETURN_SETTLEMENT_STEPS.includes(step)) {
    throw new Error(`Unknown return settlement step: ${step}`);
  }
  const key = stepPath(step);
  const claimed = await Transaction.findOneAndUpdate(
    { _id: txnId, $or: [{ [key]: { $exists: false } }, { [key]: null }] },
    {
      $set: { [key]: new Date() },
      // Marks this claim as confirmation-backed, i.e. it will get an `applied`
      // stamp if the action returns. Claims from before that existed cannot be
      // audited and are deliberately not treated as stalled.
      $addToSet: { 'returnSettlement.confirmed': step },
    },
    { new: true, projection: { _id: 1 } },
  );
  return Boolean(claimed);
}

/**
 * Give a claim back after its action failed, so the retry performs the step.
 */
async function releaseReturnStep(txnId, step) {
  try {
    await Transaction.updateOne({ _id: txnId }, { $unset: { [stepPath(step)]: 1, [appliedPath(step)]: 1 } });
  } catch (error) {
    // Never mask the original failure: the claim left behind means "already
    // done", which the reconciler can verify against inventory/ledger state.
    console.error(`Failed to release return settlement step ${step}:`, error.message);
  }
}

/**
 * Record that a step's effect really happened.
 *
 * Never throws: a failed stamp is an audit gap the reconciler reports, whereas
 * a thrown error here would release the claim and re-run an action that already
 * moved money.
 */
async function markReturnStepApplied(txnId, step) {
  try {
    await Transaction.updateOne({ _id: txnId }, { $set: { [appliedPath(step)]: new Date() } });
  } catch (error) {
    console.error(`Failed to confirm return settlement step ${step}:`, error.message);
  }
}

/**
 * Run one settlement step at most once per transaction.
 * Returns true when this call performed it, false when it was already done.
 */
async function runReturnStep(txn, step, action) {
  if (returnStepDone(txn, step)) return false;
  if (!(await claimReturnStep(txn._id, step))) return false;
  try {
    await action();
    await markReturnStepApplied(txn._id, step);
    return true;
  } catch (error) {
    await releaseReturnStep(txn._id, step);
    throw error;
  }
}

/**
 * Claim one vendor's share of a multi-vendor clawback.
 *
 * A sale can be split across partner accounts, so the clawback fans out over
 * several balance writes. Without a per-vendor marker, a failure on the second
 * partner made the retry claw the first one back again — the seller lost money
 * the platform was never owed.
 */
async function claimVendorClawback(txnId, sellerId, amount = 0) {
  const claimed = await Transaction.findOneAndUpdate(
    { _id: txnId, 'returnSettlement.clawedBackVendors.seller': { $ne: sellerId } },
    {
      $push: {
        'returnSettlement.clawedBackVendors': { seller: sellerId, amount, at: new Date() },
      },
    },
    { new: true, projection: { _id: 1 } },
  );
  return Boolean(claimed);
}

async function releaseVendorClawback(txnId, sellerId) {
  try {
    await Transaction.updateOne(
      { _id: txnId },
      { $pull: { 'returnSettlement.clawedBackVendors': { seller: sellerId } } },
    );
  } catch (error) {
    console.error(`Failed to release vendor clawback claim ${sellerId}:`, error.message);
  }
}

/**
 * Claw one vendor's share back exactly once. Returns true when this call did it.
 */
async function runVendorClawbackStep(txnId, sellerId, amount, action) {
  if (!txnId || !sellerId) return false;
  if (!(await claimVendorClawback(txnId, sellerId, amount))) return false;
  try {
    await action();
    return true;
  } catch (error) {
    await releaseVendorClawback(txnId, sellerId);
    throw error;
  }
}

/**
 * Claw a transaction's seller proceeds back from every vendor share exactly
 * once, resuming after the partner that failed last time.
 *
 * @param {object} params
 * @param {objectId} params.txnId
 * @param {Array<{seller: string, amount: number}>} params.shares
 * @param {(sellerId: string, amount: number) => Promise<any>} params.claw
 */
async function clawbackVendorShares({ txnId, shares, claw }) {
  for (const share of shares || []) {
    if (!share || !(Number(share.amount) > 0)) continue;
    await runVendorClawbackStep(txnId, share.seller, Number(share.amount), () => claw(share.seller, Number(share.amount)));
  }
}

/**
 * Stamp the settlement as fully applied. Audit-only: every individual step is
 * already guarded, so this can never be what allows (or blocks) a retry.
 */
async function markReturnSettlementComplete(txnId) {
  await Transaction.updateOne(
    { _id: txnId },
    { $set: { 'returnSettlement.completedAt': new Date() } },
  ).catch((error) => console.error('Failed to stamp return settlement:', error.message));
}

module.exports = {
  RETURN_SETTLEMENT_STEPS,
  claimReturnStep,
  releaseReturnStep,
  returnStepDone,
  returnStepApplied,
  markReturnStepApplied,
  runReturnStep,
  clawbackVendorShares,
  runVendorClawbackStep,
  markReturnSettlementComplete,
};
