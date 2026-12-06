/**
 * TrendDrop Cron Jobs
 * 
 * Handles automated tasks:
 * 1. Auto-expire listings (expiresAt past)
 * 2. Auto-complete orders (3 days after buyer confirmation)
 * 3. Auto-confirm delivery (3 days after delivery without buyer action)
 * 4. Release rolling reserve amounts (60 days)
 * 5. Clean up expired verification tokens
 */

const cron = require('node-cron');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const Payout = require('../models/Payout');
const PendingUser = require('../models/PendingUser');
const Auction = require('../models/Auction');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const Return = require('../models/Return');
const Offer = require('../models/Offer');

const { orderStates, timeWindows, payoutHoldFor } = require('./orderLifecycle');
const { releaseSellerEarnings, settlementAlreadyApplied, clawbackSellerEarnings, chargeSellerPostage, sellerSaleTotal } = require('../utils/balances');
const { allocateAcrossVendors } = require('../services/vendorPayouts');
const { claimTransaction } = require('../utils/claims');
const { releaseSellerSettlement } = require('../utils/settlement');
const { retrievePaymentIntent, findPaymentIntent, issueRefund, releaseAuthorization } = require('./payments');
const { trackingStatuses, simulateTrackingUpdate } = require('./shipping');
const { getTracker, mapTrackerStatus, isMockMode } = require('../services/easypostService');
const { refundTransactionLabel } = require('../services/shippingPurchase');
const { syncOutboundTracking } = require('../services/outboundTrackingSync');
const { retryQueuedLabelRefunds } = require('../services/labelRefunds');
const { finalizeAuction } = require('../services/auctionSettlement');
const { applyProviderRefundResult, recordProviderSettlement } = require('../utils/providerRefund');
const { reverseBoostFeeOwed, markPayoutRefunded } = require('../routes/orderLifecycle');
const { runReturnStep, clawbackVendorShares, markReturnSettlementComplete } = require('../utils/returnSettlement');
const { auditOrphanNotifications } = require('../utils/notificationAudit');
const { reconcileReturnSettlements } = require('../utils/returnSettlementAudit');
const { increment, setGauge } = require('../utils/metrics');
const { sendOperationalAlert, getOperationalAlertRecipientKey } = require('./email');
const {
  fingerprintMissingTransactionIds,
  fingerprintAuditFailure,
  REMINDER_AFTER_MS,
  getOrphanAlertState,
  recordAuditRun,
  recordOrphanAlert,
  recordOrphanRecovery,
  isDuplicateOrphanAlert,
  needsRecoveryNotice,
  claimOrphanAlert,
  claimOrphanRecovery,
  releaseOrphanAlertClaim,
  isDuplicateAuditFailure,
  recordAuditFailure,
} = require('../utils/orphanNotificationAlerts');

// ──────────────────────────────────────────────
// JOB 1: Auto-Expire Listings (Every 6 hours)
// ──────────────────────────────────────────────
// Listings with expiresAt < now get status = 'expired'
// and available = false
async function expireListings() {
  try {
    const now = new Date();
    // A listing with a live auction is a promise to bidders: their card holds
    // are binding and the close job will crown a winner. Expiring it mid-auction
    // left them bidding on an item that could no longer be sold, and settlement
    // then built an order from a draft listing. The seller-facing edit and
    // delete paths already refuse this.
    const liveAuctions = await Auction.find({
      status: { $in: ['active', 'scheduled'] },
    }).select('listing').lean();
    const auctionedListingIds = liveAuctions
      .map((row) => row.listing)
      .filter(Boolean);

    const result = await Listing.updateMany(
      {
        expiresAt: { $lt: now, $ne: null },
        status: 'active',
        // Availability is deliberately not part of the filter: a listing the
        // seller paused before its expiry stayed `active` forever (never
        // re-drafted, never out of the active list).
        ...(auctionedListingIds.length > 0 ? { _id: { $nin: auctionedListingIds } } : {}),
      },
      {
        $set: {
          status: 'draft',
          available: false,
        }
      }
    );
    if (result.modifiedCount > 0) {
      console.log(`[CRON] Auto-expired ${result.modifiedCount} listings`);
    }
    return result.modifiedCount;
  } catch (error) {
    console.error('[CRON] Error expiring listings:', error.message);
  }
}

// ──────────────────────────────────────────────
// JOB 2: Auto-Complete Orders (Every hour)
// ──────────────────────────────────────────────
// Moves buyer_confirmed → completed after 3 days
// Also moves delivered → buyer_confirmed after 3 days
//
// No-shipment standard: a seller has 7 calendar days from payment to obtain
// carrier acceptance. A label/QR code alone is not shipment proof. At the
// deadline the platform atomically cancels the unshipped transaction, voids
// the label, releases any uncaptured authorization or fully refunds a capture,
// restores inventory, and claws back only the seller amount actually credited.
async function autoCancelUnshippedOrders(now = Date.now()) {
  const deadline = new Date(now - timeWindows.SELLER_SHIPMENT_DEADLINE);
  const candidates = await Transaction.find({
    status: { $in: [orderStates.PAID, orderStates.PROCESSING] },
    createdAt: { $lte: deadline },
    'shipping.actualDelivery': { $exists: false },
  });
  let cancelled = 0;

  for (const candidate of candidates) {
    // Claim before contacting the provider or mutating inventory. A seller
    // shipping concurrently can only win if the transaction is still paid.
    const claimed = await Transaction.findOneAndUpdate(
      { _id: candidate._id, status: { $in: [orderStates.PAID, orderStates.PROCESSING] } },
      { $set: { status: orderStates.AUTO_CANCELLED } },
      { new: true },
    );
    if (!claimed) continue;

    const paymentIntentId = claimed.payout?.transactionId || claimed.paymentBreakdown?.paymentIntentId || claimed.stripePaymentIntentId;
    // Card refund covers the cash part only; the account-credit part is
    // restored to the buyer's balance instead of paid out twice.
    const { splitCreditRefund, restoreTransactionCredit } = require('../utils/accountCredit');
    const { markCashRefundIssued } = require('../utils/refunds');
    const creditRefund = splitCreditRefund(claimed, Number(claimed.paymentBreakdown?.totalPaid || 0));
    let moneyRefunded = false;
    try {
      if (!paymentIntentId) throw new Error('Missing payment provider reference; cancellation requires manual finance reconciliation');
      // Strict lookup: retrievePaymentIntent intentionally fabricates a
      // succeeded mock for legacy callers, but a money-moving cancellation
      // must fail closed when the provider reference is unknown.
      const storedIntent = await findPaymentIntent(paymentIntentId);
      if (!storedIntent) throw new Error('Payment provider reference was not found');
      const intent = await retrievePaymentIntent(paymentIntentId);
      if (intent.status === 'requires_capture') await releaseAuthorization(paymentIntentId);
      // totalPaid is in the order's currency; omitting it made a EUR 105
      // order refund USD 105 (an under-refund of the buyer).
      else if (intent.status === 'succeeded') {
        if (creditRefund.cash > 0) {
          await issueRefund(paymentIntentId, creditRefund.cash, claimed.currency || 'USD');
          // The buyer's money is back even if the local unwind below fails.
          await markCashRefundIssued(claimed._id, {
            amount: creditRefund.cash,
            currency: claimed.currency || 'USD',
          });
          moneyRefunded = true;
        }
      }
      else if (!['canceled', 'cancelled', 'refunded'].includes(intent.status)) {
        throw new Error(`Payment provider returned non-refundable status: ${intent.status}`);
      }

      // Label creation is not shipment. Request the carrier refund so a
      // cancelled order cannot later be printed or handed to a carrier under
      // the old authorization, and the platform recovers its postage. If
      // EasyPost is down the label is marked pending for the retry job.
      await refundTransactionLabel(claimed);
      claimed.cancellation = {
        cancelledBy: 'system',
        reason: 'Seller did not obtain carrier acceptance within 7 calendar days',
        cancelledAt: new Date(now),
        refundAmount: Math.round((claimed.paymentBreakdown?.totalPaid || 0) * 100) / 100,
      };
      if (claimed.payout) claimed.payout.status = 'refunded';
      else claimed.payout = { status: 'refunded' };

      // Restock only a listing that is still in the catalogue: a cancellation
      // used to flip a soft-deleted listing back to available (buyable again)
      // after its seller had removed it. `quantitySold` is clamped at zero —
      // subtracting units an earlier return or cancellation already restored
      // corrupted every sales figure the seller sees.
      const restockQty = claimed.quantity || 1;
      await Listing.findOneAndUpdate(
        { _id: claimed.listing, status: { $ne: 'deleted' } },
        [
          {
            $set: {
              quantity: { $add: [{ $ifNull: ['$quantity', 0] }, restockQty] },
              quantitySold: {
                $max: [0, { $subtract: [{ $ifNull: ['$quantitySold', 0] }, restockQty] }],
              },
              sold: false,
              available: true,
            },
          },
        ],
      );
      await Payout.updateMany({ transaction: claimed._id, status: { $ne: 'refunded' } }, { $set: { status: 'refunded', refundedAt: new Date(now) } });

      const sellerEarnings = sellerSaleTotal(claimed.paymentBreakdown);
      if (sellerEarnings > 0) {
        await User.updateOne({ _id: claimed.seller }, [
          { $set: { 'balance.pending': { $max: [0, { $subtract: [{ $ifNull: ['$balance.pending', 0] }, sellerEarnings] }] }, 'balance.totalEarned': { $max: [0, { $subtract: [{ $ifNull: ['$balance.totalEarned', 0] }, sellerEarnings] }] } } },
        ]);
      }
      claimed.refundReconciliationPending = false;
      await claimed.save();
      await restoreTransactionCredit(claimed, { reason: 'auto_cancel_refund', amount: creditRefund.credit });
      const { reverseBoostFeeOwed, syncOrderFromTransaction } = require('../routes/orderLifecycle');
      await reverseBoostFeeOwed(claimed.listing, claimed.paymentBreakdown?.boostFee || 0);
      await syncOrderFromTransaction(claimed, 'refunded', claimed.paymentBreakdown?.totalPaid || 0);
      cancelled++;
    } catch (error) {
      if (moneyRefunded) {
        // The buyer's money is already back. Returning the order to a shippable
        // state let the seller ship goods nobody paid for; keep it cancelled
        // and flag the half-applied unwind for reconciliation.
        await Transaction.updateOne(
          { _id: claimed._id },
          { $set: { status: orderStates.AUTO_CANCELLED, refundReconciliationPending: true } },
        ).catch(() => {});
        console.error(`[CRON] Auto-cancel refunded but local unwind failed for ${claimed._id}:`, error.message);
        continue;
      }
      // Provider failure must never leave a local cancellation that claims a
      // refund happened. Return to the original fulfillment state for retry;
      // inventory and balances have not been touched before this point.
      await Transaction.updateOne({ _id: claimed._id, status: orderStates.AUTO_CANCELLED }, { $set: { status: candidate.status } });
      console.error(`[CRON] Failed to auto-cancel unshipped transaction ${claimed._id}:`, error.message);
    }
  }
  return cancelled;
}

