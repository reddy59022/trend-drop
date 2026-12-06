const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Payout = require('../models/Payout');
const Return = require('../models/Return');
const {
  verifyStripeWebhookEvent,
  isWebhookSignatureRequired,
  getWebhookSecret,
} = require('../config/payments');
const { clawbackSellerEarnings, reverseEscrowHold, sellerSaleTotal, settleLostChargeback } = require('../utils/balances');
const { allocateAcrossVendors } = require('../services/vendorPayouts');
const { reversePurchasePoints } = require('../services/loyaltyAwards');
const { increment } = require('../utils/metrics');
const restoreListingInventory = require('../utils/restoreListingInventory');
const { syncOrderFromTransaction } = require('./orderLifecycle');
const { handleBuyerIssue } = require('../utils/sellerProbation');
const { restoreTransactionCredit } = require('../utils/accountCredit');
const { currencies } = require('../config/currencies');

// Stripe can deliver the intent as an id OR as an expanded object
// (`payment_intent: { id: … }`). Casting the object into a String path threw a
// CastError, so the event answered 500 on every retry while the local ledger
// stayed paid. Both shapes are reduced to the id here.
const intentIdOf = (value) => {
  if (typeof value === 'string') return value.trim() || null;
  if (value && typeof value === 'object' && typeof value.id === 'string') return value.id.trim() || null;
  return null;
};

// Transactions created by older checkout paths stored the provider intent only
// in paymentBreakdown.paymentIntentId. Webhook reconciliation must support both
// representations or provider refunds/disputes can be acknowledged while the
// local ledger remains paid. An unresolvable id matches NOTHING (never the
// first document in the collection).
const paymentIntentMatch = (paymentIntentId) => {
  const intentId = intentIdOf(paymentIntentId);
  if (!intentId) return { _id: { $in: [] } };
  return {
    $or: [
      { stripePaymentIntentId: intentId },
      { 'paymentBreakdown.paymentIntentId': intentId },
    ],
  };
};

// Apply a TERMINAL dispute outcome (won/lost) exactly once.
//
// Stripe's real lifecycle resolves a dispute through `charge.dispute.closed`
// carrying the final status (won/lost); an `updated` event with that terminal
// status is not guaranteed (the observed sequence is created → updated
// (under_review) → funds_reinstated → closed(won)). Both handlers therefore
// share this settlement, and the atomic status claim makes retries, replays and
// a closed-after-updated delivery all no-ops after the first.
//
// LEDGER: the sale's earnings are credited when the order is placed and are
// only reversed when the chargeback is LOST. A won dispute leaves the sale
// standing, so crediting the seller here would pay them twice for the same
// sale — opening a dispute never debits them.
//
// ORDER: a lost chargeback reverses the sale exactly like a provider refund, so
// the consolidated order must leave "confirmed" too. The shared order sync is
// idempotent (it only accumulates the refund while the item is still on the
// order), which lets a replay heal an order left stale by a crash.
const IN_PROGRESS_RETURN_STATUSES = [
  'pending', 'approved', 'shipped', 'in_transit', 'out_for_delivery',
  'delivered', 'received', 'disputed',
];

/** Close any live return for a transaction the buyer has charged back. */
async function closeReturnsForLostChargeback(transaction, refundAmountOverride = null) {
  if (!transaction?._id) return;
  const refundAmount = refundAmountOverride
    ?? transaction.paymentBreakdown?.totalPaid
    ?? transaction.itemPrice
    ?? 0;
  await Return.updateMany(
    { transaction: transaction._id, status: { $in: IN_PROGRESS_RETURN_STATUSES } },
    {
      $set: {
        status: 'refunded',
        refundAmount,
        closedByChargeback: true,
        chargebackClosedAt: new Date(),
      },
    },
  );
}

/** Stripe's dispute fee, in major units, from the dispute's balance transactions. */
function disputeFeeFrom(dispute) {
  const balanceTransactions = Array.isArray(dispute?.balance_transactions) ? dispute.balance_transactions : [];
  const feeMinor = balanceTransactions.reduce((sum, bt) => {
    const fee = Number(bt?.fee);
    return Number.isFinite(fee) && fee > 0 ? sum + fee : sum;
  }, 0);
  const currency = String(
    balanceTransactions.find((bt) => Number(bt?.fee) > 0)?.currency
    || dispute?.currency
    || 'usd',
  ).toUpperCase();
  // Minor units are not always hundredths: a ¥150000 dispute fee was booked as
  // ¥1500 on a zero-decimal currency.
  const decimals = currencies[currency]?.decimals ?? 2;
  return { amount: Math.round(feeMinor) / (10 ** decimals), currency };
}

