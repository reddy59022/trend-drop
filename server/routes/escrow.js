const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Payout = require('../models/Payout');
const { isValidObjectId } = require('../utils/validators');
const { toUsdAmount } = require('../config/currencies');
const { formatMoney } = require('../utils/money');
const { findPaymentIntent, issueRefund, releaseAuthorization } = require('../config/payments');
const { releaseSellerEarnings, settlementAlreadyApplied, reverseEscrowHold, sellerSaleTotal } = require('../utils/balances');
const { allocateAcrossVendors } = require('../services/vendorPayouts');
const { reversePurchasePoints } = require('../services/loyaltyAwards');
const { handleBuyerIssue } = require('../utils/sellerProbation');
const { timeWindows } = require('../config/orderLifecycle');

// ===================== ESCROW SERVICE =====================
// For high-value items (>$500), hold funds in escrow until both parties confirm satisfaction

// Escrow is a post-payment custody mechanism. Terminal/refunded/chargeback or
// unpaid states must never enter it: confirming both sides would otherwise
// credit the seller for money that was already returned (or never captured).
const ESCROW_ELIGIBLE_STATUSES = new Set([
  'paid', 'processing', 'shipped', 'in_transit', 'out_for_delivery',
  'delivered', 'completed', 'buyer_confirmed',
]);
const isEscrowEligible = (transaction) => ESCROW_ELIGIBLE_STATUSES.has(transaction.status);

// POST /api/escrow/initiate - Initiate escrow for a high-value transaction
router.post('/initiate', auth, async (req, res) => {
  try {
    const { transactionId, amount } = req.body;

    if (!transactionId || amount === undefined || amount === null) {
      return res.status(400).json({ message: 'transactionId and amount are required' });
    }
    if (!isValidObjectId(transactionId)) {
      return res.status(400).json({ message: 'Invalid transactionId' });
    }
    
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      return res.status(404).json({ message: 'Transaction not found' });
    }
    
    // Only buyer can initiate escrow on their transaction
    if (String(transaction.buyer) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only buyer can initiate escrow' });
    }

    if (!isEscrowEligible(transaction)) {
      return res.status(400).json({ message: 'Escrow is only available for paid, active transactions' });
    }
    
    // Check transaction value threshold (evaluated on the verified amount so
    // a mismatched amount is reported as a mismatch first, below). The floor is
    // USD 500, so the amount is converted from the sale's own currency: a ¥60000
    // sale (~$401) is not high-value, and a €500 one (~$543) is.
    if (toUsdAmount(amount, transaction.currency || 'USD') <= 500) {
      return res.status(400).json({
        message: `Escrow only available for items over ${formatMoney(500, 'USD')}`,
      });
    }

    // The escrowed amount must match what the buyer actually paid — otherwise
    // a crafted request could lock (or later release) a different sum than
    // the money held for this transaction.
    const expectedAmount = transaction.paymentBreakdown?.totalPaid ?? transaction.amount;
    if (expectedAmount !== undefined && expectedAmount !== null && Number(amount) !== Number(expectedAmount)) {
      return res.status(400).json({ message: 'Escrow amount must match the transaction total paid' });
    }
    
    // Escrow may only be STARTED from the inactive state. Allowing it from
    // 'released'/'resolved'/'disputed' re-opened a settled hold: it wiped the
    // release conditions and gave the same transaction a second settlement /
    // refund path for money that had already moved.
    // Escrow holds money that has not reached the seller yet. Starting it on a
    // sale that already completed (`completed` / `buyer_confirmed` are terminal)
    // claims to hold money that was already released, and the later
    // release-to-buyer resolution then refunds the buyer out of platform funds
    // without clawing anything back from the seller.
    const ESCROW_START_STATUSES = new Set([
      'paid', 'processing', 'shipped', 'in_transit', 'out_for_delivery', 'delivered',
    ]);
    if (!ESCROW_START_STATUSES.has(transaction.status)) {
      return res.status(400).json({
        message: 'Escrow must be started before the order completes',
      });
    }

    const escrowStatus = transaction.escrow?.status || 'inactive';
    if (escrowStatus === 'active') {
      return res.status(400).json({ message: 'Escrow already active for this transaction' });
    }
    if (escrowStatus !== 'inactive') {
      return res.status(400).json({
        message: `Escrow has already been settled for this transaction (${escrowStatus})`,
      });
    }
    
    // A sale whose money was already returned must never enter escrow: the
    // release path would later pay the seller out of platform funds for a
    // purchase the buyer had refunded. The status field can lag a refund, so
    // the payout/cancellation ledger is consulted as well.
    if (transaction.status === 'refunded'
      || transaction.payout?.status === 'refunded'
      || Number(transaction.cancellation?.refundAmount) > 0) {
      return res.status(400).json({
        message: 'This transaction has already been refunded, so escrow cannot be started.',
      });
    }

    // ATOMIC START: the checks above are only a fast fail. Writing the whole
    // document back with save() threw VersionError (500) whenever anything else
    // touched the order (shipment sync, payout, a confirmation) and could
    // clobber a dispute filed in the same instant. This guarded transition owns
    // the start, and the loser is told the order changed.
    const started = await Transaction.findOneAndUpdate(
      {
        _id: transaction._id,
        status: { $in: [...ESCROW_START_STATUSES] },
        'escrow.status': { $in: [null, 'inactive'] },
      },
      {
        $set: {
          escrow: {
            status: 'active',
            amount,
            initiatedAt: new Date(),
            releaseConditions: {
              buyerConfirmed: false,
              sellerConfirmed: false,
              inspectionPeriodDays: 7,
            },
          },
        },
      },
      { new: true },
    );
    if (!started) {
      return res.status(409).json({
        message: 'Escrow could not be started: the order changed in the meantime. Please retry.',
      });
    }

    // Atomic prepend: unshift() + save() on the seller failed the whole escrow
    // request (the buyer saw a 500 and a second attempt answered "already
    // active") whenever the account document was being written elsewhere.
    await User.updateOne(
      { _id: transaction.seller },
      {
        $push: {
          notifications: {
            $each: [{
              type: 'sale',
              listing: transaction.listing,
              transaction: transaction._id,
              message: 'Escrow initiated for this transaction. Funds will be held until both parties confirm satisfaction.',
            }],
            $position: 0,
          },
        },
      },
    );

    res.json({
      message: 'Escrow initiated successfully',
      transaction: started,
      estimatedReleaseDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    });
  } catch (error) {
    console.error('Escrow initiate error:', error);
    res.status(500).json({ message: 'Failed to initiate escrow' });
  }
});