async function autoProcessOrders() {
  try {
    await autoCancelUnshippedOrders();
    const now = Date.now();
    let completed = 0;
    let confirmed = 0;
    let failed = 0;

    // 2a. Auto-advance delivered → buyer_confirmed after 3 days
    const deliveredOrders = await Transaction.find({
      status: 'delivered',
      'payout.status': { $ne: 'refunded' },
    });

    for (const txn of deliveredOrders) {
      const deliveryTime = txn.shipping?.actualDelivery 
        ? new Date(txn.shipping.actualDelivery).getTime() 
        : new Date(txn.updatedAt).getTime();
      
      if (now - deliveryTime >= timeWindows.BUYER_CONFIRM_DELIVERY) {
        // Isolate this shipment: a failure here must not abort the job before
        // the fund-release phase below has run for anyone.
        try {
          txn.status = 'buyer_confirmed';
          txn.buyerConfirmed = {
            received: true,
            confirmedAt: new Date(),
            autoConfirmed: true,
          };
          await txn.save();
          confirmed++;
        } catch (advanceError) {
          console.error(`[CRON] Auto-confirm failed for ${txn._id}:`, advanceError.message);
        }
      }
    }

    // 2b. Auto-advance buyer_confirmed → completed (release funds)
    const confirmedOrders = await Transaction.find({
      status: 'buyer_confirmed',
      'payout.status': { $ne: 'refunded' },
    });

    for (const txn of confirmedOrders) {
      const confirmTime = txn.buyerConfirmed?.confirmedAt 
        ? new Date(txn.buyerConfirmed.confirmedAt).getTime() 
        : new Date(txn.updatedAt).getTime();
      
      if (now - confirmTime >= timeWindows.AUTO_COMPLETE) {
        const deliveredTime = txn.shipping?.actualDelivery
          ? new Date(txn.shipping.actualDelivery).getTime()
          : null;
        // The cron path must enforce the same delivery-based return hold as
        // the manual endpoint. Checking only buyer confirmation can release
        // seller funds before the buyer's return window has expired.
        // The hold must cover the destination market's return window: 14 days
        // for EU/EEA and UK buyers, not the 5-day platform default.
        if (deliveredTime && now - deliveredTime < payoutHoldFor(txn.shippingAddress?.country)) {
          continue;
        }

        // Claim before any balance, stats, or payout mutation. Overlapping cron
        // runs must not release one transaction twice — and a claim abandoned
        // by a dead worker (deploy restart mid-completion) is reclaimed instead
        // of stranding the order forever. See utils/claims.js.
        const claimed = await claimTransaction({
          _id: txn._id,
          flag: 'completionProcessing',
          claimedAt: 'completionClaimedAt',
          extraFilter: { status: 'buyer_confirmed' },
        });
        if (!claimed) continue;
        txn.completionProcessing = true;

        // Isolate this order: a failure below must neither abort the remaining
        // orders nor leave this one claimed forever. Without this, ONE poisoned
        // row stops every other seller's payout on every run, because each new
        // run walks back into the same wall.
        //
        // The retry this enables is safe because the release itself is
        // exactly-once: `settlementKey: txn._id` makes a second attempt a no-op
        // on the seller's balance, so releasing the claim can only complete the
        // order, never pay for it twice.
        try {
          const sellerEarnings = sellerSaleTotal(txn.paymentBreakdown);
  
          // Release funds to seller with 10% rolling reserve + new seller hold
          const seller = await User.findById(txn.seller);
          if (!seller) {
            await Transaction.updateOne(
              { _id: txn._id, completionProcessing: true },
              { $set: { completionProcessing: false } },
            );
            continue;
          }
          if (sellerEarnings > 0) {
            const isNewSeller = (seller.stats.totalSales || 0) < timeWindows.NEW_SELLER_THRESHOLD;
            let canRelease = true;
            
            if (isNewSeller) {
              const accountAge = Date.now() - new Date(seller.createdAt).getTime();
              if (accountAge < timeWindows.NEW_SELLER_HOLD) {
                canRelease = false;
              }
            }
            
            // False when an earlier attempt already moved this order's money
            // (see releaseSellerEarnings). The sale counters and the "payment
            // released" notice must then be skipped as well: telling a seller
            // twice that they were paid invites a double-refund dispute, and
            // re-incrementing totalSales can push them out of the new-seller
            // hold early.
            let settlementApplied = true;
            let sellerNotification = null;
            if (canRelease) {
              // Use the same atomic balance helper as the manual completion path.
              // Read-modify-save here could lose a concurrent payout/refund.
              const reserveAmount = Math.round(sellerEarnings * timeWindows.SELLER_RESERVE_PERCENT * 100) / 100;
              const availableAmount = sellerEarnings - reserveAmount;
              const release = await releaseSellerEarnings(seller._id, {
                earnings: sellerEarnings,
                availableAmount,
                reserveAmount,
                settlementKey: txn._id,
                reserveRelease: {
                  amount: reserveAmount,
                  releaseDate: new Date(Date.now() + timeWindows.SELLER_RESERVE_HOLD_DAYS),
                  transactionId: txn._id,
                },
              });
              settlementApplied = !settlementAlreadyApplied(release);
              sellerNotification = `Payment of ${availableAmount} ${txn.currency} released; ${reserveAmount} ${txn.currency} held in reserve.`;
            } else {
              // New seller hold - funds stay in pending. Recording WHEN the
              // hold matures is what lets a later job pay the seller at all;
              // the order is already completed, so nothing else revisits it.
              txn.settlementHold = {
                reason: 'new_seller',
                releaseAfter: new Date(new Date(seller.createdAt).getTime() + timeWindows.NEW_SELLER_HOLD),
                releasedAt: null,
              };
              console.log(`[CRON] New seller hold active for seller ${seller._id}`);
              sellerNotification = 'Payment held: New seller hold is active.';
            }
  
            if (settlementApplied) {
              await User.updateOne(
                { _id: seller._id },
                {
                  $inc: { 'stats.totalSales': 1 },
                  $push: {
                    notifications: {
                      $each: [{
                        type: 'sale',
                        listing: txn.listing,
                        transaction: txn._id,
                        message: sellerNotification,
                      }],
                      $position: 0,
                    },
                  },
                },
              );
            }
          }
  
          // Update buyer stats
          // Atomic counter. A read-modify-save of the whole user document threw
        // VersionError on any concurrent write (a notification, a cart edit) —
        // and that happened AFTER the seller had been paid, so the order stayed
        // `buyer_confirmed` and every later run walked into the same wall.
          const buyer = await User.findById(txn.buyer);
          if (buyer) {
            buyer.stats.totalPurchases = (buyer.stats.totalPurchases || 0) + 1;
            await buyer.save();
          }
  
          txn.status = 'completed';
          txn.completionProcessing = false;
          await txn.save();

          // Keep the consolidated Order in sync: auto-completion is a terminal
          // transaction state, so leaving the order confirmed/shipped forever
          // is the same stale-order bug the refund paths had.
          const { syncOrderFromTransaction } = require('../routes/orderLifecycle');
          await syncOrderFromTransaction(txn, 'completed');
  
          // Create payout record if not exists
          try {
            const existingPayout = await Payout.findOne({ transaction: txn._id });
            // An order whose payout was deferred by a hold is not paid yet.
            // Recording it as 'completed' reports the money as available while
            // it is still escrowed; releaseHeldSettlements upgrades it later.
            const fundsHeld = Boolean(txn.settlementHold?.releaseAfter);
            const itemPrice = txn.paymentBreakdown?.subtotal || txn.itemPrice || 0;
            // Keep the payout ledger aligned with the checkout breakdown.
            // Falling back to 10% here overstates seller commission and leaks
            // 2% of every legacy/auto-completed sale whose breakdown omits the
            // field. The platform rule is 8%.
            const commissionRate = (txn.paymentBreakdown?.platformFeePercent ?? 8) / 100;
            const storedCommission = txn.paymentBreakdown?.platformFee;
            const commissionAmount = Number.isFinite(storedCommission) && storedCommission > 0
              ? storedCommission
              : Math.round(itemPrice * commissionRate * 100) / 100;
            const payoutAmount = txn.paymentBreakdown?.sellerEarnings || 0;
            if (!existingPayout) {
              await Payout.create({
                seller: txn.seller,
                transaction: txn._id,
                listing: txn.listing,
                currency: txn.currency || 'USD',
                salePrice: itemPrice,
                commissionRate,
                commissionAmount,
                payoutAmount,
                status: fundsHeld ? 'pending' : 'completed',
                paidAt: fundsHeld ? undefined : new Date(),
              });
            } else if (existingPayout.status === 'pending' && !fundsHeld) {
              // Checkout creates the payout row as 'pending'. Without this
              // upgrade an auto-completed batch sale kept a pending ledger row
              // forever: the seller's balance was released but the payout could
              // never be processed/cashed out. Mirrors the manual completion
              // path and keeps the row's amounts on this sale's breakdown.
              existingPayout.status = 'completed';
              existingPayout.paidAt = new Date();
              existingPayout.salePrice = itemPrice;
              existingPayout.commissionRate = commissionRate;
              existingPayout.commissionAmount = commissionAmount;
              existingPayout.payoutAmount = payoutAmount;
              await existingPayout.save();
            }
          } catch (pErr) {
            console.error('[CRON] Auto-payout error:', pErr.message);
          }
  
          completed++;
        } catch (txnError) {
          // Release the claim so a later run retries THIS order, then keep
          // processing the orders that are still healthy.
          failed++;
          console.error(`[CRON] Order ${txn._id} failed to auto-complete:`, txnError.message);
          try {
            await Transaction.updateOne(
              { _id: txn._id, completionProcessing: true },
              { $set: { completionProcessing: false } },
            );
          } catch (rollbackError) {
            console.error(`[CRON] Claim rollback failed for ${txn._id}:`, rollbackError.message);
          }
        }
      }
    }

    if (completed > 0 || confirmed > 0 || failed > 0) {
      console.log(`[CRON] Auto-processed: ${confirmed} confirmed, ${completed} completed, ${failed} failed`);
    }
  } catch (error) {
    console.error('[CRON] Error auto-processing orders:', error.message);
  }
}

