const LoyaltyProgram = require('../models/LoyaltyProgram');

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

  const subtotal = Number(transaction.paymentBreakdown?.subtotal ?? transaction.itemPrice);
  if (!Number.isFinite(subtotal) || subtotal <= 0) {
    return { awarded: false, reason: 'nothing_to_award' };
  }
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
    loyalty.tier = tier;
    await loyalty.save();
  }

  return { awarded: true, points, tier, totalPoints: loyalty.points };
}

module.exports = { awardPurchasePoints, tierForPoints };