// Claim the release atomically. Exactly one confirmation request may win this
// transition; the winner alone is allowed to credit the seller.
const claimEscrowRelease = (transactionId) => Transaction.findOneAndUpdate(
  {
    _id: transactionId,
    'escrow.status': 'active',
    'escrow.releaseConditions.buyerConfirmed': true,
    'escrow.releaseConditions.sellerConfirmed': true,
  },
  { $set: { 'escrow.status': 'released', 'escrow.releasedAt': new Date() } },
  { new: true },
);

const creditReleasedEscrow = async (transaction) => {
  // Money owed to the seller = earnings + the shipping label reimbursement
  // (round-4 pass-through); sellerSaleTotal detects the row's ledger shape.
  const sellerEarnings = sellerSaleTotal(transaction.paymentBreakdown);
  const seller = await User.findById(transaction.seller);
  if (!seller) return;
  const reserveAmount = Math.round(sellerEarnings * timeWindows.SELLER_RESERVE_PERCENT * 100) / 100;
  const availableAmount = Math.round((sellerEarnings - reserveAmount) * 100) / 100;

  // Release through the shared settlement helper with the SAME settlement key
  // the order-completion path uses (`transaction._id`). Releasing escrow and
  // completing the order are one payout, not two: the old read-modify-write
  // here recorded no key, so a later completion credited sellerEarnings again
  // (totalEarned + available double-counted) and could lose concurrent updates.
  const release = await releaseSellerEarnings(seller._id, {
    earnings: sellerEarnings,
    availableAmount,
    reserveAmount,
    settlementKey: transaction._id,
    reserveRelease: {
      amount: reserveAmount,
      releaseDate: new Date(Date.now() + timeWindows.SELLER_RESERVE_HOLD_DAYS),
      transactionId: transaction._id,
    },
  });
  // Already settled for this transaction (a retried release): don't count the
  // sale or notify twice.
  if (settlementAlreadyApplied(release)) return;

  await User.updateOne({ _id: seller._id }, {
    $inc: { 'stats.totalSales': 1 },
    $push: {
      notifications: {
        $each: [{
          type: 'sale',
          listing: transaction.listing,
          transaction: transaction._id,
          message: `Escrow released! ${availableAmount} ${transaction.currency} added to your account. ${reserveAmount} ${transaction.currency} held in reserve.`,
        }],
        $position: 0,
      },
    },
  });
};