// ──────────────────────────────────────────────
// JOB 3: Release Rolling Reserve (Daily)
// ──────────────────────────────────────────────
// Releases seller.balance.reserve amounts that
// have passed their 60-day hold period
async function releaseReserves() {
  try {
    const now = Date.now();
    const sellers = await User.find({
      'balance.reserveReleaseDate': { $exists: true, $ne: [] },
    });

    for (const seller of sellers) {
      const entries = seller.balance?.reserveReleaseDate || [];
      if (entries.length === 0) continue;
      const matured = entries.filter((entry) => new Date(entry.releaseDate).getTime() <= now);
      if (matured.length === 0) continue;
      const maturedIds = matured.map((entry) => entry._id);
      const totalRelease = Math.round(
        matured.reduce((sum, entry) => sum + (entry.amount || 0), 0) * 100,
      ) / 100;
      if (!(totalRelease > 0)) continue;

      // Isolate each seller: one account whose reserve write fails must not
      // block every OTHER seller's matured reserve. Without this, a single
      // poisoned row stops the whole daily job before it reaches the rest of
      // the queue.
      try {
        // One atomic pipeline. Read-modify-save wrote the WHOLE stale `balance`
        // snapshot back, silently overwriting any payout/refund/insurance
        // credit that landed between the read and the write — the seller's
        // money simply vanished from `available`. Keying the filter on the
        // matured entry ids also makes two overlapping runs release each entry
        // exactly once instead of paying it twice.
        const result = await User.updateOne(
          { _id: seller._id, 'balance.reserveReleaseDate._id': { $in: maturedIds } },
          [
            {
              $set: {
                'balance.available': {
                  $add: [{ $ifNull: ['$balance.available', 0] }, totalRelease],
                },
                'balance.reserve': {
                  $max: [0, { $subtract: [{ $ifNull: ['$balance.reserve', 0] }, totalRelease] }],
                },
                'balance.reserveReleaseDate': {
                  $filter: {
                    input: { $ifNull: ['$balance.reserveReleaseDate', []] },
                    as: 'entry',
                    cond: { $not: [{ $in: ['$$entry._id', maturedIds] }] },
                  },
                },
              },
            },
          ],
        );
        if (result.modifiedCount > 0) {
          console.log(`[CRON] Released ${totalRelease} reserve for seller ${seller._id}`);
        }
      } catch (sellerError) {
        console.error(`[CRON] Reserve release failed for seller ${seller._id}:`, sellerError.message);
      }
    }
  } catch (error) {
    console.error('[CRON] Error releasing reserves:', error.message);
  }
}

// ──────────────────────────────────────────────
// JOB 5: Auto-Process Return Requests (Every hour)
// ──────────────────────────────────────────────
// Return settlement is deliberately centralized here. Carrier delivery is
// treated as proof that the buyer returned the item; no seller action is
// required to release the buyer's refund. Every monetary mutation is behind
// the transaction returnProcessing claim, so overlapping cron runs settle once.
async function settleDeliveredReturn(txn, returnRequest, now) {
  const priorStatus = txn.status;
  // The claim also parks the return in `return_delivered`, so it moves the flag
  // and the state together — and a claim abandoned by a dead worker is
  // reclaimed instead of leaving the buyer's refund stuck forever.
  const claimed = await claimTransaction({
    _id: txn._id,
    flag: 'returnProcessing',
    claimedAt: 'returnClaimedAt',
    extraFilter: { status: { $in: [orderStates.RETURN_IN_TRANSIT, orderStates.RETURN_DELIVERED] } },
    extraSet: { status: orderStates.RETURN_DELIVERED },
  });
  if (!claimed) return false;

  try {
    const paymentIntentId = claimed.payout?.transactionId || claimed.paymentBreakdown?.paymentIntentId || claimed.stripePaymentIntentId;
    if (!paymentIntentId) throw new Error('Missing payment provider reference');
    const storedIntent = await findPaymentIntent(paymentIntentId);
    if (!storedIntent) throw new Error('Payment provider reference was not found');
    const intent = await retrievePaymentIntent(paymentIntentId);
    const responsibility = returnRequest.returnShippingResponsibility || 'seller';
    const totalPaid = claimed.paymentBreakdown?.totalPaid || 0;
    const itemPrice = claimed.itemPrice || claimed.paymentBreakdown?.subtotal || 0;
    const returnLabelCost = Number(returnRequest.labelCost) || 0;
    // Buyer-remorse returns pay for the prepaid return label out of the item
    // refund; seller-fault returns refund in full and charge that postage to
    // the seller below.
    const refundAmount = responsibility === 'buyer'
      ? Math.max(0, Math.round((itemPrice - returnLabelCost) * 100) / 100)
      : Math.round(totalPaid * 100) / 100;
    // Part of the payment may have been account credit, which never reached the
    // card: only the cash part belongs to the provider, and the credit part
    // goes back to the buyer's balance below.
    const { splitCreditRefund, restoreTransactionCredit } = require('../utils/accountCredit');
    const creditRefund = splitCreditRefund(claimed, refundAmount);

    if (!returnRequest.providerRefunded) {
      if (intent.status === 'requires_capture') {
        // Nothing was ever captured, so there is no money to send back.
        await releaseAuthorization(paymentIntentId);
        recordProviderSettlement(returnRequest, 'authorization_released', new Date(now));
        await returnRequest.save();
      } else if (intent.status === 'succeeded' && (responsibility !== 'buyer' || refundAmount > 0)) {
        // One intent can fund several transactions (batch checkout). Omitting
        // the amount refunds the WHOLE intent — paying the buyer back for
        // items that were never returned, whose sellers stay credited and
        // whose inventory stays sold. Refund only this transaction's amount;
        // a legacy row without one keeps the full-refund fallback.
        // Only the CASH portion goes back to the card. Refunding the full paid
        // amount sent the credit share to the card as well — paying the buyer
        // twice — while the credit itself was never restored.
        if (creditRefund.cash > 0) {
          const refund = await issueRefund(
            paymentIntentId,
            creditRefund.cash,
            claimed.currency || 'USD',
          );
          applyProviderRefundResult(returnRequest, refund, paymentIntentId);
        } else {
          recordProviderSettlement(returnRequest, 'credit_only_refund', new Date(now));
        }
        await returnRequest.save();
      } else if (intent.status === 'refunded') {
        // Refunded outside this job (dashboard/support); nothing left to send.
        recordProviderSettlement(returnRequest, 'already_refunded', new Date(now));
        await returnRequest.save();
      } else if (intent.status === 'succeeded') {
        // Buyer-remorse return whose refund computed to $0 (e.g. the return
        // label cost consumed the item price). No provider call is owed.
        recordProviderSettlement(returnRequest, 'nothing_to_refund', new Date(now));
        await returnRequest.save();
      } else if (!['canceled', 'cancelled'].includes(intent.status)) {
        throw new Error(`Non-settleable provider status: ${intent.status}`);
      } else {
        // A canceled authorization left no captured money behind.
        recordProviderSettlement(returnRequest, 'no_captured_payment', new Date(now));
        await returnRequest.save();
      }
    }

    // The stock/ledger unwind is shared with the manual return routes through
    // the transaction's per-step ledger, so a settlement that failed halfway in
    // one path is never restocked or clawed back again by this one. The Return
    // flags stay as an audit mirror and are written with the final save.
    await runReturnStep(claimed, 'inventoryRestoredAt', () => Listing.findByIdAndUpdate(claimed.listing, {
      $inc: { quantity: claimed.quantity || 1, quantitySold: -(claimed.quantity || 1) },
      $set: { sold: false, available: true },
    }));
    returnRequest.inventoryRestored = true;
    await runReturnStep(claimed, 'boostReversedAt',
      () => reverseBoostFeeOwed(claimed.listing, claimed.paymentBreakdown?.boostFee || 0));
    returnRequest.boostReversed = true;
    await runReturnStep(claimed, 'payoutRefundedAt', () => markPayoutRefunded(claimed));
    returnRequest.payoutMarkedRefunded = true;
    const returnClawbackAmount = sellerSaleTotal(claimed.paymentBreakdown);
    if (returnClawbackAmount > 0) {
      await runReturnStep(claimed, 'sellerClawedBackAt', () => clawbackVendorShares({
        txnId: claimed._id,
        shares: allocateAcrossVendors(claimed, returnClawbackAmount),
        claw: (sellerId, amount) => clawbackSellerEarnings(sellerId, amount),
      }));
    }
    returnRequest.sellerLedgerClawedBack = true;
    if (responsibility !== 'buyer') {
      await runReturnStep(claimed, 'postageChargedAt', async () => {
        if (returnRequest.postageChargedToSeller > 0) return;
        const outboundPostage = Math.max(0,
          (Number(claimed.shipping?.labelCost) || 0) - (Number(claimed.paymentBreakdown?.sellerPostageSubsidy) || 0));
        const postage = Math.round((returnLabelCost + outboundPostage) * 100) / 100;
        if (postage <= 0) return;
        await chargeSellerPostage(claimed.seller, postage);
        returnRequest.postageChargedToSeller = postage;
      });
    }

    returnRequest.status = 'refunded';
    returnRequest.refundAmount = refundAmount;
    returnRequest.deliveredAt = returnRequest.deliveredAt || new Date(now);
    returnRequest.trackingStatus = 'delivered';
    await returnRequest.save();

    claimed.status = orderStates.REFUNDED;
    claimed.returnProcessing = false;
    claimed.returnDetails = { ...claimed.returnDetails, receivedAt: returnRequest.deliveredAt, autoRefunded: true, autoRefundedAt: new Date(now), refundAmount };
    // Merge, never replace: the payout subdocument carries `transactionId`, the
    // provider reference every later reconciliation, dispute and refund lookup
    // resolves through. Replacing it silently erased that link.
    const priorPayout = claimed.payout?.toObject
      ? claimed.payout.toObject()
      : { ...(claimed.payout || {}) };
    claimed.payout = { ...priorPayout, status: 'refunded', processedAt: new Date(now) };
    await claimed.save();
    // Idempotent (paymentBreakdown.accountCreditRestoredAt): a retry after the
    // card refund cannot credit the buyer twice.
    await restoreTransactionCredit(claimed, { reason: 'return_refund', amount: creditRefund.credit });
    await markReturnSettlementComplete(claimed._id);
    const { syncOrderFromTransaction } = require('../routes/orderLifecycle');
    await syncOrderFromTransaction(claimed, orderStates.REFUNDED, refundAmount);
    return true;
  } catch (error) {
    await Transaction.updateOne(
      { _id: claimed._id, status: orderStates.RETURN_DELIVERED, returnProcessing: true },
      { $set: { status: orderStates.RETURN_DELIVERED, returnProcessing: false } },
    );
    console.error(`[CRON] Return settlement failed for ${claimed._id}:`, error.message);
    return false;
  }
}

