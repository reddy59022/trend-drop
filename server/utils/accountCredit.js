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

/** Give back credit reserved by a checkout that never became an order.
 *  When a currency is supplied, the balance must be denominated in it: adding
 *  euros to a dollar balance silently changes the value of the money. Returns
 *  the amount actually credited (0 when the guard refuses).
 */
const restoreReservedCredit = async (userId, amount, currency) => {
  const value = normalizeCredit(amount);
  if (value <= 0) return 0;
  const filter = { _id: userId };
  if (currency) filter['balance.currency'] = String(currency).toUpperCase();
  const user = await User.findOneAndUpdate(
    filter,
    { $inc: { 'balance.available': value } },
    { new: true },
  );
  return user ? value : 0;
};

/**
 * Restore the credit spent on a committed transaction exactly once. The
 * transaction row is the idempotency marker shared by cancellation, returns
 * and provider-refund webhooks.
 */
const restoreTransactionCredit = async (transaction, { reason = 'refund', amount } = {}) => {
  const fullCredit = normalizeCredit(transaction?.paymentBreakdown?.accountCredit);
  if (fullCredit <= 0) return 0;
  // A partial refund returns only its own share of the credit. Restoring the
  // whole amount over-credited the buyer: the un-refunded credit was still on
  // their balance and had never been returned to cash.
  const credit = amount === undefined
    ? fullCredit
    : Math.min(fullCredit, normalizeCredit(amount));
  if (credit <= 0) return 0;
  const currency = String(transaction?.currency || 'USD').toUpperCase();
  const buyer = await User.findById(transaction.buyer).select('balance.currency');
  if (!buyer) return 0;
  // Never turn €40 into $40. The marker is deliberately left unset: once the
  // balance currency is corrected, a retry can still make the buyer whole.
  if (String(buyer.balance?.currency || 'USD').toUpperCase() !== currency) {
    console.error(
      `Credit restore skipped: transaction currency ${currency} but buyer ${transaction.buyer} balance is ${buyer.balance?.currency || 'USD'}`,
    );
    return 0;
  }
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
        'paymentBreakdown.accountCreditRestoredAmount': credit,
      },
    },
    { new: true },
  );
  if (!claimed) return 0;
  const restored = await restoreReservedCredit(claimed.buyer, credit, currency);
  if (restored === 0) {
    // The balance moved to another currency between the check and the write.
    // Roll the marker back so the restore stays retryable.
    await Transaction.updateOne(
      { _id: claimed._id },
      { $unset: { 'paymentBreakdown.accountCreditRestoredAt': 1 } },
    );
    return 0;
  }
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