// POST /api/escrow/confirm-buyer - Buyer confirms satisfaction with item
router.post('/confirm-buyer', auth, async (req, res) => {
  try {
    const { transactionId } = req.body;
    
    if (!transactionId || !isValidObjectId(transactionId)) {
      return res.status(400).json({ message: 'transactionId is required' });
    }
    
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      return res.status(404).json({ message: 'Transaction not found' });
    }
    
    // Only buyer can confirm
    if (String(transaction.buyer) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only buyer can confirm' });
    }
    
    // Check escrow is active
    if (transaction.escrow?.status !== 'active') {
      return res.status(400).json({ message: 'Escrow not active for this transaction' });
    }
    if (!isEscrowEligible(transaction)) {
      return res.status(400).json({ message: 'Transaction is no longer eligible for escrow release' });
    }
    
    const updated = await Transaction.findOneAndUpdate(
      { _id: transaction._id, 'escrow.status': 'active' },
      { $set: { 'escrow.releaseConditions.buyerConfirmed': true } },
      { new: true },
    );
    if (!updated) return res.status(400).json({ message: 'Escrow is already being settled or has completed' });

    const released = await claimEscrowRelease(transaction._id);
    if (released) await creditReleasedEscrow(released);
    const responseTransaction = released || updated;

    res.json({
      message: responseTransaction.escrow.status === 'released'
        ? 'Both parties confirmed. Escrow released to seller.'
        : 'Buyer confirmation recorded. Waiting for seller confirmation.',
      transaction: responseTransaction,
    });
  } catch (error) {
    console.error('Escrow buyer confirm error:', error);
    res.status(500).json({ message: 'Failed to confirm escrow' });
  }
});

// Claim an admin dispute resolution exactly once, BEFORE any money moves.
// Two concurrent resolve-dispute requests used to both read 'disputed', both
// refund the buyer at the provider and both restock the listing (double refund
// out of platform funds). The guarded transition makes the loser a clean 409;
// a failure downstream releases the claim back to 'disputed' so the dispute
// stays retryable.
const claimDisputedEscrow = (transactionId) => Transaction.findOneAndUpdate(
  { _id: transactionId, 'escrow.status': 'disputed' },
  { $set: { 'escrow.status': 'resolved', 'escrow.resolvedAt': new Date() } },
  { new: true },
);

const releaseEscrowClaim = async (transactionId) => {
  if (!transactionId) return false;
  const result = await Transaction.updateOne(
    { _id: transactionId, 'escrow.status': 'resolved', 'escrow.resolution': { $in: ['', null] } },
    { $set: { 'escrow.status': 'disputed', 'escrow.resolvedAt': null } },
  );
  return Boolean(result && (result.modifiedCount ?? result.nModified));
};

// POST /api/escrow/confirm-seller - Seller confirms satisfaction with transaction
router.post('/confirm-seller', auth, async (req, res) => {
  try {
    const { transactionId } = req.body;
    
    if (!transactionId || !isValidObjectId(transactionId)) {
      return res.status(400).json({ message: 'transactionId is required' });
    }
    
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      return res.status(404).json({ message: 'Transaction not found' });
    }
    
    // Only seller can confirm
    if (String(transaction.seller) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only seller can confirm' });
    }
    
    // Check escrow is active
    if (transaction.escrow?.status !== 'active') {
      return res.status(400).json({ message: 'Escrow not active for this transaction' });
    }
    if (!isEscrowEligible(transaction)) {
      return res.status(400).json({ message: 'Transaction is no longer eligible for escrow release' });
    }
    
    const updated = await Transaction.findOneAndUpdate(
      { _id: transaction._id, 'escrow.status': 'active' },
      { $set: { 'escrow.releaseConditions.sellerConfirmed': true } },
      { new: true },
    );
    if (!updated) return res.status(400).json({ message: 'Escrow is already being settled or has completed' });

    const released = await claimEscrowRelease(transaction._id);
    if (released) await creditReleasedEscrow(released);
    const responseTransaction = released || updated;

    res.json({
      message: responseTransaction.escrow.status === 'released'
        ? 'Both parties confirmed. Escrow released to seller.'
        : 'Seller confirmation recorded. Waiting for buyer confirmation.',
      transaction: responseTransaction,
    });
  } catch (error) {
    console.error('Escrow seller confirm error:', error);
    res.status(500).json({ message: 'Failed to confirm escrow' });
  }
});

