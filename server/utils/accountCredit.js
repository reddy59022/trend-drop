const Transaction = require('../models/Transaction');
const User = require('../models/User');

const round2 = (value) => Math.round(((Number(value) || 0) + Number.EPSILON) * 100) / 100;

const normalizeCredit = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? round2(amount) : 0;
};

/**
 * Reserve account credit for a checkout. The guarded update is the authority:
 * two concurrent checkouts can never spend the same available balance.
 */
const debitAccountCredit = async (userId, amount, currency) => {
  const value = normalizeCredit(amount);
  if (value <= 0) return 0;
  const user = await User.findOneAndUpdate(
    {
      _id: userId,
      'balance.available': { $gte: value },
      'balance.currency': currency,
    },
    { $inc: { 'balance.available': -value } },
    { new: true },
  );
  return user ? value : 0;
};

/** Give back credit reserved by a checkout that never became an order. */
const restoreReservedCredit = async (userId, amount) => {
  const value = normalizeCredit(amount);
  if (value <= 0) return 0;
  await User.updateOne({ _id: userId }, { $inc: { 'balance.available': value } });
  return value;
};

/**
 * Restore the credit spent on a committed transaction exactly once. The
 * transaction row is the idempotency marker shared by cancellation, returns
 * and provider-refund webhooks.
 */
const restoreTransactionCredit = async (transaction, { reason = 'refund' } = {}) => {
  const credit = normalizeCredit(transaction?.paymentBreakdown?.accountCredit);
  if (credit <= 0) return 0;
  const claimed = await Transaction.findOneAndUpdate(
    {
      _id: transaction._id,
      'paymentBreakdown.accountCredit': { $gt: 0 },
      $or: [
        { 'paymentBreakdown.accountCreditRestoredAt': { $exists: false } },
        { 'paymentBreakdown.accountCreditRestoredAt': null },
      ],
    },
    {
      $set: {
        'paymentBreakdown.accountCreditRestoredAt': new Date(),
        'paymentBreakdown.accountCreditRestoredReason': reason,
      },
    },
    { new: true },
  );
  if (!claimed) return 0;
  await restoreReservedCredit(claimed.buyer, credit);
  return credit;
};

/**
 * Split a requested refund into the part returned as account credit and the
 * part sent back to the card. Credit is restored first, so a partial refund
 * never sends more cash than the buyer actually paid.
 */
const splitCreditRefund = (transaction, requestedAmount) => {
  const requested = round2(requestedAmount);
  const credit = Math.min(normalizeCredit(transaction?.paymentBreakdown?.accountCredit), requested);
  return {
    credit: round2(credit),
    cash: round2(Math.max(0, requested - credit)),
  };
};

module.exports = {
  round2,
  normalizeCredit,
  debitAccountCredit,
  restoreReservedCredit,
  restoreTransactionCredit,
  splitCreditRefund,
};