async function autoProcessReturnTracking(now = Date.now()) {
  const transactions = await Transaction.find({
    status: { $in: [orderStates.RETURN_IN_TRANSIT, orderStates.RETURN_DELIVERED] },
    'returnDetails.trackingNumber': { $nin: ['', null] },
    'payout.status': { $ne: 'refunded' },
  });
  let updated = 0;
  let settled = 0;
  const labels = new Map(trackingStatuses.map((s) => [s.code, s]));
  const mock = isMockMode();

  for (const txn of transactions) {
    const returnRequest = txn.returnDetails?.returnId ? await Return.findById(txn.returnDetails.returnId) : null;
    if (!returnRequest || returnRequest.status === 'refunded') continue;
    const current = returnRequest.trackingStatus || 'picked_up';
    let next;

    if (mock) {
      // Development/demo only. A production refund must be backed by a
      // carrier-confirmed return delivery, never a day counter.
      const shippedAt = txn.returnDetails?.buyerShippedAt ? new Date(txn.returnDetails.buyerShippedAt).getTime() : now;
      const daysSinceShipment = Math.max(0, Math.floor((now - shippedAt) / (24 * 60 * 60 * 1000)));
      next = simulateTrackingUpdate(current, daysSinceShipment);
    } else {
      const trackerId = returnRequest.trackerId || txn.returnDetails?.trackerId;
      if (!trackerId) continue;
      try {
        const tracker = await getTracker(trackerId);
        next = mapTrackerStatus(tracker?.status);
      } catch (error) {
        console.error(`[CRON] Return tracker poll failed for ${trackerId}:`, error.code || error.message);
        continue;
      }
    }

    if (next && next !== current) {
      // Shared transition: Return doc + transaction + every order parcel. A
      // polling interval can skip carrier events, so the service backfills the
      // ordered milestones instead of jumping label_created → delivered.
      const { recordReturnTrackingEvent } = require('../services/returnShipmentSync');
      const result = await recordReturnTrackingEvent({
        returnRequest,
        transaction: txn,
        status: next,
        trackingNumber: returnRequest.trackingNumber || returnRequest.returnTrackingNumber || txn.returnDetails?.trackingNumber,
        timestamp: new Date(now),
        location: 'Carrier polling',
      });
      if (result.advanced) updated++;
    }
    if (next === 'delivered' || returnRequest.status === 'delivered') {
      if (await settleDeliveredReturn(txn, returnRequest, now)) settled++;
    }
  }
  return { updated, settled };
}

// 5a. Auto-reject returns where seller hasn't responded after 3 days
// 5b. Auto-refund where buyer hasn't shipped return after 7 days of acceptance
async function autoProcessReturns() {
  try {
    const tracking = await autoProcessReturnTracking();
    const now = Date.now();
    let autoRejected = 0;
    let autoRefunded = 0;
    // Counted separately from `autoRefunded`: an expired return is finalized
    // WITHOUT a refund (the buyer kept the item), and mixing the two made the
    // run report claim refunds that never happened.
    let autoExpired = 0;

    // 5a. Auto-reject: return_requested + seller no response after 3 days
    const pendingReturns = await Transaction.find({
      status: 'return_requested',
      'payout.status': { $ne: 'refunded' },
    });

    for (const txn of pendingReturns) {
      const requestedAt = txn.returnDetails?.requestedAt 
        ? new Date(txn.returnDetails.requestedAt).getTime() 
        : new Date(txn.updatedAt).getTime();
      
      if (now - requestedAt < timeWindows.SELLER_RESPOND_RETURN) continue;

      // Every return is isolated here. A single failure (the buyer notification
      // write, a stale document) used to throw out of this loop, aborting the
      // whole job: 5b and 5c then never ran for ANY seller, and the remaining
      // returns were never looked at again on later runs either.
      try {
        const priorDetails = txn.returnDetails?.toObject
          ? txn.returnDetails.toObject()
          : { ...(txn.returnDetails || {}) };
        // Guarded on the current status: an overlapping run, or a seller
        // answering in the same minute, can only reject this return once.
        const rejected = await Transaction.findOneAndUpdate(
          { _id: txn._id, status: 'return_requested' },
          {
            $set: {
              status: 'return_rejected',
              returnDetails: {
                ...priorDetails,
                rejectionReason: 'Auto-rejected: Seller did not respond within 3 days',
                autoRejected: true,
                autoRejectedAt: new Date(now),
              },
            },
          },
          { new: true },
        );
        if (!rejected) continue;

        // Atomic prepend. unshift() + save() wrote the whole user document back
        // and threw VersionError whenever anything else touched the account —
        // it is the very write that used to abort this job.
        await User.updateOne(
          { _id: rejected.buyer },
          {
            $push: {
              notifications: {
                $each: [{
                  type: 'sale',
                  listing: rejected.listing,
                  transaction: rejected._id,
                  message: 'Return request auto-rejected. Seller did not respond within 3 days.',
                }],
                $position: 0,
              },
            },
          },
        ).catch((notifyError) => {
          console.error(`[CRON 5a] Buyer notification failed for ${rejected._id}:`, notifyError.message);
        });

        // Sync linked Return doc (Returns Center path)
        try {
          if (rejected.returnDetails?.returnId) {
            await Return.findByIdAndUpdate(rejected.returnDetails.returnId, { $set: { status: 'denied' } });
          }
        } catch (e) { console.error('[CRON 5a] Failed to sync Return doc:', e.message); }
        autoRejected++;
      } catch (rejectError) {
        console.error(`[CRON 5a] Auto-reject failed for ${txn._id}:`, rejectError.message);
      }
    }

    // 5b. Auto-refund: return_accepted + buyer hasn't shipped after 7 days
    const acceptedReturns = await Transaction.find({
      status: 'return_accepted',
      'payout.status': { $ne: 'refunded' },
    });

    for (const txn of acceptedReturns) {
      const acceptedAt = txn.returnDetails?.acceptedAt 
        ? new Date(txn.returnDetails.acceptedAt).getTime() 
        : new Date(txn.updatedAt).getTime();
      
      if (now - acceptedAt >= timeWindows.RETURN_SHIP_WINDOW) {
        // The buyer never shipped, so the return expires and the sale stands:
        // the seller keeps the money. Moving it is THIS job's responsibility —
        // the completion job only watches `buyer_confirmed`, so an order that
        // gets finalized here is never looked at again and any still-escrowed
        // earnings would sit in `balance.pending` forever.
        //
        // Paying is only correct when the money is still escrowed, though: a
        // return can also be opened on an order that already paid its seller
        // (completed → return_requested). Three independent signals say the
        // seller has NOT been paid yet: no release marker on the balance, no
        // `completed` payout in the ledger, and no pending settlement hold.
        try {
          const sellerDoc = await User.findById(txn.seller).select('balance.settledTransactions').lean();
          const alreadyReleased = Boolean(sellerDoc?.balance?.settledTransactions
            ?.some((id) => String(id) === String(txn._id)));
          const holdPending = Boolean(txn.settlementHold?.releaseAfter && !txn.settlementHold?.releasedAt);
          const payoutCompleted = await Payout.exists({ transaction: txn._id, status: 'completed' });

          if (!alreadyReleased && !holdPending && !payoutCompleted) {
            const { paid } = await releaseSellerSettlement(txn, { now });
            if (paid) {
              // The sale stands, so it counts as a sale.
              await User.updateOne({ _id: txn.seller }, { $inc: { 'stats.totalSales': 1 } });
            }
          }

          txn.status = 'completed';
          txn.returnDetails = {
            ...txn.returnDetails,
            autoExpired: true,
            autoExpiredAt: new Date(now),
          };
          await txn.save();
          // Sync linked Return doc (Returns Center path)
          try {
            if (txn.returnDetails?.returnId) {
              await Return.findByIdAndUpdate(txn.returnDetails.returnId, { $set: { status: 'denied' } });
            }
          } catch (e) { console.error('[CRON 5b] Failed to sync Return doc:', e.message); }
          // Roll the finalized sale up to the consolidated Enterprise Order,
          // exactly like the other completion paths do; without it an order
          // whose return expired stays stuck in its return state in the
          // order-level view. No-ops when no order references this txn.
          try {
            const { syncOrderFromTransaction } = require('../routes/orderLifecycle');
            await syncOrderFromTransaction(txn, 'completed');
          } catch (e) { console.error('[CRON 5b] Failed to sync Order doc:', e.message); }
          autoExpired++;
        } catch (expireError) {
          // Keep the hour's other expiries moving; this one retries next run.
          console.error(`[CRON 5b] Return expiry failed for ${txn._id}:`, expireError.message);
        }
      }
    }

    if (tracking.updated || tracking.settled || autoRejected > 0 || autoExpired > 0 || autoRefunded > 0) {
      console.log(`[CRON] Auto-processed returns: ${tracking.updated} tracking updates, ${tracking.settled} settled, ${autoRejected} rejected, ${autoExpired} expired, ${autoRefunded} refunded`);
    }

    // 5c. Auto-refund: return_in_transit + seller never confirms return
    // received after RETURN_DELIVERY_WINDOW (7 days from buyer ship).
    // Business rule: a seller cannot hold a buyer's refund hostage by
    // simply never confirming the returned item arrived.
    const inTransitReturns = await Transaction.find({
      status: orderStates.RETURN_IN_TRANSIT,
      'payout.status': { $ne: 'refunded' },
      // New return records are settled by autoProcessReturnTracking above,
      // which has the atomic claim and step markers. Keep this legacy fallback
      // limited to pre-returnId transactions so the two jobs cannot double
      // restock or refund the same order.
      'returnDetails.returnId': { $exists: false },
    });

    for (const txn of inTransitReturns) {
      const shippedAt = txn.returnDetails?.buyerShippedAt
        ? new Date(txn.returnDetails.buyerShippedAt).getTime()
        : new Date(txn.updatedAt).getTime();

      if (now - shippedAt < timeWindows.RETURN_DELIVERY_WINDOW) continue;

      try {
        // Restore listing inventory — exact quantity bought. Every local step
        // is claimed on the transaction first so an hourly retry after a later
        // failure resumes here instead of restocking or clawing back twice.
        await runReturnStep(txn, 'inventoryRestoredAt', () => Listing.findByIdAndUpdate(txn.listing, {
          $inc: { quantity: txn.quantity || 1, quantitySold: -(txn.quantity || 1) },
          $set: { sold: false, available: true },
        }));

        // Reverse any boost fee owed (boost fee is never charged for a returned order)
        const { reverseBoostFeeOwed, markPayoutRefunded, syncOrderFromTransaction } = require('../routes/orderLifecycle');
        await runReturnStep(txn, 'boostReversedAt',
          () => reverseBoostFeeOwed(txn.listing, txn.paymentBreakdown?.boostFee || 0));
        await runReturnStep(txn, 'payoutRefundedAt', () => markPayoutRefunded(txn));

        const refundAmount = txn.paymentBreakdown?.totalPaid || 0;
        const { splitCreditRefund, restoreTransactionCredit } = require('../utils/accountCredit');
        const { markCashRefundIssued, cashRefundAlreadyIssued } = require('../utils/refunds');
        const creditRefund = splitCreditRefund(txn, refundAmount);
        const sellerEarnings = sellerSaleTotal(txn.paymentBreakdown);

        // Issue Stripe refund to original payment method.
        // Single-item purchases record the funding intent in
        // paymentBreakdown.paymentIntentId (payout.transactionId is only set
        // by batch confirm) — resolve BOTH or the refund is silently skipped.
        const paymentIntentId = txn.payout?.transactionId || txn.paymentBreakdown?.paymentIntentId;
        // A previous run may have refunded the card and then failed during the
        // local unwind. Skip the provider and finish the ledger instead.
        if (paymentIntentId && !cashRefundAlreadyIssued(txn, creditRefund.cash, txn.currency || 'USD')) {
          try {
            const { retrievePaymentIntent, issueRefund, releaseAuthorization } = require('../config/payments');
            const pi = await retrievePaymentIntent(paymentIntentId);
            if (pi.status === 'succeeded') {
              // refundAmount is this transaction's share: refunding the whole
              // intent would also refund the other sellers in the basket. The
              // credit part goes back to the balance, not to the card.
              if (creditRefund.cash > 0) {
                await issueRefund(paymentIntentId, creditRefund.cash, txn.currency || 'USD');
                await markCashRefundIssued(txn._id, {
                  amount: creditRefund.cash,
                  currency: txn.currency || 'USD',
                });
              }
            } else if (pi.status === 'requires_capture') {
              await releaseAuthorization(paymentIntentId);
            }
          } catch (stripeErr) {
            // The provider did NOT refund. Marking the order refunded here told
            // the buyer the money was on its way while the seller lost the item
            // and the platform kept the cash. Leave the row untouched so the
            // next run retries the refund.
            console.error('[CRON] Stripe refund on auto-return:', stripeErr.message);
            increment('trenddrop_return_refund_retries_total', { source: 'cron', result: 'failed' });
            continue;
          }
        }

        // Notify buyer of refund
        const buyer = await User.findById(txn.buyer);
        if (buyer) {
          buyer.notifications.unshift({
            type: 'sale',
            listing: txn.listing,
            transaction: txn._id,
            message: `Return auto-refunded. Refund of ${refundAmount} ${txn.currency} has been processed — seller did not confirm return receipt within ${timeWindows.RETURN_DELIVERY_WINDOW / (24 * 60 * 60 * 1000)} days.`,
          });
          await buyer.save();
        }

        // Claw back seller earnings with the shared, atomic helper. The old
        // inline version floored `pending` at zero, which FORGAVE the shortfall
        // when the seller had already withdrawn the money (a straight platform
        // loss), and it ignored vendor splits, so co-vendors kept their share of
        // a refunded sale. Both are the same clawback every other return path
        // performs, including the per-vendor resume markers.
        const seller = await User.findById(txn.seller);
        await runReturnStep(txn, 'sellerClawedBackAt', () => clawbackVendorShares({
          txnId: txn._id,
          shares: allocateAcrossVendors(txn, sellerEarnings),
          claw: (sellerId, amount) => clawbackSellerEarnings(sellerId, amount),
        }));
        if (seller) {
          await User.updateOne(
            { _id: seller._id },
            {
              $push: {
                notifications: {
                  $each: [{
                    type: 'sale',
                    listing: txn.listing,
                    transaction: txn._id,
                    message: `Return auto-confirmed after ${timeWindows.RETURN_DELIVERY_WINDOW / (24 * 60 * 60 * 1000)} days without receipt confirmation. ${refundAmount} ${txn.currency} refunded to buyer.`,
                  }],
                  $position: 0,
                },
              },
            },
          ).catch((notifyErr) => console.error('[CRON 5c] Failed to notify seller:', notifyErr.message));
        }

        txn.status = orderStates.REFUNDED;
        txn.returnDetails = {
          ...txn.returnDetails,
          receivedAt: new Date(),
          autoRefunded: true,
          autoRefundedAt: new Date(),
          autoRefundReason: 'Seller did not confirm return receipt within the delivery window',
        };
        txn.payout = { status: 'refunded', processedAt: new Date() };
        await txn.save();
        await restoreTransactionCredit(txn, { reason: 'auto_return_refund', amount: creditRefund.credit });
        await markReturnSettlementComplete(txn._id);

        // Sync linked Return doc (Returns Center path)
        try {
          if (txn.returnDetails?.returnId) {
            await Return.findByIdAndUpdate(txn.returnDetails.returnId, { $set: { status: 'refunded' } });
          }
        } catch (e) { console.error('[CRON 5c] Failed to sync Return doc:', e.message); }


        // Keep consolidated Enterprise Order in sync
        await syncOrderFromTransaction(txn, 'refunded', refundAmount);

        autoRefunded++;
      } catch (txnErr) {
        console.error('[CRON] Auto-refund of unconfirmed return failed:', txnErr.message);
      }
    }

    return { rejected: autoRejected, expired: autoExpired, refunded: autoRefunded };
  } catch (error) {
    console.error('[CRON] Error auto-processing returns:', error.message);
    return { rejected: 0, expired: 0, refunded: 0 };
  }
}