// POST /api/escrow/dispute - File dispute during escrow period
router.post('/dispute', auth, async (req, res) => {
  try {
    const { transactionId, reason, evidence } = req.body;
    
    if (!transactionId || !isValidObjectId(transactionId)) {
      return res.status(400).json({ message: 'transactionId is required' });
    }
    
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      return res.status(404).json({ message: 'Transaction not found' });
    }
    
    // Only buyer can dispute
    if (String(transaction.buyer) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only buyer can dispute escrow' });
    }
    
    // Check escrow is active
    if (transaction.escrow?.status !== 'active') {
      return res.status(400).json({ message: 'Escrow not active for this transaction' });
    }
    if (!isEscrowEligible(transaction)) {
      return res.status(400).json({ message: 'Transaction is no longer eligible for an escrow dispute' });
    }
    
    // `reason` is stored on a String path and shown to the seller and to
    // admins: a non-string reached Mongoose and threw a CastError (500); a
    // blank reason filed a dispute nobody can act on. Evidence is copied into
    // the transaction document, so an unbounded list grew it without limit.
    const reasonText = typeof reason === 'string' ? reason.trim() : '';
    if (reasonText.length < 3 || reasonText.length > 500) {
      return res.status(400).json({
        message: 'Dispute reason must be between 3 and 500 characters',
      });
    }
    const evidenceList = evidence === undefined || evidence === null ? [] : evidence;
    if (!Array.isArray(evidenceList)
        || evidenceList.length > 10
        || evidenceList.some((entry) => typeof entry !== 'string' || entry.trim().length === 0 || entry.length > 500)) {
      return res.status(400).json({
        message: 'Evidence must be a list of at most 10 links (up to 500 characters each)',
      });
    }
    
    // ATOMIC TRANSITION: save()ing the whole document both failed with a
    // VersionError (500) on any concurrent order write AND could overwrite a
    // `released` escrow — re-opening a hold the seller had already been paid
    // for. Only an escrow that is still active may become disputed.
    const disputed = await Transaction.findOneAndUpdate(
      {
        _id: transaction._id,
        status: { $in: [...ESCROW_ELIGIBLE_STATUSES] },
        'escrow.status': 'active',
      },
      {
        $set: {
          'escrow.status': 'disputed',
          'escrow.dispute': {
            reason: reasonText,
            evidence: evidenceList.map((entry) => entry.trim()),
            disputedAt: new Date(),
            disputedBy: req.user._id,
          },
        },
      },
      { new: true },
    );
    if (!disputed) {
      return res.status(409).json({ message: 'Escrow is no longer active for this transaction' });
    }

    // Notify seller. The message carries the VALIDATED (trimmed) reason, not
    // the raw request value, so the seller reads the same text that was stored.
    await User.updateOne(
      { _id: transaction.seller },
      {
        $push: {
          notifications: {
            $each: [{
              type: 'sale',
              listing: transaction.listing,
              transaction: transaction._id,
              message: `Escrow disputed: ${reasonText}. Please respond within 48 hours.`,
            }],
            $position: 0,
          },
        },
      },
    );

    // Buyer-initiated escrow dispute on a new seller's early order triggers
    // the probation review (idempotent with any parallel return request).
    await handleBuyerIssue({
      sellerId: transaction.seller,
      issueType: 'escrow_dispute',
      orderId: transaction._id,
      buyerId: req.user._id,
      detail: reasonText,
    });

    res.json({
      message: 'Escrow disputed. Seller has been notified.',
      transaction: disputed,
    });
  } catch (error) {
    console.error('Escrow dispute error:', error);
    res.status(500).json({ message: 'Failed to dispute escrow' });
  }
});