/**
 * Keep the highest fee evidence seen for a dispute. Stripe assesses the fee in
 * the same balance transaction that creates the dispute (the real test-mode
 * payload already carries it in `charge.dispute.created`), and it is NOT
 * returned when the dispute is won. Later events may omit the balance
 * transactions, so a positive recorded fee must never be overwritten by 0.
 */
function effectiveDisputeFee(transaction, dispute) {
  const eventFee = disputeFeeFrom(dispute);
  const recordedAmount = Number(transaction.disputeInfo?.feeAmount) || 0;
  if (recordedAmount > eventFee.amount) {
    return { amount: recordedAmount, currency: transaction.disputeInfo?.feeCurrency || eventFee.currency };
  }
  return eventFee;
}

/** Persist a newly observed dispute fee without ever lowering an existing one. */
async function recordDisputeFee(transaction, dispute) {
  if (!transaction?._id) return false;
  const fee = effectiveDisputeFee(transaction, dispute);
  if (!(fee.amount > 0)) return false;
  const currentAmount = Number(transaction.disputeInfo?.feeAmount) || 0;
  const currentCurrency = transaction.disputeInfo?.feeCurrency || '';
  if (currentAmount === fee.amount && currentCurrency === fee.currency) return false;

  const result = await Transaction.updateOne(
    {
      _id: transaction._id,
      $or: [
        { 'disputeInfo.feeAmount': { $exists: false } },
        { 'disputeInfo.feeAmount': null },
        { 'disputeInfo.feeAmount': { $lt: fee.amount } },
        { 'disputeInfo.feeCurrency': { $in: ['', null] } },
      ],
    },
    { $set: { 'disputeInfo.feeAmount': fee.amount, 'disputeInfo.feeCurrency': fee.currency } },
  );
  return result.modifiedCount > 0;
}

async function syncOrderForLostChargeback(transaction) {
  if (!transaction) return;
  await syncOrderFromTransaction(
    transaction,
    'refunded',
    transaction.paymentBreakdown?.totalPaid || transaction.itemPrice || 0,
  );
}

/**
 * Inputs for the lost settlement. New claims persist these atomically with the
 * status, so a replay after a crash uses exactly what the first delivery saw;
 * historical rows fall back to the transaction's own data.
 */
function lostSettlementContext(transaction) {
  const settlement = transaction.disputeInfo?.lostSettlement || {};
  const recordedEarnings = settlement.earnings !== undefined && settlement.earnings !== null
    && Number.isFinite(Number(settlement.earnings));
  const earnings = recordedEarnings
    ? Number(settlement.earnings)
    : sellerSaleTotal(transaction.paymentBreakdown);
  const released = typeof settlement.released === 'boolean'
    ? settlement.released
    : (transaction.disputeInfo?.wasReleased === true
      || transaction.status === 'completed'
      || transaction.payout?.status === 'completed');
  const refundAmount = settlement.refundAmount !== undefined && settlement.refundAmount !== null
    ? Number(settlement.refundAmount)
    : (transaction.paymentBreakdown?.totalPaid || transaction.itemPrice || 0);
  return { earnings, released, refundAmount };
}

/**
 * Complete every side effect of a LOST chargeback, idempotently.
 *
 * This runs both on the delivery that wins the status claim and on every
 * replay after it. The status claim, fee write, ledger debit, stat reversal,
 * return closure and order sync are separate documents/steps, so a crash can
 * land between any of them; Stripe's retry must finish the rest without
 * applying anything twice. The ledger/stats/notification step is guarded by a
 * marker written in the same atomic update as the money, and every other step
 * is a natural no-op on repeat.
 */