// ──────────────────────────────────────────────
// JOB 4 (renumbered): Clean Expired Verification Tokens (Daily)
// ──────────────────────────────────────────────
// ──────────────────────────────────────────────
// JOB 2B: Retry carrier refunds for cancelled labels
// ──────────────────────────────────────────────
// A cancellation must not wait on EasyPost. Labels whose refund request
// failed are retried here until the platform recovers its postage.
async function retryPendingLabelRefunds(limit = 50) {
  // Orphan postage (labels bought before any Transaction row existed) lives in
  // the durable LabelRefund queue; transaction-attached labels use the ledger
  // flags below. Both are retried on every run.
  const queued = await retryQueuedLabelRefunds(limit);

  const pending = await Transaction.find({
    'shipping.labelRefundPending': true,
    'shipping.shipmentId': { $nin: ['', null] },
  }).limit(limit);
  let recovered = 0;
  let failed = 0;
  for (const txn of pending) {
    // Isolate each label: one carrier error used to throw out of the loop and
    // abandon every label after it, so the platform never recovered that
    // postage. A failed row keeps its flag and is retried next run.
    try {
      const result = await refundTransactionLabel(txn);
      if (result.requested) {
        await txn.save();
        if (result.refunded) recovered++;
      }
    } catch (error) {
      failed += 1;
      console.error(`[CRON] Label refund retry failed for ${txn._id}:`, error.message);
    }
  }
  if (failed > 0) {
    console.log(`[CRON] Label refunds: ${recovered} recovered, ${failed} retried later`);
  }
  return recovered + queued.recovered;
}

async function cleanExpiredTokens() {
  try {
    const now = new Date();
    const result = await PendingUser.deleteMany({
      verificationTokenExpires: { $lt: now },
    });
    if (result.deletedCount > 0) {
      console.log(`[CRON] Cleaned ${result.deletedCount} expired verification tokens`);
    }
    // Password-reset material lives on the User document and never expired out
    // of the database: an old token stayed readable (and usable-looking) in
    // every dump/backup forever. The reset endpoint checks expiry, but this
    // job's contract is to remove dead credential material.
    const resetResult = await User.updateMany(
      { passwordResetExpires: { $lt: now } },
      { $set: { passwordResetToken: null, passwordResetExpires: null } },
    );
    if (resetResult.modifiedCount > 0) {
      console.log(`[CRON] Cleared ${resetResult.modifiedCount} expired password reset token(s)`);
    }
    // Verification material lives on the User document too (re-verification of
    // an existing address). Its expiry is enforced at the endpoint, so an
    // expired token sat on the account — and in every dump/backup — forever.
    const verificationResult = await User.updateMany(
      { verificationTokenExpires: { $lt: now }, verificationToken: { $ne: null } },
      { $set: { verificationToken: null, verificationTokenExpires: null } },
    );
    if (verificationResult.modifiedCount > 0) {
      console.log(`[CRON] Cleared ${verificationResult.modifiedCount} expired e-mail verification token(s)`);
    }
  } catch (error) {
    console.error('[CRON] Error cleaning tokens:', error.message);
  }
}

// ──────────────────────────────────────────────
// JOB 6: Auto-Activate Scheduled Auctions (Every minute)
// ──────────────────────────────────────────────
// Scheduled auctions with startTime <= now become 'active'
async function activateAuctions() {
  try {
    const now = new Date();
    const due = await Auction.find({ status: 'scheduled', startTime: { $lte: now } })
      .select('_id listing')
      .lean();
    let activated = 0;
    let cancelled = 0;

    // Activation is a promise that bids will be honoured. A listing that was
    // deleted, sold or emptied while the auction was scheduled can never be
    // bought, so bidding on it (and the settlement order that follows) is
    // meaningless: the auction is cancelled instead.
    for (const candidate of due) {
      // eslint-disable-next-line no-await-in-loop
      const listing = await Listing.findById(candidate.listing)
        .select('status sold available quantity')
        .lean();
      const sellable = Boolean(listing)
        && listing.status === 'active'
        && listing.sold !== true
        && listing.available !== false
        && (listing.quantity === undefined || listing.quantity === null || listing.quantity > 0);

      if (!sellable) {
        // eslint-disable-next-line no-await-in-loop
        const cancelledRow = await Auction.updateOne(
          { _id: candidate._id, status: 'scheduled' },
          { $set: { status: 'cancelled', closeFinalized: true } },
        );
        if (cancelledRow.modifiedCount > 0) cancelled += 1;
        continue;
      }

      // eslint-disable-next-line no-await-in-loop
      const result = await Auction.updateOne(
        { _id: candidate._id, status: 'scheduled' },
        { $set: { status: 'active' } },
      );
      if (result.modifiedCount > 0) activated += 1;
    }

    if (activated > 0) {
      console.log(`[CRON] Activated ${activated} scheduled auctions`);
    }
    if (cancelled > 0) {
      console.log(`[CRON] Cancelled ${cancelled} scheduled auctions whose listing is no longer sellable`);
    }
    return activated;
  } catch (error) {
    console.error('[CRON] Error activating auctions:', error.message);
  }
}