// POST /api/escrow/resolve-dispute - Admin resolves escrow dispute
router.post('/resolve-dispute', auth, async (req, res) => {
  // Set once the provider has moved money (or the seller was credited). Read by
  // the outer catch: a claim may only be handed back while nothing has settled.
  let escrowSettled = false;
  try {
    const { transactionId, resolution } = req.body;
    
    if (!transactionId || !isValidObjectId(transactionId)) {
      return res.status(400).json({ message: 'transactionId is required' });
    }
    
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      return res.status(404).json({ message: 'Transaction not found' });
    }
    
    // Only admin can resolve disputes
    const user = await User.findById(req.user._id);
    if (user.role !== 'admin') {
      return res.status(403).json({ message: 'Only admin can resolve escrow disputes' });
    }
    
    // Resolution is a money-moving state transition. Validate it before
    // touching the transaction so malformed admin input cannot create a
    // terminal state with no settlement.
    if (!['release_to_buyer', 'release_to_seller'].includes(resolution)) {
      return res.status(400).json({ message: 'Invalid escrow resolution' });
    }
    if (transaction.escrow?.status !== 'disputed') {
      return res.status(400).json({ message: 'Escrow not in disputed state' });
    }

    // CLAIM THE RESOLUTION BEFORE ANY MONEY MOVES. The read above is only a
    // fast-fail; this guarded transition is what makes exactly one concurrent
    // admin resolution own the settlement (the loser gets a clean 409 instead
    // of a second refund + restock).
    const escrowClaim = await claimDisputedEscrow(transaction._id);
    if (!escrowClaim) {
      return res.status(409).json({ message: 'Escrow is already being settled or has completed' });
    }

    const paymentIntentId = transaction.paymentBreakdown?.paymentIntentId
      || transaction.payout?.transactionId;
    const refundAmount = Number(transaction.paymentBreakdown?.totalPaid || 0);
    const { splitCreditRefund, restoreTransactionCredit } = require('../utils/accountCredit');
    const creditRefund = splitCreditRefund(transaction, refundAmount);
    const sellerEarnings = sellerSaleTotal(transaction.paymentBreakdown);
    const quantity = Number.isInteger(transaction.quantity) && transaction.quantity > 0 ? transaction.quantity : 1;

    // Settle with the provider before mutating the ledger. If Stripe rejects
    // the refund/release, the dispute remains retryable and no local balance,
    // inventory, payout, or transaction state is changed.
    if (resolution === 'release_to_buyer') {
      // Declared outside the try so the failure path can restore the payout
      // status this route claims before calling the provider.
      const priorPayoutStatus = transaction.payout?.status || 'pending';
      try {
        const paymentIntent = paymentIntentId ? await findPaymentIntent(paymentIntentId) : null;
        if (!paymentIntent) {
          await releaseEscrowClaim(transaction._id);
          return res.status(502).json({ message: 'Payment provider reference could not be verified' });
        }
        if (paymentIntent.status === 'requires_capture') {
          await releaseAuthorization(paymentIntentId);
        } else if (paymentIntentId) {
          // Claim the provider refund before calling Stripe. Stripe emits
          // `charge.refunded` the moment it accepts the refund, which can be
          // while this request is still reversing escrow and restocking the
          // listing. The webhook treats payout.status === 'refunded' as already
          // settled, so this marker stops it from unwinding the sale a second
          // time. It is rolled back below if the provider refund fails.
          if (transaction.payout) transaction.payout.status = 'refunded';
          else transaction.payout = { status: 'refunded' };
          await transaction.save();
          // One escrow hold belongs to one transaction, but the card charge
          // may fund several sellers at once: refund only this line, in the
          // transaction's currency.
          if (creditRefund.cash > 0) {
            await issueRefund(paymentIntentId, creditRefund.cash, transaction.currency || 'USD');
          }
        } else {
          await releaseEscrowClaim(transaction._id);
          return res.status(502).json({ message: 'Payment provider reference is missing' });
        }
        // Provider accepted the release/refund: from here on the dispute must
        // never be handed back to 'disputed' (that would allow a second settle).
        escrowSettled = true;
      } catch (providerError) {
        console.error('Escrow dispute refund error:', providerError.message);
        if (transaction.payout && transaction.payout.status === 'refunded' && priorPayoutStatus !== 'refunded') {
          try {
            transaction.payout.status = priorPayoutStatus;
            await transaction.save();
          } catch (claimRollbackErr) {
            console.error('Escrow refund claim rollback failed:', claimRollbackErr.message);
          }
        }
        await releaseEscrowClaim(transaction._id);
        return res.status(502).json({ message: 'Escrow refund could not be processed. No ledger changes were made.' });
      }

      for (const share of allocateAcrossVendors(transaction, sellerEarnings)) {
        if (share.amount > 0) await reverseEscrowHold(share.seller, share.amount);
      }
      await reversePurchasePoints(transaction).catch((e) => console.error('Loyalty reversal failed:', e.message));
      await Listing.findOneAndUpdate(
        { _id: transaction.listing },
        {
          $inc: { quantity, quantitySold: -quantity },
          $set: { available: true, sold: false },
        },
        { new: true },
      );
      await Payout.updateMany(
        { transaction: transaction._id, status: { $ne: 'refunded' } },
        { $set: { status: 'refunded', refundedAt: new Date() } },
      );
      transaction.status = 'refunded';
      if (transaction.payout) transaction.payout.status = 'refunded';
      transaction.cancellation = {
        cancelledBy: 'admin',
        reason: 'Escrow dispute resolved in favor of buyer',
        cancelledAt: new Date(),
        refundAmount,
      };
    } else {
      const reserveAmount = Math.round(sellerEarnings * 0.10 * 100) / 100;
      const availableAmount = Math.round((sellerEarnings - reserveAmount) * 100) / 100;
      // The seller release is idempotent on the transaction key, so it is safe
      // to mark settled before crediting: a retry cannot pay twice.
      escrowSettled = true;
      await releaseSellerEarnings(transaction.seller, {
        earnings: sellerEarnings,
        availableAmount,
        reserveAmount,
        // Exactly-once: a retried dispute resolution (or a double-clicked
        // resolve button) must not release the escrow a second time.
        settlementKey: transaction._id,
        reserveRelease: {
          amount: reserveAmount,
          releaseDate: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
          transactionId: transaction._id,
        },
      });
      await Payout.updateMany(
        { transaction: transaction._id, status: { $nin: ['completed', 'refunded'] } },
        { $set: { status: 'completed', paidAt: new Date() } },
      );
      transaction.status = 'completed';
      if (transaction.payout) transaction.payout.status = 'completed';
    }

    if (!transaction.escrow) transaction.escrow = {};
    transaction.escrow.status = 'resolved';
    transaction.escrow.resolution = resolution;
    transaction.escrow.resolvedAt = new Date();
    transaction.escrow.resolvedBy = req.user._id;
    await transaction.save();
    if (resolution === 'release_to_buyer') {
      await restoreTransactionCredit(transaction, { reason: 'escrow_dispute_refund' });
    }

    // Keep consolidated order state aligned with the underlying transaction
    // through the shared, idempotent sync. Otherwise a refunded escrow item can
    // remain visible as an active order and a completed dispute can keep the
    // order active forever.
    const { syncOrderFromTransaction } = require('./orderLifecycle');
    await syncOrderFromTransaction(
      transaction,
      resolution === 'release_to_buyer' ? 'refunded' : 'completed',
      resolution === 'release_to_buyer' ? refundAmount : 0,
    );

    res.json({
      message: `Escrow dispute resolved: ${resolution}`,
      transaction,
    });
  } catch (error) {
    console.error('Escrow resolve dispute error:', error);
    // Hand the claim back only while no money has moved, so a failure before
    // settlement stays retryable and a failure after it can never be re-settled.
    if (!escrowSettled) {
      try {
        await releaseEscrowClaim(req.body?.transactionId);
      } catch (claimError) {
        console.error('Escrow dispute claim rollback failed:', claimError.message);
      }
    }
    res.status(500).json({ message: 'Failed to resolve escrow dispute' });
  }
});

// GET /api/escrow/settings - Get escrow configuration
router.get('/settings', (req, res) => {
  res.json({
    threshold: 500, // USD - minimum amount for escrow eligibility
    inspectionPeriodDays: 7,
    disputeWindowHours: 48,
    releaseConditions: {
      bothPartiesConfirmed: true,
      adminResolution: true,
    },
  });
});

module.exports = router;