async function completeLostChargeback(transaction, dispute) {
  if (!transaction?._id) return;
  const disputeFee = disputeFeeFrom(dispute);
  const { earnings, released, refundAmount } = lostSettlementContext(transaction);
  // Rows settled BEFORE the settlement marker/inputs existed have neither
  // `lostSettlement` nor a `balance.chargebackSettlements` entry, yet their
  // seller debit, stat reversal and notification already ran. A replay cannot
  // distinguish them from a crash-before-effects row, and guessing wrong in
  // the debit direction charges the seller twice. Absence of the persisted
  // settlement inputs therefore means "already settled": heal the idempotent
  // non-money effects below, but never move the seller's money again. New
  // claims always write `lostSettlement` atomically with the status, so their
  // crash recovery is unaffected.
  const lostSettlement = transaction.disputeInfo?.lostSettlement;
  const hasSettlementRecord = lostSettlement != null
    && (lostSettlement.earnings !== undefined || lostSettlement.released !== undefined);

  // Normally written with the status claim. Heal rows whose claim predates the
  // fee field (or a crash between an older claim and this write).
  if (disputeFee.amount > 0 && !(Number(transaction.disputeInfo?.feeAmount) > 0)) {
    await Transaction.updateOne(
      { _id: transaction._id },
      { $set: { 'disputeInfo.feeAmount': disputeFee.amount, 'disputeInfo.feeCurrency': disputeFee.currency } },
    );
  }

  // Released sales drain available first (then pending, which may go negative);
  // escrowed sales only touch pending. Stats reverse only for a released sale,
  // because only then was it counted. Atomic and exactly-once via the marker.
  if (hasSettlementRecord && (earnings > 0 || released)) {
    // A vendor sale was paid to more than one seller. Debit every recorded
    // share, not just the primary: otherwise a lost chargeback still leaves the
    // co-vendor holding money the platform had to return to the buyer.
    for (const share of allocateAcrossVendors(transaction, earnings)) {
      if (share.amount <= 0) continue;
      await settleLostChargeback({
        sellerId: share.seller,
        transactionId: transaction._id,
        amount: share.amount,
        released,
        notification: earnings > 0
          ? {
              type: 'dispute',
              from: transaction.buyer,
              listing: transaction.listing,
              transaction: transaction._id,
              message: share.isPrimary
                ? 'Chargeback lost. The sale amount has been deducted from your balance.'
                : 'Chargeback lost on a vendor sale. Your share has been deducted from your balance.',
            }
          : null,
      });
    }
  }

  // Cashback follows the sale: a charged-back purchase cannot keep its points.
  await reversePurchasePoints(transaction).catch((e) => console.error('Loyalty reversal failed:', e.message));

  await closeReturnsForLostChargeback(transaction, refundAmount);

  // A pending/completed payout for a lost sale must not keep showing as owed
  // or paid on the seller dashboard.
  await Payout.updateMany(
    { transaction: transaction._id, status: { $ne: 'refunded' } },
    {
      $set: {
        status: 'refunded',
        refundedAt: new Date(),
        'vendorSplits.$[].status': 'refunded',
      },
    },
  );
  if (transaction.escrow && ['active', 'disputed'].includes(transaction.escrow.status)) {
    await Transaction.updateOne(
      { _id: transaction._id },
      { $set: { 'escrow.status': 'resolved', 'escrow.resolution': 'chargeback_lost', 'escrow.resolvedAt': new Date() } },
    );
  }
  await syncOrderForLostChargeback(transaction);
}

/**
 * Find the sale a dispute belongs to.
 *
 * The dispute id is only known once `charge.dispute.created` has been handled.
 * If that delivery was missed (the app was down, or the endpoint was briefly
 * failing) a later terminal event was looked up by dispute id alone, found
 * nothing, and was acknowledged — leaving the lost chargeback un-reversed while
 * the buyer's money had already been taken. The provider intent recorded on the
 * transaction is the durable link, so fall back to it and remember the dispute
 * on the sale for the events that follow.
 */
async function findDisputeTransaction(dispute) {
  if (!dispute || typeof dispute !== 'object') return null;
  if (dispute.id) {
    const byDispute = await Transaction.findOne({ 'disputeInfo.stripeDisputeId': dispute.id });
    if (byDispute) return byDispute;
  }
  const intentId = intentIdOf(dispute.payment_intent);
  if (!intentId) return null;
  const byIntent = await Transaction.findOne(paymentIntentMatch(intentId));
  if (!byIntent) return null;
  await Transaction.updateOne(
    { _id: byIntent._id, 'disputeInfo.stripeDisputeId': { $ne: dispute.id } },
    {
      $set: {
        'disputeInfo.stripeDisputeId': dispute.id,
        'disputeInfo.openedAt': byIntent.disputeInfo?.openedAt || new Date(),
      },
    },
  );
  return byIntent;
}

