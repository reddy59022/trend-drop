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
const RETURN_SETTLEMENT_STEPS = [
  'inventoryRestoredAt',
  'boostReversedAt',
  'payoutRefundedAt',
  'sellerClawedBackAt',
  'postageChargedAt',
];

const stepPath = (step) => `returnSettlement.${step}`;

const returnStepDone = (txn, step) => Boolean(txn?.returnSettlement?.[step]);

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
    { $set: { [key]: new Date() } },
    { new: true, projection: { _id: 1 } },
  );
  return Boolean(claimed);
}

/**
 * Give a claim back after its action failed, so the retry performs the step.
 */
async function releaseReturnStep(txnId, step) {
  try {
    await Transaction.updateOne({ _id: txnId }, { $unset: { [stepPath(step)]: 1 } });
  } catch (error) {
    // Never mask the original failure: the claim left behind means "already
    // done", which the reconciler can verify against inventory/ledger state.
    console.error(`Failed to release return settlement step ${step}:`, error.message);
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
    return true;
  } catch (error) {
    await releaseReturnStep(txn._id, step);
    throw error;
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
  runReturnStep,
  markReturnSettlementComplete,
};