// ──────────────────────────────────────────────
// JOB 7: Auto-Close Expired Auctions (Every minute)
// ──────────────────────────────────────────────
// Active auctions with endTime <= now become 'closed'
async function closeAuctions() {
  try {
    const now = new Date();
    const result = await Auction.updateMany(
      {
        status: 'active',
        endTime: { $lte: now },
      },
      {
        // Leave closeFinalized false so the seller/admin close endpoint can
        // finish winner selection, listing state, and transaction creation.
        $set: { status: 'closed', closeFinalized: false },
      }
    );
    if (result.modifiedCount > 0) {
      console.log(`[CRON] Closed ${result.modifiedCount} expired auctions`);
      // Winner determination happens in the close endpoint
      // but we could also do it here for auto-closing
    }
    return result.modifiedCount;
  } catch (error) {
    console.error('[CRON] Error closing auctions:', error.message);
  }
}

// ──────────────────────────────────────────────
// JOB 7b: Settle Closed Auctions (Every minute)
// ──────────────────────────────────────────────
// Closing is not settling: a closed auction still needs a winner, the locked
// listing, the winner's order and the automatic card capture. The seller/admin
// close endpoint does this, but an auction must not stay unpaid just because
// nobody pressed the button — the bid was binding and the card was authorized
// before the bid. This job runs the same settlement service as the endpoint.
async function settleClosedAuctions() {
  try {
    const candidates = await Auction.find({
      status: 'closed',
      closeFinalized: false,
      endTime: { $lte: new Date() },
    }).select('_id').limit(50);

    let settled = 0;
    for (const candidate of candidates) {
      try {
        await finalizeAuction(candidate._id);
        settled += 1;
      } catch (error) {
        // A lease conflict is retried on the next tick; real failures leave
        // closeFinalized false and are retried too.
        if (error.status !== 409) {
          console.error(`[CRON] Auction ${candidate._id} settlement failed:`, error.message);
        }
      }
    }
    if (settled > 0) {
      console.log(`[CRON] Settled ${settled} closed auctions`);
    }
    return settled;
  } catch (error) {
    console.error('[CRON] Error settling closed auctions:', error.message);
  }
}

// ──────────────────────────────────────────────
// JOB 8: Auto-Expire Offers (Every 30 minutes)
// ──────────────────────────────────────────────
// Pending/countered offers with expiresAt < now get status = 'expired'
async function expireOffers() {
  try {
    const now = new Date();
    const result = await Offer.updateMany(
      { 
        expiresAt: { $lt: now },
        status: { $in: ['pending', 'countered', 'buyer_countered'] },
      },
      { 
        $set: { status: 'expired' }
      }
    );
    const accepted = await Offer.updateMany(
      { acceptedUntil: { $lt: now }, status: 'accepted' },
      { $set: { status: 'expired' } }
    );
    const total = (result.modifiedCount || 0) + (accepted.modifiedCount || 0);
    if (total > 0) {
      console.log(`[CRON] Auto-expired ${total} offers`);
    }
    return total;
  } catch (error) {
    console.error('[CRON] Error expiring offers:', error.message);
  }
}

// ──────────────────────────────────────────────
// JOB 9: Auto-Expire Shop Boosts (daily at 4:00 AM)
// Feature 3 — expired "boost whole shop" toggles are turned off and the
// listings revert to their individual boost state.
// ──────────────────────────────────────────────
async function expireShopBoosts() {
  try {
    const { expireExpiredShopBoosts } = require('../services/shopBoostService');
    const count = await expireExpiredShopBoosts();
    if (count > 0) {
      console.log(`[CRON] Auto-expired ${count} shop boost(s)`);
    }
    return count;
  } catch (error) {
    console.error('[CRON] Error expiring shop boosts:', error.message);
  }
}

// ──────────────────────────────────────────────
// JOB 10: Release Held Settlements (daily at 2:30 AM)
// ──────────────────────────────────────────────
// Completion can *defer* a seller's payout (the new-seller hold: account
// younger than 14 days, fewer than 5 sales). The deferral used to be permanent
// — the money stayed in `balance.pending`, the order was already `completed`
// (so the seller cannot re-run completion) and no job ever came back for it.
//
// Every hold is paid through releaseSellerEarnings' `settlementKey`, so a retry
// or an overlapping run can only move the money once, and the transaction is
// stamped `settlementHold.releasedAt` so it is not revisited.
async function releaseHeldSettlements(now = Date.now()) {
  let released = 0;
  let failed = 0;
  try {
    const held = await Transaction.find({
      status: 'completed',
      'settlementHold.releaseAfter': { $lte: new Date(now) },
      'settlementHold.releasedAt': null,
      'payout.status': { $ne: 'refunded' },
    });

    for (const txn of held) {
      // Isolate each hold: one unreleasable row must not block every other
      // seller's matured payout (and it stays queued for the next run).
      try {
        const { paid, reason } = await releaseSellerSettlement(txn, { now });
        if (reason === 'seller_missing') {
          // Leave the hold in place: it is evidence of an unpaid sale, and the
          // order is already `completed` so no other path will come for it.
          failed += 1;
          console.error(`[CRON] Held settlement ${txn._id} has no seller account; left for reconciliation`);
          continue;
        }
        // Stamped last: if a write above failed, the hold stays queued and the
        // next run retries it — the balance release itself is already
        // exactly-once, so a retry cannot pay the seller twice.
        await Transaction.updateOne(
          { _id: txn._id, 'settlementHold.releasedAt': null },
          { $set: { 'settlementHold.releasedAt': new Date(now) } },
        );
        if (paid) released += 1;
      } catch (holdError) {
        failed += 1;
        console.error(`[CRON] Held settlement ${txn._id} failed:`, holdError.message);
      }
    }

    if (released > 0 || failed > 0) {
      console.log(`[CRON] Held settlements: ${released} released, ${failed} failed`);
    }
  } catch (error) {
    console.error('[CRON] Error releasing held settlements:', error.message);
  }
  return { released, failed };
}

// ──────────────────────────────────────────────
// JOB 11: Read-only orphan-notification audit (daily at 5:00 AM)
// ──────────────────────────────────────────────
// Notifications live inside User documents, so deleting a transaction can
// leave dangling references. The audit itself is read-only; this job persists
// only alert deduplication state and sends operational alerts when the audit
// finds orphans, clears after an alert, or cannot run. The audit runner is
// injectable so the cron failure path can be tested.
const readOrphanAlertState = async () => {
  try {
    return await getOrphanAlertState();
  } catch (error) {
    console.error('[CRON] Orphan notification state read failed:', error.message);
    return null;
  }
};

const persistOrphanAlertState = async (operation, label) => {
  try {
    return await operation();
  } catch (error) {
    console.error(`[CRON] Orphan notification state write failed (${label}):`, error.message);
    return null;
  }
};

const operationalRecipientKey = () => {
  try {
    return getOperationalAlertRecipientKey();
  } catch (error) {
    console.error('[CRON] Could not resolve operational alert recipients:', error.message);
    return null;
  }
};

const setOrphanAuditGauges = (orphanCount, { success = false } = {}) => {
  setGauge('trenddrop_orphan_notifications', orphanCount, { source: 'cron' });
  setGauge('trenddrop_orphan_notification_audit_last_run_timestamp', Math.floor(Date.now() / 1000), { source: 'cron' });
  if (success) {
    setGauge('trenddrop_orphan_notification_audit_last_success_timestamp', Math.floor(Date.now() / 1000), { source: 'cron' });
  }
};

const markOrphanAlertDelivered = (count) => {
  increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'sent' });
  setGauge('trenddrop_orphan_notification_alert_last_sent_timestamp', Math.floor(Date.now() / 1000), { source: 'cron' });
  setOrphanAuditGauges(count, { success: true });
};

