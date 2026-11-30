/**
 * Paying a completed order's escrowed earnings to its sellers.
 *
 * Several code paths reach this state — completion, a return that the buyer
 * never shipped, and a new-seller hold that has matured — and each of them used
 * to carry its own copy of the release math, the seller notification, and the
 * payout ledger row. Copies drift: a path that forgets the release strands the
 * seller's money in `balance.pending` forever, and a path that forgets the
 * exactly-once key pays the same sale twice.
 *
 * The release itself is idempotent (`releaseSellerEarnings`' `settlementKey`
 * records the transaction on the seller's balance in the SAME atomic update as
 * the balance change), so this helper is safe to call on a retry, on an
 * overlapping cron run, or from a path that cannot tell whether an earlier
 * attempt already paid.
 *
 * Vendor sales release each member's recorded share. The primary seller's
 * settlement key stays the transaction id for backward compatibility; a
 * co-vendor gets `<transaction>:<seller>` so one member cannot block another.
 */
const User = require('../models/User');
const Payout = require('../models/Payout');
const { releaseSellerEarnings, settlementAlreadyApplied, round2, sellerSaleTotal } = require('./balances');
const { timeWindows } = require('../config/orderLifecycle');
const { awardPurchasePoints } = require('../services/loyaltyAwards');
const { vendorSplitForTransaction } = require('../services/vendorPayouts');

/**
 * Credit a transaction's seller earnings (minus the rolling reserve) to their
 * available balance and make sure the payout ledger reflects it.
 *
 * @param {object} txn                   the transaction being settled
 * @param {object} [options]
 * @param {number} [options.now]         injectable clock (tests)
 * @param {string} [options.message]     seller notification text; defaults to
 *                                       the standard "payment released" notice
 * @returns {Promise<{paid: boolean, reason: string}>}
 *   `paid` is true only when THIS call moved the primary seller's money.
 */
const releaseSellerSettlement = async (txn, { now = Date.now(), message = null } = {}) => {
  const primarySeller = await User.findById(txn.seller);
  if (!primarySeller) {
    // Never finalize a paid sale without a seller ledger to credit: leave the
    // caller's state untouched so finance can repair the account and retry.
    return { paid: false, reason: 'seller_missing' };
  }

  // Buyer loyalty is earned by the completed purchase, never by a client
  // request. The transaction id makes this safe on settlement retries.
  try {
    await awardPurchasePoints(txn);
  } catch (error) {
    // Loyalty must never block a seller's settlement; the next retry can still
    // award because the ledger entry is idempotent.
    console.error('Loyalty award error:', error.message);
  }

  const sellerEarnings = round2(txn.paymentBreakdown?.sellerEarnings || 0);
  // Money owed to the seller = earnings + the shipping label reimbursement
  // the buyer paid (round-4 pass-through). The Payout row below stays on the
  // raw earnings leg (its parity contract: salePrice ≡ commission + payout).
  const sellerTake = sellerSaleTotal(txn.paymentBreakdown);
  if (sellerTake <= 0) {
    return { paid: false, reason: 'nothing_to_pay' };
  }

  const split = vendorSplitForTransaction(txn, sellerTake);
  let primaryPaid = false;
  const completedVendorSplits = [];

  for (const share of split.splits) {
    if (!share.seller || share.amount <= 0) continue;
    const isPrimary = share.seller === String(txn.seller);
    const seller = isPrimary ? primarySeller : await User.findById(share.seller);
    if (!seller) continue;

    const reserveAmount = round2(share.amount * timeWindows.SELLER_RESERVE_PERCENT);
    const availableAmount = round2(share.amount - reserveAmount);
    const settlementKey = isPrimary ? String(txn._id) : `${txn._id}:${share.seller}`;

    const release = await releaseSellerEarnings(seller._id, {
      earnings: share.amount,
      availableAmount,
      reserveAmount,
      settlementKey,
      reserveRelease: {
        amount: reserveAmount,
        releaseDate: new Date(now + timeWindows.SELLER_RESERVE_HOLD_DAYS),
        transactionId: txn._id,
      },
    });
    const paid = !settlementAlreadyApplied(release);
    if (isPrimary) primaryPaid = paid;

    if (paid) {
      const note = message || `Payment of ${availableAmount} ${txn.currency} released; ${reserveAmount} ${txn.currency} held in reserve.`;
      await User.updateOne(
        { _id: seller._id },
        {
          $push: {
            notifications: {
              $each: [{
                type: 'sale',
                listing: txn.listing,
                transaction: txn._id,
                message: note,
              }],
              $position: 0,
            },
          },
        },
      );
    }

    if (!isPrimary) {
      completedVendorSplits.push({
        seller: share.seller,
        amount: share.amount,
        commissionPercent: share.commissionPercent,
        status: 'completed',
        paidAt: new Date(now),
      });
    }
  }

  const primaryShare = split.primary?.amount ?? sellerEarnings;
  const vendorShareAmount = round2(completedVendorSplits.reduce((sum, share) => sum + share.amount, 0));

  // The ledger row is normally written when the order completed; upsert so a
  // transaction that lost it still ends up accounted for, and so a row that was
  // left `pending` (funds were held at completion time) becomes `completed` now
  // that the money really is with the seller.
  await Payout.findOneAndUpdate(
    { transaction: txn._id },
    {
      $set: {
        status: 'completed',
        paidAt: new Date(now),
        payoutAmount: primaryShare,
        vendorShareAmount,
        vendorSplits: completedVendorSplits,
      },
      $setOnInsert: {
        seller: txn.seller,
        listing: txn.listing,
        salePrice: txn.paymentBreakdown?.subtotal || txn.itemPrice || 0,
        commissionRate: (txn.paymentBreakdown?.platformFeePercent ?? 8) / 100,
        commissionAmount: txn.paymentBreakdown?.platformFee || 0,
      },
    },
    { upsert: true },
  );

  return { paid: primaryPaid, reason: primaryPaid ? 'released' : 'already_released' };
};

module.exports = { releaseSellerSettlement };
