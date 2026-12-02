const LoyaltyProgram = require('../models/LoyaltyProgram');
const { toUsdAmount } = require('../config/currencies');

const tierForPoints = (points) => {
  if (points >= 10000) return 'Platinum';
  if (points >= 5000) return 'Gold';
  return 'Silver';
};

/**
 * Award buyer points for a completed sale.
 *
 * Only the server calls this, from order settlement. Points are one per dollar
 * of the item subtotal (shipping, buyer protection and taxes never earn), and
 * the transaction id in the ledger makes retries idempotent.
 */
async function awardPurchasePoints(transaction) {
  const buyerId = transaction?.buyer;
  if (!buyerId) return { awarded: false, reason: 'no_buyer' };

  // Points are one per DOLLAR: the subtotal is stored in the sale's currency,
  // so a ¥60000 (~$401) purchase must earn 401 points, not 60000.
  const rawSubtotal = Number(transaction.paymentBreakdown?.subtotal ?? transaction.itemPrice);
  if (!Number.isFinite(rawSubtotal) || rawSubtotal <= 0) {
    return { awarded: false, reason: 'nothing_to_award' };
  }
  const subtotal = toUsdAmount(rawSubtotal, transaction.currency || 'USD');
  const points = Math.floor(subtotal);
  if (points <= 0) return { awarded: false, reason: 'nothing_to_award' };

  let loyalty;
  try {
    loyalty = await LoyaltyProgram.findOneAndUpdate(
      // The transaction predicate makes the award atomic: a retry (or a
      // concurrent settlement) cannot push a second ledger entry for the same
      // sale. The unique user index turns a first-award race into E11000.
      { user: buyerId, 'pointsHistory.transaction': { $ne: transaction._id } },
      {
        $inc: { points },
        $push: {
          pointsHistory: {
            amount: points,
            reason: 'purchase',
            listing: transaction.listing,
            transaction: transaction._id,
          },
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    // Unique-user race on first award: the other writer created the ledger and
    // applied the same transaction id. Treat it as already awarded.
    if (error?.code === 11000) return { awarded: false, reason: 'already_awarded' };
    throw error;
  }

  const tier = tierForPoints(loyalty.points);
  if (loyalty.tier !== tier) {
    // A tier label is bookkeeping; a failed write must not make the settlement
    // look like the award failed after the points were already granted.
    await LoyaltyProgram.updateOne(
      { _id: loyalty._id },
      { $set: { tier } },
    ).catch((error) => console.error('Loyalty tier update failed:', error.message));
  }

  return { awarded: true, points, tier, totalPoints: loyalty.points };
}

/**
 * Reverse the points a refunded purchase granted.
 *
 * Settlement awards points when an order completes, but a return can still
 * refund it. Without this reversal a buyer could keep the cashback after the
 * money came back, or redeem it and then refund. Points may go negative when a
 * member already spent them, which is the debt that keeps them from redeeming
 * again until they earn it back. The refund ledger entry makes retries safe.
 *
 * A partial refund reverses only its share of the award, measured in the sale's
 * own currency so the same rule holds for every market: a 40% refund gives back
 * 40% of the points, and a later full refund tops the reversal up to the whole
 * award. `refundAmount` is in the transaction's currency.
 */
async function reversePurchasePoints(transaction, { refundAmount = null } = {}) {
  const transactionId = transaction?._id || transaction?.id;
  const buyerId = transaction?.buyer;
  if (!transactionId || !buyerId) return { reversed: false, reason: 'no_buyer' };

  const loyalty = await LoyaltyProgram.findOne({
    user: buyerId,
    pointsHistory: { $elemMatch: { transaction: transactionId, reason: 'purchase' } },
  });
  if (!loyalty) return { reversed: false, reason: 'no_award' };

  const award = loyalty.pointsHistory.find(
    (entry) => String(entry.transaction) === String(transactionId) && entry.reason === 'purchase',
  );
  if (!award || award.amount <= 0) return { reversed: false, reason: 'no_award' };

  // How much of the sale came back: everything unless the caller reports a
  // partial refund (capped at the paid subtotal so a malformed amount can
  // never reverse more than the purchase earned).
  const paid = Number(transaction.paymentBreakdown?.subtotal ?? transaction.itemPrice);
  const refunded = Number(refundAmount);
  const partial = refundAmount != null && Number.isFinite(refunded) && paid > 0;
  const fraction = partial ? Math.min(1, Math.max(0, refunded / paid)) : 1;
  const target = Math.min(award.amount, Math.ceil(award.amount * fraction));

  const alreadyReversed = loyalty.pointsHistory
    .filter((entry) => String(entry.transaction) === String(transactionId) && entry.reason === 'refund')
    .reduce((sum, entry) => sum + Math.abs(entry.amount), 0);
  const delta = target - alreadyReversed;
  if (delta <= 0) return { reversed: false, reason: 'already_reversed' };

  const updated = await LoyaltyProgram.findOneAndUpdate(
    {
      _id: loyalty._id,
      $and: [
        { pointsHistory: { $elemMatch: { transaction: transactionId, reason: 'purchase' } } },
        // Exactly-once per reversal step: an entry that already reached this
        // cumulative total blocks a duplicate (or concurrent) webhook, while a
        // bigger refund still has a larger target to push.
        {
          pointsHistory: {
            $not: { $elemMatch: { transaction: transactionId, reason: 'refund', reversedTotal: { $gte: target } } },
          },
        },
      ],
    },
    {
      $inc: { points: -delta },
      $push: {
        pointsHistory: {
          amount: -delta,
          reason: 'refund',
          listing: transaction?.listing || award.listing,
          transaction: transactionId,
          reversedTotal: target,
        },
      },
    },
    { new: true },
  );
  if (!updated) return { reversed: false, reason: 'already_reversed' };

  const tier = tierForPoints(updated.points);
  if (updated.tier !== tier) {
    await LoyaltyProgram.updateOne(
      { _id: updated._id },
      { $set: { tier } },
    ).catch((error) => console.error('Loyalty tier update failed:', error.message));
  }

  return { reversed: true, points: updated.points, amount: delta, award: award.amount, tier };
}

module.exports = { awardPurchasePoints, reversePurchasePoints, tierForPoints };