async function auditNotificationIntegrity({ audit = auditOrphanNotifications } = {}) {
  try {
    const report = await audit();
    setOrphanAuditGauges(report.total, { success: true });

    if (report.total > 0) {
      increment('trenddrop_orphan_notifications_total', { source: 'cron', result: 'found' }, report.total);
      console.warn(
        `[CRON] Orphan notification audit: ${report.total} dangling notification(s) across ` +
        `${report.affectedUsers} user(s); ${report.missingTransactionIds.length} missing transaction(s)`,
      );

      const fingerprint = fingerprintMissingTransactionIds(report.missingTransactionIds);
      const recipientKey = operationalRecipientKey();
      const state = await readOrphanAlertState();
      const now = new Date();
      if (isDuplicateOrphanAlert(state, fingerprint, {
        orphanCount: report.total,
        recipientKey,
        now,
      })) {
        increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'suppressed' });
        console.log('[CRON] Orphan notification alert suppressed: finding is unchanged and within the reminder window.');
        await persistOrphanAlertState(
          () => recordAuditRun({
            orphanCount: report.total,
            missingTransactionIds: report.missingTransactionIds,
          }),
          'suppressed run',
        );
        return report;
      }

      // Claim delivery before sending. Two overlapping cron workers can both
      // observe the same finding; only one may send the alert.
      let claim;
      try {
        claim = await claimOrphanAlert({
          fingerprint,
          orphanCount: report.total,
          missingTransactionIds: report.missingTransactionIds,
          recipientKey,
          now,
        });
      } catch (claimError) {
        increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'failed' });
        console.error('[CRON] Orphan notification alert claim failed:', claimError.message);
        await persistOrphanAlertState(
          () => recordAuditRun({
            orphanCount: report.total,
            missingTransactionIds: report.missingTransactionIds,
          }),
          'claim failure',
        );
        return report;
      }
      if (!claim.claimed) {
        increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'suppressed' });
        console.log('[CRON] Orphan notification alert suppressed: another worker owns delivery or the finding is unchanged.');
        // If this is a materially different finding, do not overwrite the
        // state with the new count while another worker owns the old alert.
        // Leaving the state intact lets the next run alert after the lease.
        const materialDifference = state?.fingerprint !== fingerprint
          || report.total > Number(state?.orphanCount || 0);
        if (!materialDifference) {
          await persistOrphanAlertState(
            () => recordAuditRun({
              orphanCount: report.total,
              missingTransactionIds: report.missingTransactionIds,
            }),
            'claimed run',
          );
        }
        return report;
      }

      const missingIds = report.missingTransactionIds.slice(0, 25).join(', ') || 'none';
      const affectedUsers = [...new Set(report.notifications.map((row) => row.userId))]
        .slice(0, 25)
        .join(', ') || 'none';
      const byType = Object.entries(report.byType || {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([type, count]) => `${type}=${count}`)
        .join(', ') || 'none';
      const sameFinding = Boolean(state?.fingerprint === fingerprint && state?.lastAlertedAt);
      const materialChange = sameFinding && report.total > Number(state?.orphanCount || 0);
      const reminder = sameFinding
        && !materialChange
        && (Date.now() - new Date(state.lastAlertedAt).getTime()) >= REMINDER_AFTER_MS;
      const criticalThreshold = Math.max(1, Number(process.env.ORPHAN_ALERT_CRITICAL_THRESHOLD) || 10);
      const severity = report.total >= criticalThreshold ? 'CRITICAL' : 'ALERT';
      const text = [
        `${reminder ? 'Reminder: ' : ''}The read-only orphan-notification audit found ${report.total} notification(s) referencing ${report.missingTransactionIds.length} missing transaction(s).`,
        `Severity: ${severity} (critical threshold: ${criticalThreshold})`,
        `Notification types: ${byType}`,
        `Affected users: ${report.affectedUsers} (${affectedUsers})`,
        `Missing transaction ids: ${missingIds}`,
        'Run: node scripts/audit-orphan-notifications.js --json',
        'Then remove the dangling notifications via the QA cleanup path or notify support; do not delete transactions to silence the alert.',
      ].join('\n');
      try {
        const alert = await sendOperationalAlert({
          subject: `[TrendDrop][${severity}]${reminder ? ' [REMINDER]' : ''} ${report.total} orphan notification(s) detected`,
          text,
        });
        if (alert?.skipped) {
          console.warn('[CRON] Orphan audit alert skipped: no alert email configuration.');
          increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'skipped' });
          await persistOrphanAlertState(
            () => releaseOrphanAlertClaim({
              claimToken: claim.token,
              fingerprint,
              orphanCount: report.total,
              missingTransactionIds: report.missingTransactionIds,
            }),
            'skipped alert claim release',
          );
          await persistOrphanAlertState(
            () => recordAuditRun({
              orphanCount: report.total,
              missingTransactionIds: report.missingTransactionIds,
            }),
            'skipped alert',
          );
        } else {
          markOrphanAlertDelivered(report.total);
          await persistOrphanAlertState(
            () => recordOrphanAlert({
              fingerprint,
              orphanCount: report.total,
              missingTransactionIds: report.missingTransactionIds,
              recipientKey,
              claimToken: claim.token,
            }),
            'orphan alert',
          );
        }
      } catch (alertError) {
        increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'failed' });
        console.error('[CRON] Orphan audit alert delivery failed:', alertError.message);
        await persistOrphanAlertState(
          () => releaseOrphanAlertClaim({
            claimToken: claim.token,
            fingerprint,
            orphanCount: report.total,
            missingTransactionIds: report.missingTransactionIds,
          }),
          'failed alert claim release',
        );
        await persistOrphanAlertState(
          () => recordAuditRun({
            orphanCount: report.total,
            missingTransactionIds: report.missingTransactionIds,
          }),
          'failed alert',
        );
      }
    } else {
      increment('trenddrop_orphan_notification_audits_total', { source: 'cron', result: 'clean' });
      const state = await readOrphanAlertState();
      if (needsRecoveryNotice(state)) {
        let recoveryClaim;
        try {
          recoveryClaim = await claimOrphanRecovery();
        } catch (claimError) {
          increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'failed' });
          console.error('[CRON] Orphan recovery alert claim failed:', claimError.message);
          return report;
        }
        if (!recoveryClaim.claimed) {
          increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'suppressed' });
          console.log('[CRON] Orphan recovery alert suppressed: another worker owns delivery.');
          return report;
        }

        const previousIds = (state.missingTransactionIds || []).slice(0, 25).join(', ') || 'none recorded';
        const previousAt = state.lastAlertedAt
          ? new Date(state.lastAlertedAt).toISOString()
          : 'unknown';
        const text = [
          'The read-only orphan-notification audit is clean again.',
          `Previous alert reported ${state.orphanCount || 0} dangling notification(s).`,
          `Previously missing transaction ids: ${previousIds}`,
          `Previous alert time: ${previousAt}`,
        ].join('\n');
        try {
          const alert = await sendOperationalAlert({
            subject: '[TrendDrop][RECOVERY] Orphan notification audit is clean',
            text,
          });
          if (alert?.skipped) {
            console.warn('[CRON] Orphan recovery alert skipped: no alert email configuration.');
            increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'skipped' });
            await persistOrphanAlertState(
              () => releaseOrphanAlertClaim({ claimToken: recoveryClaim.token }),
              'skipped recovery claim release',
            );
            await persistOrphanAlertState(
              () => recordAuditRun({ orphanCount: 0, missingTransactionIds: [] }),
              'skipped recovery',
            );
          } else {
            increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'recovery' });
            setGauge('trenddrop_orphan_notification_alert_last_sent_timestamp', Math.floor(Date.now() / 1000), { source: 'cron' });
            setOrphanAuditGauges(0, { success: true });
            await persistOrphanAlertState(
              () => recordOrphanRecovery({ claimToken: recoveryClaim.token }),
              'recovery',
            );
          }
        } catch (alertError) {
          increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'failed' });
          console.error('[CRON] Orphan recovery alert delivery failed:', alertError.message);
          await persistOrphanAlertState(
            () => releaseOrphanAlertClaim({ claimToken: recoveryClaim.token }),
            'failed recovery claim release',
          );
        }
      } else {
        await persistOrphanAlertState(
          () => recordAuditRun({ orphanCount: 0, missingTransactionIds: [] }),
          'clean run',
        );
      }
    }
    return report;
  } catch (error) {
    increment('trenddrop_orphan_notification_audits_total', { source: 'cron', result: 'failed' });
    setGauge('trenddrop_orphan_notification_audit_last_run_timestamp', Math.floor(Date.now() / 1000), { source: 'cron' });
    console.error('[CRON] Orphan notification audit failed:', error.message);

    // A database outage can persist for hours. Do not page every daily run with
    // the identical failure; re-alert after the failure reminder window or when
    // the failure changes. If state is unreadable, fail open and alert.
    const failureFingerprint = fingerprintAuditFailure(error);
    const state = await readOrphanAlertState();
    if (isDuplicateAuditFailure(state, failureFingerprint)) {
      increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'suppressed' });
      console.log('[CRON] Orphan audit failure alert suppressed: identical failure is within the reminder window.');
      return null;
    }

    const text = [
      `The read-only orphan-notification audit failed at ${new Date().toISOString()}.`,
      `Error: ${error.message}`,
      'Orphan detection is degraded; investigate the database and audit immediately.',
      'Run: node scripts/audit-orphan-notifications.js --json',
    ].join('\n');
    try {
      const alert = await sendOperationalAlert({
        subject: '[TrendDrop][ALERT] Orphan notification audit failed',
        text,
      });
      if (alert?.skipped) {
        console.warn('[CRON] Orphan audit failure alert skipped: no alert email configuration.');
        increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'skipped' });
      } else {
        increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'sent' });
        setGauge('trenddrop_orphan_notification_alert_last_sent_timestamp', Math.floor(Date.now() / 1000), { source: 'cron' });
        await persistOrphanAlertState(
          () => recordAuditFailure({ failureFingerprint, error }),
          'audit failure alert',
        );
      }
    } catch (alertError) {
      increment('trenddrop_orphan_notification_alerts_total', { source: 'cron', result: 'failed' });
      console.error('[CRON] Orphan audit failure alert delivery failed:', alertError.message);
    }
    return null;
  }
}

// ──────────────────────────────────────────────
// JOB 7c: Retry auction hold releases that failed at the provider
// ──────────────────────────────────────────────
// Settlement releases every losing bid's card hold. When EasyPost/Stripe is
// briefly unavailable the hold stays `authorized` — the bidder's money is held
// until their bank drops it and nothing retries. This job frees those holds.
async function retryAuctionAuthorizationReleases(limit = 50) {
  let released = 0;
  try {
    // Walk the HOLDS, not the auctions. Selecting the newest `limit` closed
    // auctions meant a stuck hold on an older auction was never revisited once
    // enough newer auctions existed — the bidder's money stayed frozen forever
    // with the job reporting success.
    const holds = await AuctionBidAuthorization.find({ status: 'authorized' })
      .sort({ createdAt: 1 })
      .limit(limit);
    for (const hold of holds) {
      try {
        // Only a settled auction's losing holds may be released: an active
        // auction's leading bid must keep its authorization.
        const auction = await Auction.findById(hold.auction).select('status winner').lean();
        if (!auction || !['closed', 'cancelled'].includes(auction.status)) continue;
        if (auction.winner && String(auction.winner) === String(hold.bidder)) continue;
        await releaseAuthorization(hold.paymentIntentId);
        await AuctionBidAuthorization.updateOne(
          { _id: hold._id, status: 'authorized' },
          { $set: { status: 'released', releasedAt: new Date() } },
        );
        released += 1;
      } catch (error) {
        console.error(`[CRON] Auction hold ${hold._id} release retry failed:`, error.message);
      }
    }
  } catch (error) {
    console.error('[CRON] Auction hold release retry job failed:', error.message);
  }
  return released;
}

// ──────────────────────────────────────────────
// JOB 7d: Retry a winner's failed auction charge
// ──────────────────────────────────────────────
// A closed auction whose winner's card was declined used to stay pending
// forever: the listing was sold, every other hold was released, and no job ever
// came back for the money. This retries the winner's authorization with a
// back-off. The capture itself is idempotent (collectAuctionPayment refuses a
// transaction that is already paid).
async function retryFailedAuctionCharges(limit = 25) {
  let retried = 0;
  try {
    const { collectAuctionPayment } = require('../services/auctionPayment');
    const pending = await Transaction.find({
      auction: { $ne: null },
      status: 'pending',
      'paymentBreakdown.paymentIntentId': '',
    }).limit(limit);
    for (const txn of pending) {
      try {
        const auction = await Auction.findById(txn.auction);
        if (!auction || auction.status !== 'closed' || !auction.winner) continue;
        const retryAfter = auction.chargeRetriedAt
          ? new Date(auction.chargeRetriedAt).getTime() + 10 * 60 * 1000
          : 0;
        if (Date.now() < retryAfter) continue;
        const authorization = await AuctionBidAuthorization.findOne({
          auction: auction._id,
          bidder: auction.winner,
          status: 'authorized',
        }).sort({ createdAt: -1 });
        if (!authorization) continue;
        await collectAuctionPayment({
          auction,
          transaction: txn,
          paymentIntentId: authorization.paymentIntentId,
          shippingAddress: authorization.shippingAddress,
          buyerId: auction.winner,
        });
        await Auction.updateOne({ _id: auction._id }, { $set: { chargeRetriedAt: new Date() } });
        retried += 1;
      } catch (error) {
        console.error(`[CRON] Auction charge retry failed for ${txn._id}:`, error.message);
        await Auction.updateOne(
          { _id: txn.auction },
          { $set: { chargeRetriedAt: new Date() } },
        ).catch(() => {});
      }
    }
  } catch (error) {
    console.error('[CRON] Auction charge retry job failed:', error.message);
  }
  return retried;
}