async function settleDisputeOutcome(transaction, dispute) {
  if (!transaction || !['won', 'lost'].includes(dispute.status)) return false;
  const nextStatus = dispute.status === 'won' ? 'chargeback_won' : 'chargeback_lost';
  // A dispute opened before completion may later be lost after the order
  // completed. Conversely, `charge.dispute.created` overwrites the status with
  // chargeback_open, so by the time the dispute is lost the status alone no
  // longer proves the sale was completed. Persisted-at-open wins; otherwise
  // fall back to the current status/payout.
  const wasReleased = transaction.disputeInfo?.wasReleased === true
    || transaction.status === 'completed'
    || transaction.payout?.status === 'completed';
  const disputeFee = effectiveDisputeFee(transaction, dispute);
  const refundAmount = transaction.paymentBreakdown?.totalPaid || transaction.itemPrice || 0;
  const earnings = sellerSaleTotal(transaction.paymentBreakdown);
  const claimed = await Transaction.findOneAndUpdate(
    {
      _id: transaction._id,
      status: { $nin: ['chargeback_won', 'chargeback_lost', 'refunded'] },
    },
    {
      $set: {
        status: nextStatus,
        'disputeInfo.status': dispute.status,
        // The fee is a creation-time platform expense and stays booked even
        // when the dispute is won; real Stripe evidence shows no fee reversal.
        'disputeInfo.feeAmount': disputeFee.amount,
        'disputeInfo.feeCurrency': disputeFee.currency,
        ...(dispute.status === 'lost'
          ? {
              'payout.status': 'refunded',
              'disputeInfo.wasReleased': wasReleased,
              'disputeInfo.lostSettlement': { earnings, released: wasReleased, refundAmount },
            }
          : {}),
      },
    },
    { new: true },
  );
  if (!claimed) {
    // Already terminal. A lost chargeback may still need its fee, ledger,
    // stats, return and order healed after a crash following the status claim;
    // every step is idempotent, so replaying the whole settlement is safe.
    const current = await Transaction.findById(transaction._id).lean();
    if (dispute.status === 'lost' && current?.status === 'chargeback_lost') {
      await completeLostChargeback(current, dispute);
    } else if (dispute.status === 'won' && current?.status === 'chargeback_won') {
      // Heal a won dispute resolved before creation-time fee recording existed.
      await recordDisputeFee(current, dispute);
    }
    return false;
  }

  if (dispute.status === 'lost') {
    await completeLostChargeback(claimed, dispute);
  } else {
    await User.updateOne(
      { _id: claimed.seller },
      {
        $push: {
          notifications: {
            $each: [{
              type: 'dispute',
              from: claimed.buyer,
              listing: claimed.listing,
              transaction: claimed._id,
              message: 'Chargeback resolved in your favor. The sale stands.',
            }],
            $position: 0,
          },
        },
      },
    );
  }
  return true;
}

