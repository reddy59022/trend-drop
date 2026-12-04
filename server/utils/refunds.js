const Transaction = require('../models/Transaction');

const round2 = (value) => Math.round(((Number(value) || 0) + Number.EPSILON) * 100) / 100;

/**
 * Record the cash actually sent back to the buyer's card for one transaction.
 *
 * Refund sites run provider-first: the money moves, then the local ledger is
 * unwound. If a later step fails, the retry cannot tell "nothing happened" from
 * "the card was already refunded" from the transaction status alone, so it
 * issued a second refund. This marker is written immediately after the provider
 * accepts, and the retry reads it to finish only the local settlement.
 */
const markCashRefundIssued = async (transactionId, { amount, currency = 'USD' } = {}) => {
  const cash = round2(amount);
  if (!transactionId || cash <= 0) return 0;
  await Transaction.updateOne(
    { _id: transactionId },
    {
      $inc: { 'paymentBreakdown.refundedCash': cash },
      $set: {
        'paymentBreakdown.refundedAt': new Date(),
        'paymentBreakdown.refundedCurrency': String(currency || 'USD').toUpperCase(),
      },
    },
  );
  return cash;
};

/**
 * True when this transaction's card refund for `amount` has already been
 * issued in the stored cash currency. A different currency cannot match (a
 * euro refund is not a dollar refund).
 */
const cashRefundAlreadyIssued = (transaction, amount, currency) => {
  const want = round2(amount);
  if (!(want > 0)) return false;
  const stored = round2(transaction?.paymentBreakdown?.refundedCash);
  if (stored + 1e-9 < want) return false;
  const storedCurrency = String(transaction?.paymentBreakdown?.refundedCurrency || '').toUpperCase();
  if (currency && storedCurrency && storedCurrency !== String(currency).toUpperCase()) return false;
  return true;
};

/**
 * Total money already returned for this transaction: cash sent to the card plus
 * account credit put back on the buyer's balance. Used by idempotent
 * acknowledgements so a retried cancel/return reports the real amount instead
 * of 0 after a half-applied settlement.
 */
const refundedTotal = (transaction) => round2(
  round2(transaction?.paymentBreakdown?.refundedCash)
  + round2(transaction?.paymentBreakdown?.accountCreditRestoredAmount),
);

module.exports = {
  round2,
  markCashRefundIssued,
  cashRefundAlreadyIssued,
  refundedTotal,
};