// ──────────────────────────────────────────────
// JOB 13: Return settlement audit (daily, paging operations)
// ──────────────────────────────────────────────
// A return settlement claims each step before running it, which is what makes a
// retry safe. The cost is a blind spot: a worker that dies between the claim and
// the action leaves a claim every later attempt honours, so the order finishes
// as refunded while the listing was never restocked and the seller was never
// clawed back. Nothing else looks for that — the order is settled, so no order
// job will ever touch it again.
//
// The audit must not re-run the step (that is what double-applied it), so it is
// only able to REPORT. That is why it runs on a schedule with a page attached
// instead of waiting for someone to remember the script: an undelivered finding
// is a silent loss. `audit.checkedAt` is stamped per row, so a stall pages when
// it is discovered rather than every night; a failed delivery clears the stamp
// so the next run retries it.
async function auditReturnSettlements() {
  let report;
  try {
    report = await reconcileReturnSettlements({ apply: true });
  } catch (error) {
    console.error('[CRON] Return settlement audit failed:', error.message);
    try {
      await sendOperationalAlert({
        subject: '[TrendDrop][ALERT] Return settlement audit failed',
        text: [
          `The return-settlement audit failed at ${new Date().toISOString()}.`,
          `Error: ${error.message}`,
          'Claimed-but-unapplied return steps are NOT being detected until it runs again.',
          'Run: node scripts/reconcile-settlements.js',
        ].join('\n'),
      });
    } catch (alertError) {
      increment('trenddrop_return_settlement_alerts_total', { source: 'cron', result: 'failed' });
      console.error('[CRON] Return settlement audit failure alert failed:', alertError.message);
    }
    return null;
  }

  setGauge('trenddrop_return_settlement_stalls', report.stalled.length, { source: 'cron' });
  if (report.stalled.length === 0) {
    console.log(`[CRON] Return settlement audit clean (${report.scanned} checked).`);
    return report;
  }

  // Page once per stall. The queue keeps every unresolved row (so the admin
  // panel never loses it), but re-alerting nightly about rows already reported
  // is how a genuinely new stall gets scrolled past.
  const pageRows = Array.isArray(report.newlyStalled) ? report.newlyStalled : report.stalled;
  if (pageRows.length === 0) {
    console.log(`[CRON] Return settlement queue unchanged (${report.stalled.length} outstanding, already reported).`);
    return report;
  }

  const ids = pageRows.map((row) => row.transactionId);
  const detail = pageRows
    .slice(0, 25)
    .map((row) => `  ${row.transactionId} status=${row.status} steps=${row.steps.join(',')}`)
    .join('\n');
  const text = [
    `${pageRows.length} return settlement(s) claimed a step that was never applied`
      + ` (${report.stalled.length} outstanding in total).`,
    'The buyer was refunded, but the matching stock/ledger unwind may not have happened:',
    'each row needs a human check of inventory, seller balance and payout status.',
    detail,
    'Do NOT re-run the step blindly: a claimed step that did apply would be applied twice.',
    'Run: node scripts/reconcile-settlements.js   (audit only, no money moves)',
  ].join('\n');

  try {
    const alert = await sendOperationalAlert({
      subject: `[TrendDrop][ALERT] ${pageRows.length} return settlement step(s) claimed but never applied`,
      text,
    });
    if (alert?.skipped) {
      // No delivery path configured: keep the ids in the log so the finding is
      // not lost, and leave the rows stamped (re-alerting nightly with no
      // channel configured would only add noise).
      increment('trenddrop_return_settlement_alerts_total', { source: 'cron', result: 'skipped' });
      console.warn('[CRON] Return settlement alert skipped: no alert delivery configured. Affected:', ids.join(','));
    } else {
      increment('trenddrop_return_settlement_alerts_total', { source: 'cron', result: 'sent' });
    }
    // Delivered (or deliberately skipped because no channel exists): these rows
    // must not page again. They stay in the queue; only paging is stamped.
    await Transaction.updateMany(
      { _id: { $in: ids } },
      { $set: { 'returnSettlement.audit.reportedAt': new Date() } },
    ).catch((stampError) => console.error('[CRON] Could not stamp reported return settlements:', stampError.message));
  } catch (error) {
    increment('trenddrop_return_settlement_alerts_total', { source: 'cron', result: 'failed' });
    console.error('[CRON] Return settlement alert delivery failed:', error.message);
    // The finding was not delivered, so hand it back to the next run instead of
    // letting the stamp make a silent loss look reviewed.
    await Transaction.updateMany(
      { _id: { $in: ids }, 'returnSettlement.audit.verdict': 'stalled' },
      { $set: { 'returnSettlement.audit.checkedAt': null } },
    ).catch((resetError) => console.error('[CRON] Could not re-queue stalled return settlements:', resetError.message));
  }
  return report;
}

// ──────────────────────────────────────────────
// Initialize all cron jobs
// ──────────────────────────────────────────────
function initCronJobs() {
  // Don't run cron jobs in test environment
  if (process.env.NODE_ENV === 'test') {
    console.log('[CRON] Skipped (test mode)');
    return;
  }

  // Job 1: Expire listings every 6 hours
  // '0 */6 * * *' = at minute 0 of every 6th hour
  cron.schedule('0 */6 * * *', () => {
    expireListings();
  });
  console.log('[CRON] Listing auto-expiration scheduled (every 6 hours)');

  // Job 2: Auto-process orders every hour
  // '0 * * * *' = at minute 0 of every hour
  cron.schedule('0 * * * *', () => {
    autoProcessOrders();
  });
  console.log('[CRON] Order auto-processing scheduled (every hour)');

  // Retry failed postage refunds every hour, staggered from order processing.
  cron.schedule('15 * * * *', () => {
    retryPendingLabelRefunds();
  });
  console.log('[CRON] Postage refund retry scheduled (every hour)');

  // Job 3: Release reserves daily at 2:00 AM
  // '0 2 * * *' = at 2:00 AM every day
  cron.schedule('0 2 * * *', () => {
    releaseReserves();
  });
  console.log('[CRON] Reserve release scheduled (daily at 2:00 AM)');

  // Job 4: Clean expired tokens daily at 3:00 AM
  // '0 3 * * *' = at 3:00 AM every day
  cron.schedule('0 3 * * *', () => {
    cleanExpiredTokens();
  });
  console.log('[CRON] Token cleanup scheduled (daily at 3:00 AM)');

  // Job 5: Auto-process returns every hour
  // '30 * * * *' = at minute 30 of every hour (staggered from Job 2)
  cron.schedule('30 * * * *', () => {
    autoProcessReturns();
  });
  console.log('[CRON] Return auto-processing scheduled (every hour)');

  // Job 6: Auto-activate scheduled auctions every minute
  // '* * * * *' = every minute
  cron.schedule('* * * * *', () => {
    activateAuctions();
  });
  console.log('[CRON] Auction auto-activation scheduled (every minute)');

  // Job 7: Auto-close expired auctions every minute
  // '* * * * *' = every minute
  cron.schedule('* * * * *', () => {
    closeAuctions();
  });

  // Job 7b: Settle closed auctions every minute — picks the winner, creates the
  // paid order and captures the authorized card automatically.
  cron.schedule('* * * * *', () => {
    settleClosedAuctions();
  });
  console.log('[CRON] Auction auto-settlement scheduled (every minute)');
  console.log('[CRON] Auction auto-close scheduled (every minute)');

  // Job 7c/7d: Retry failed auction hold releases and winner charges.
  cron.schedule('*/5 * * * *', () => {
    retryAuctionAuthorizationReleases();
    retryFailedAuctionCharges();
  });
  console.log('[CRON] Auction hold/charge retries scheduled (every 5 minutes)');

  // Job 8: Auto-expire offers every 30 minutes
  // '*/30 * * * *' = every 30 minutes
  cron.schedule('*/30 * * * *', () => {
    expireOffers();
  });
  console.log('[CRON] Offer auto-expiration scheduled (every 30 minutes)');

  // Job 9: Auto-expire shop boosts daily at 4:00 AM
  // '0 4 * * *' = at 4:00 AM every day
  cron.schedule('0 4 * * *', () => {
    expireShopBoosts();
  });
  console.log('[CRON] Shop boost auto-expiration scheduled (daily at 4:00 AM)');

  // Job 10: Release seller funds withheld by a settlement hold daily at 2:30 AM
  // '30 2 * * *' = at 2:30 AM every day (after the reserve release at 2:00)
  cron.schedule('30 2 * * *', () => {
    releaseHeldSettlements();
  });
  console.log('[CRON] Held settlement release scheduled (daily at 2:30 AM)');

  // Job 11: Read-only orphan notification audit daily at 5:00 AM
  cron.schedule('0 5 * * *', () => {
    auditNotificationIntegrity();
  });
  console.log('[CRON] Orphan notification audit scheduled (daily at 5:00 AM)');

  // Job 12: Reconcile outbound carrier tracking daily at 1:15 AM. The EasyPost
  // webhook is the fast path; this is the guarantee that every active order is
  // re-checked even when an event is missed, rejected or never delivered.
  cron.schedule('15 1 * * *', async () => {
    try {
      const summary = await syncOutboundTracking();
      console.log('[CRON] Outbound tracking reconciliation:', JSON.stringify(summary));
    } catch (error) {
      console.error('[CRON] Outbound tracking reconciliation failed:', error.message);
    }
  });
  console.log('[CRON] Outbound tracking reconciliation scheduled (daily at 1:15 AM)');

  // Job 13: Return settlement audit daily at 3:45 AM. Staggered between the
  // token cleanup (3:00) and the shop-boost expiry (4:00) so the money jobs
  // never contend for the same window.
  cron.schedule('45 3 * * *', () => {
    auditReturnSettlements();
  });
  console.log('[CRON] Return settlement audit scheduled (daily at 3:45 AM)');
}

module.exports = {
  initCronJobs,
  expireListings,
  autoCancelUnshippedOrders,
  retryPendingLabelRefunds,
  autoProcessOrders,
  autoProcessReturns,
  autoProcessReturnTracking,
  settleDeliveredReturn,
  releaseReserves,
  releaseHeldSettlements,
  cleanExpiredTokens,
  activateAuctions,
  closeAuctions,
  settleClosedAuctions,
  retryAuctionAuthorizationReleases,
  retryFailedAuctionCharges,
  expireOffers,
  expireShopBoosts,
  auditNotificationIntegrity,
  auditReturnSettlements,
};