// Stripe webhook endpoint - handles chargeback events
router.post('/', express.raw({ type: 'application/json' }), async (req, res) => {
  // Declared OUTSIDE the try: `let` is block-scoped, so the catch block could
  // not read the verified event and threw a ReferenceError of its own — the
  // request never answered, so Stripe never saw the 5xx it retries on.
  let event = null;
  try {
    const sig = req.headers['stripe-signature'];
    
    if (!process.env.STRIPE_SECRET_KEY) {
      console.error('Stripe not configured - webhook disabled');
      return res.status(400).send('Webhook Error: Stripe not configured');
    }
    
    const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

    // Fail-closed signature verification (see config/payments.js). A missing
    // signing secret is an infrastructure problem, so we answer 500 (Stripe
    // will retry once it's fixed); an invalid/missing signature on a request
    // with a configured secret is that request's problem → 400.
    if (isWebhookSignatureRequired() && !getWebhookSecret()) {
      console.error(
        '[WEBHOOK] STRIPE_WEBHOOK_SECRET is not configured — refusing to process events. ' +
        'Set the webhook signing secret (whsec_…) from the Stripe dashboard.'
      );
      return res.status(500).send('Webhook Error: Webhook signing secret not configured');
    }

    const verification = verifyStripeWebhookEvent(stripe, req.body, sig);
    if (!verification.verified) {
      increment('trenddrop_webhook_events_total', { event_type: 'unknown', result: 'rejected' });
      console.error('Webhook signature verification failed:', verification.reason);
      return res.status(400).send(`Webhook Error: ${verification.reason}`);
    }
    event = verification.event;
    increment('trenddrop_webhook_events_total', { event_type: event.type, result: 'received' });

    // Every handler below reads `event.data.object`. A malformed (or truncated)
    // delivery used to throw a TypeError that became a 500, so the provider
    // retried an event that could never succeed. Acknowledge it instead.
    const eventObject = event?.data?.object;
    if (!eventObject || typeof eventObject !== 'object') {
      console.error(`[WEBHOOK] ${event?.type || 'unknown'} arrived without data.object — acknowledged and ignored`);
      return res.json({ received: true, ignored: true });
    }

    // Handle chargeback events
    switch (event.type) {
      case 'charge.dispute.created': {
        const dispute = event.data.object;
        const paymentIntentId = dispute.payment_intent;
        
        console.log(`[WEBHOOK] charge.dispute.created for payment_intent=${paymentIntentId}`);
        
        // Find the transaction by payment intent
        const transaction = await Transaction.findOne(paymentIntentMatch(paymentIntentId));
        
        console.log(`[WEBHOOK] found transaction:`, transaction ? transaction._id : 'NOT FOUND');
        
        if (transaction) {
          // A late/replayed `created` event must never reopen a dispute that
          // already reached a terminal resolution. Doing so reset the status
          // to chargeback_open, which let a subsequent (also replayed) `won`
          // event credit the seller a second time.
          const sameDispute = transaction.disputeInfo?.stripeDisputeId === dispute.id;
          const alreadyResolved = sameDispute &&
            (['chargeback_won', 'chargeback_lost'].includes(transaction.status) ||
              ['won', 'lost'].includes(transaction.disputeInfo?.status));
          if (alreadyResolved) {
            increment('trenddrop_webhook_retries_total', { event_type: 'charge.dispute.created' });
            break;
          }

          // A sale that was already refunded or unwound has no earnings left to
          // claw back. Opening the dispute on it flipped the order to
          // chargeback_open, so losing that dispute debited the seller a second
          // time for the same sale (and revived a cancelled order).
          const alreadyUnwound = transaction.status === 'refunded'
            || ['cancelled', 'cancelled_by_buyer', 'cancelled_by_seller', 'auto_cancelled',
              'chargeback_won', 'chargeback_lost'].includes(transaction.status)
            || Boolean(transaction.cancellation?.cancelledAt);
          if (alreadyUnwound) {
            increment('trenddrop_webhook_retries_total', { event_type: 'charge.dispute.created' });
            break;
          }

          // IDEMPOTENCY: Stripe can re-deliver the same event. Only open the
          // dispute (and notify the seller) when this is a NEW dispute — a
          // duplicate delivery must not push duplicate notifications or reset
          // evidence deadlines that may already have been updated.
          const isNewDispute = !transaction.disputeInfo ||
            transaction.disputeInfo.stripeDisputeId !== dispute.id ||
            transaction.status !== 'chargeback_open';
          // Capture release state BEFORE overwriting status: once this write
          // lands there is no way to tell a completed sale from an escrowed
          // one. The lost settlement uses this to claw back available funds.
          const wasReleased = transaction.disputeInfo?.wasReleased === true
            || transaction.status === 'completed'
            || transaction.payout?.status === 'completed';
          // Stripe charges the dispute fee when the dispute is created and
          // keeps it even if the dispute is won. Record it here, on the created
          // event, instead of waiting for a loss that may never happen.
          const disputeFee = sameDispute
            ? effectiveDisputeFee(transaction, dispute)
            : disputeFeeFrom(dispute);
          transaction.status = 'chargeback_open';
          transaction.disputeInfo = {
            stripeDisputeId: dispute.id,
            reason: dispute.reason,
            status: dispute.status,
            openedAt: transaction.disputeInfo?.openedAt || new Date(),
            evidenceDueBy: dispute.evidence_details?.due_by ? new Date(dispute.evidence_details.due_by * 1000) : null,
            wasReleased,
            feeAmount: disputeFee.amount,
            feeCurrency: disputeFee.currency,
          };
          await transaction.save();
          
          // Notify seller about the chargeback
          if (isNewDispute) {
            const seller = await User.findById(transaction.seller);
            if (seller) {
              seller.notifications.unshift({
                type: 'dispute',
                from: transaction.buyer,
                listing: transaction.listing,
                transaction: transaction._id,
                message: `A chargeback has been filed for your sale. Please provide evidence.`,
              });
              await seller.save();
            }

            // A buyer chargeback on a new seller's early order is a probation
            // issue; it is recorded once per dispute (isNewDispute), so Stripe
            // redeliveries cannot duplicate the evidence.
            await handleBuyerIssue({
              sellerId: transaction.seller,
              issueType: 'chargeback',
              orderId: transaction._id,
              buyerId: transaction.buyer,
              detail: dispute.reason || 'Card chargeback',
            });
          } else {
            increment('trenddrop_webhook_retries_total', { event_type: 'charge.dispute.created' });
          }
        }
        break;
      }

      case 'charge.dispute.updated': {
        const dispute = event.data.object;
        
        console.log(`[WEBHOOK] charge.dispute.updated dispute=${dispute.id} status=${dispute.status} payment_intent=${dispute.payment_intent}`);
        
        // Find the sale by dispute id, falling back to the provider intent
        // when the creation event never arrived.
        const transaction = await findDisputeTransaction(dispute);
        
        console.log(`[WEBHOOK] found transaction:`, transaction ? transaction._id : 'NOT FOUND');
        
        if (transaction) {
          // Any lifecycle event may carry the fee balance transaction; persist
          // it before the terminal/settlement branches so a missed created
          // event still books the creation-time expense.
          await recordDisputeFee(transaction, dispute);
          // Ignore an out-of-order terminal update from the same dispute. A
          // replayed `lost` after `won` (or vice versa) must not move money a
          // second time; Stripe's terminal dispute result does not flip back.
          const sameDispute = transaction.disputeInfo?.stripeDisputeId === dispute.id;
          const priorStatus = transaction.disputeInfo?.status;
          const priorTerminal = ['won', 'lost'].includes(priorStatus) ||
            ['chargeback_won', 'chargeback_lost'].includes(transaction.status);
          if (sameDispute && priorTerminal && priorStatus !== dispute.status) {
            increment('trenddrop_webhook_retries_total', { event_type: 'charge.dispute.updated' });
            break;
          }

          if (['won', 'lost'].includes(dispute.status)) {
            const settled = await settleDisputeOutcome(transaction, dispute);
            if (!settled) {
              increment('trenddrop_webhook_retries_total', { event_type: 'charge.dispute.updated' });
            }
          } else {
            // Progress update only (needs_response / under_review). Atomic so a
            // stale transaction document can never roll back a terminal status
            // applied by a concurrent closed event.
            await Transaction.updateOne(
              { _id: transaction._id },
              { $set: { 'disputeInfo.status': dispute.status } },
            );
          }
        }
        break;
      }

      case 'charge.dispute.closed': {
        const dispute = event.data.object;
        
        console.log(`Chargeback closed: ${dispute.id} status=${dispute.status}`);
        
        const transaction = await findDisputeTransaction(dispute);
        
        if (transaction) {
          // Stripe's real resolution path ends here: the closed event carries
          // the final won/lost outcome, so the ledger and order status must be
          // settled from it too (idempotent with any earlier updated event).
          if (['won', 'lost'].includes(dispute.status)) {
            const settled = await settleDisputeOutcome(transaction, dispute);
            if (!settled) {
              increment('trenddrop_webhook_retries_total', { event_type: 'charge.dispute.closed' });
            }
          } else {
            await Transaction.updateOne(
              { _id: transaction._id },
              { $set: { 'disputeInfo.status': dispute.status } },
            );
          }
          await Transaction.updateOne(
            { _id: transaction._id },
            { $set: { 'disputeInfo.closedAt': transaction.disputeInfo?.closedAt || new Date() } },
          );
        }
        break;
      }

      case 'payment_intent.succeeded': {
        const paymentIntent = event.data.object;
        // Only events created by OUR payment intents carry transactionId; a
        // missing/malformed id must not turn into a CastError (500 → Stripe
        // retries forever). Signature is already verified, but metadata is
        // still untrusted input — validate before touching the DB.
        const txId = paymentIntent.metadata?.transactionId;
        let transaction = null;
        if (txId && mongoose.isValidObjectId(txId)) {
          // Prefer the authenticated transaction binding when present.
          transaction = await Transaction.findOne({ _id: txId, status: 'paid' });
        }
        // Older checkout paths did not include transactionId metadata, but did
        // persist the intent in paymentBreakdown.paymentIntentId. Reconcile by
        // provider ID as a safe fallback rather than silently acknowledging the
        // event with an unlinked paid transaction.
        if (!transaction && paymentIntent.id) {
          transaction = await Transaction.findOne({
            ...paymentIntentMatch(paymentIntent.id),
            status: 'paid',
          });
        }
        if (transaction) {
          // Atomic and idempotent: saving the whole document threw VersionError
          // whenever anything else touched the order (shipment sync, payout, an
          // order update), so a valid `succeeded` event answered 500 and Stripe
          // retried it forever.
          await Transaction.updateOne(
            { _id: transaction._id },
            { $set: { stripePaymentIntentId: paymentIntent.id } },
          );
        }
        break;
      }

      case 'charge.refunded': {
        const charge = event.data.object;
        let transaction = await Transaction.findOne(paymentIntentMatch(charge.payment_intent));

        // Internal cancellation/auto-cancel already refunded the buyer,
        // clawed back the seller ledger, and restored inventory. The Stripe
        // `charge.refunded` event follows that refund; treating it as a new
        // refund restores stock twice and debits unrelated seller funds.
        const alreadyUnwound = Boolean(transaction && (
          (transaction.cancellation?.cancelledAt || transaction.cancellation?.cancelledBy) ||
          transaction.status === 'refunded' ||
          ['cancelled_by_buyer', 'cancelled_by_seller', 'auto_cancelled'].includes(transaction.status) ||
          transaction.payout?.status === 'refunded'
        ));
        if (alreadyUnwound) {
          // The transaction was already unwound by an internal path, but the
          // consolidated Order may not have been synced (a crash between the
          // claim and the order save, or a legacy row). Re-syncing is
          // idempotent, so a provider retry heals the order without moving any
          // money a second time.
          if (transaction) {
            await syncOrderFromTransaction(
              transaction,
              'refunded',
              transaction.cancellation?.refundAmount
                || transaction.paymentBreakdown?.totalPaid
                || transaction.itemPrice
                || 0,
            );
          }
          increment('trenddrop_webhook_retries_total', { event_type: 'charge.refunded' });
          break;
        }

        if (transaction && transaction.status !== 'refunded') {
          const wasReleased = transaction.status === 'completed'
            || transaction.payout?.status === 'completed';
          // Claim the reconciliation atomically before touching balances or
          // inventory. Stripe retries can arrive concurrently; a read-then-
          // save status check lets both deliveries reverse the same sale.
          const claimed = await Transaction.findOneAndUpdate(
            { _id: transaction._id, status: { $ne: 'refunded' } },
            { $set: { status: 'refunded', 'payout.status': 'refunded' } },
            { new: true }
          );
          if (!claimed) {
            increment('trenddrop_webhook_retries_total', { event_type: 'charge.refunded' });
            break;
          }
          transaction = claimed;
          // REVENUE INTEGRITY (round 25): a refund issued outside the platform
          // (Stripe dashboard, manual support action) previously only flipped
          // the status — the seller kept their earnings, the listing stayed
          // sold, and the platform ate the full refund. Apply the same
          // accounting the internal refund paths do, idempotently (the status
          // gate above makes replays a no-op).
          transaction.status = 'refunded';
          if (transaction.payout) transaction.payout.status = 'refunded';
          if (!transaction.cancellation) {
            transaction.cancellation = {
              cancelledBy: 'system',
              reason: 'Charge refunded at payment provider',
              cancelledAt: new Date(),
              refundAmount: transaction.paymentBreakdown?.totalPaid || transaction.itemPrice || 0,
            };
          }
          await transaction.save();

          // The separate payout ledger is what the seller dashboard reads.
          // Flip it and every embedded vendor share so a provider-issued refund
          // cannot keep showing the sale as completed/paid.
          await Payout.updateMany(
            { transaction: transaction._id, status: { $ne: 'refunded' } },
            {
              $set: {
                status: 'refunded',
                refundedAt: new Date(),
                'vendorSplits.$[].status': 'refunded',
              },
            },
          ).catch((e) => console.error('Provider refund payout sync failed:', e.message));

          // Keep the consolidated Order in sync: the buyer's order must not
          // stay "confirmed" after the payment provider refunded its item.
          await syncOrderFromTransaction(
            transaction,
            'refunded',
            transaction.cancellation?.refundAmount
              || transaction.paymentBreakdown?.totalPaid
              || transaction.itemPrice
              || 0,
          );

          const sellerEarnings = sellerSaleTotal(transaction.paymentBreakdown);
          // Full-refund detection in the PROVIDER's own units. Dividing minor
          // units by 100 assumed a 2-decimal currency, so a fully refunded
          // zero-decimal sale (JPY/KRW/…) compared 100× too small and was read
          // as partial: account credit was never restored and loyalty points
          // were under-reversed. Stripe's `refunded` flag and amount_refunded
          // >= amount are authoritative; the converted comparison keeps legacy
          // payloads working.
          const chargeCurrency = String(charge.currency || transaction.currency || 'USD').toUpperCase();
          const chargeDecimals = currencies[chargeCurrency]?.decimals ?? 2;
          const refundedMinor = Number(charge.amount_refunded || 0);
          const chargedMinor = Number(charge.amount || 0);
          const refundedMajor = refundedMinor / (10 ** chargeDecimals);
          const fullRefund = charge.refunded === true
            || (chargedMinor > 0 && refundedMinor >= chargedMinor)
            || refundedMajor >= Math.round(((transaction.paymentBreakdown?.totalPaid || 0) - 0.01) * 100) / 100;
          if (fullRefund) {
            await restoreTransactionCredit(transaction, { reason: 'provider_refund' })
              .catch((e) => console.error('Account credit restore failed:', e.message));
          }
          // A partial provider refund gives back only its share of the points;
          // the charge amount is used as-is only when it is already in the
          // sale's currency (otherwise the reversal stays whole rather than
          // guessing an exchange rate).
          const refundedInChargeCurrency = refundedMajor;
          const refundCurrencyMatches = chargeCurrency
            === String(transaction.currency || 'USD').toUpperCase();
          const loyaltyReversal = fullRefund || !refundCurrencyMatches
            ? {}
            : { refundAmount: refundedInChargeCurrency };
          await reversePurchasePoints(transaction, loyaltyReversal).catch((e) => console.error('Loyalty reversal failed:', e.message));
          if (sellerEarnings > 0) {
            // A provider refund can arrive before OR after escrow release.
            // Reverse only the ledger that actually contains this sale's
            // earnings: pending escrow before completion, available-first
            // clawback after payout release. Using the wrong side either takes
            // unrelated seller funds or leaves the seller overpaid.
            if (wasReleased) {
              for (const share of allocateAcrossVendors(transaction, sellerEarnings)) {
                if (share.amount > 0) await clawbackSellerEarnings(share.seller, share.amount);
              }
            } else {
              for (const share of allocateAcrossVendors(transaction, sellerEarnings)) {
                if (share.amount > 0) await reverseEscrowHold(share.seller, share.amount);
              }
            }
          }
          const restoredQuantity = Number.isInteger(transaction.quantity) && transaction.quantity > 0
            ? transaction.quantity
            : 1;
          await restoreListingInventory(transaction.listing, {
            quantity: restoredQuantity,
            quantitySold: -restoredQuantity,
          }).catch((e) => console.error('charge.refunded inventory restore:', e.message));

          const seller = await User.findById(transaction.seller).catch(() => null);
          if (seller) {
            seller.notifications.unshift({
              type: 'dispute',
              listing: transaction.listing,
              transaction: transaction._id,
              message: 'The payment for one of your sales was refunded by the payment provider. The sale has been reversed.',
            });
            await seller.save();
          }
        } else if (transaction) {
          increment('trenddrop_webhook_retries_total', { event_type: 'charge.refunded' });
        }
        break;
      }

      default:
        console.log(`Unhandled event type: ${event.type}`);
    }

    res.json({ received: true });
  } catch (error) {
    increment('trenddrop_webhook_events_total', { event_type: event?.type || 'unknown', result: 'failed' });
    console.error('Webhook error:', error);
    res.status(500).json({ message: 'Webhook handler error' });
  }
});

module.exports = router;