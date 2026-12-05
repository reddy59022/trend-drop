const mongoose = require('mongoose');

const transactionSchema = new mongoose.Schema({
  // Fraud detection flag
  fraudFlag: {
    flagged: { type: Boolean, default: false },
    reason: { type: String, default: '' },
    notes: { type: String, default: '' },
    flaggedAt: { type: Date, default: null },
    flaggedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  listing: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Listing',
    required: true,
  },
  // Optional link for auction-created transactions. Without this field
  // Mongoose strict mode silently discarded the auction id during close,
  // making winner orders impossible to reconcile back to their auction.
  auction: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Auction',
    default: null,
  },
  buyer: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  seller: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  // Pricing
  quantity: {
    type: Number,
    default: 1,
    min: 1,
  },
  itemPrice: {
    type: Number,
    required: true,
  },
  currency: {
    type: String,
    default: 'USD',
  },
  // Promo code that priced this order (audit + single-use enforcement).
  // Without it the platform could not tell whether a promo had already been
  // consumed by an order, which is what let one checkout burn two uses.
  promoId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Promo',
    default: null,
  },
  // Full payment breakdown - transparent for both buyer and seller
  paymentBreakdown: {
    // What the buyer pays
    subtotal: { type: Number, required: true },
    // Original item subtotal before seller-funded promo/bundle discounts.
    // `subtotal` is the amount actually charged for the item line; keeping
    // both values lets orders, refunds, payouts, and dashboards reconcile.
    originalSubtotal: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0, min: 0 },
    // Split of `discountAmount` by source, so a receipt can itemise
    // "promo −€18.40" separately from a bundle saving. Both are denominated in
    // the transaction's own currency (`discountCurrency`).
    promoDiscount: { type: Number, default: 0, min: 0 },
    bundleDiscount: { type: Number, default: 0, min: 0 },
    discountCurrency: { type: String, default: '' },
    promoCode: { type: String, default: '' },
    shippingCost: { type: Number, default: 0 },
    buyerProtectionFee: { type: Number, default: 0 },
    buyerProtectionPercent: { type: Number, default: 5 },
    tax: { type: Number, default: 0 },
    totalPaid: { type: Number, required: true },
    // Account credit spent on this order. The card is captured only for the
    // remainder (cashPaid), so refunds must restore credit to the account and
    // send only cash back to the original payment method.
    accountCredit: { type: Number, default: 0, min: 0 },
    cashPaid: { type: Number, default: 0, min: 0 },
    accountCreditRestoredAt: { type: Date, default: null },
    accountCreditRestoredReason: { type: String, default: '' },
    // How much of `accountCredit` a refund actually returned. A partial refund
    // restores only its share, so the amount (not the original credit) is what
    // reconciles the balance and the retry-aware acknowledgement.
    accountCreditRestoredAmount: { type: Number, default: 0 },
    // Cash already sent back to the card for this transaction. Written right
    // after the provider accepts, so a retry after a local failure finishes the
    // settlement instead of issuing a second refund.
    refundedCash: { type: Number, default: 0 },
    refundedAt: { type: Date, default: null },
    refundedCurrency: { type: String, default: '' },

    // What the seller receives
    platformFee: { type: Number, default: 0 },
    platformFeePercent: { type: Number, default: 8 },
    shippingPayout: { type: Number, default: 0 },
    // Postage accounting (platform-owned EasyPost labels). `labelCost` is the
    // carrier rate actually bought; `sellerPostageSubsidy` is the part of that
    // cost the seller funded because the buyer's shipping charge (often 0 on a
    // free-shipping listing) did not cover it. Together they prove the platform
    // never paid postage out of money it did not collect.
    labelCost: { type: Number, default: 0 },
    // Checkout's carrier quote vs the label actually bought. `shippingCost` is
    // what the buyer paid; `postageVariance` is internal platform accounting
    // and must never be added to a buyer total or seller payout.
    shippingQuoteAmount: { type: Number, default: 0 },
    shippingQuoteSource: { type: String, default: '' },
    shippingQuoteCarrier: { type: String, default: '' },
    shippingQuoteService: { type: String, default: '' },
    postageVariance: { type: Number, default: 0 },
    sellerPostageSubsidy: { type: Number, default: 0 },
    sellerEarnings: { type: Number, required: true },
    // Round 4 (money matrix): the EXACT amount of seller money this sale
    // credited to the seller's balance = net earnings + the shipping label
    // reimbursement the buyer paid. Absent on historic rows (which credited
    // raw sellerEarnings) — utils/balances.js sellerSaleTotal falls back to
    // sellerEarnings for those, keeping every release/clawback symmetric.
    // Intentionally NO default: an unstamped row must stay unstamped.
    sellerCredit: { type: Number },
    // Boost fees - BUG 9: Added missing fields that transactions.js sets
    boostFee: { type: Number, default: 0 },
    boostTier: { type: String, default: '' },
    // Stripe idempotency: which payment intent funded this transaction.
    // Required for confirm-batch dedupe (same PI retried after 3DS/app
    // background must return already-processed instead of double-charging).
    paymentIntentId: { type: String, default: '' },
  },
  status: {
    type: String,
    enum: [
      'pending', 'paid', 'processing',
      'shipped', 'in_transit', 'out_for_delivery', 'delivered',
      'completed',
      'cancelled', 'cancelled_by_buyer', 'cancelled_by_seller', 'auto_cancelled',
      'refunded', 'disputed', 'dispute_resolved',
      'returned', 'buyer_confirmed',
      'return_requested', 'return_accepted', 'return_rejected',
      'return_in_transit', 'return_delivered',
      'chargeback_open', 'chargeback_won', 'chargeback_lost',
    ],
    default: 'pending',
  },
  // Short lease claimed while the platform buys postage for this order, so
  // two concurrent label requests cannot both purchase (one sale, one label).
  // Both are internal concurrency guards, never part of a seller/buyer
  // payload: `select: false` keeps them out of every order screen while the
  // atomic filters that use them still work on the stored value.
  labelPurchasingAt: { type: Date, default: null, select: false },
  // Claim stamped by resolve-dispute before it moves money, so two clicks
  // cannot both refund and both restock.
  disputeResolutionClaimedAt: { type: Date, default: null, select: false },
  // Set when the buyer's money is already back but the local unwind failed.
  // The order must stay cancelled (never shippable) until finance reconciles.
  refundReconciliationPending: { type: Boolean, default: false },
  // Per-step return settlement ledger (utils/returnSettlement.js). A return
  // retry resumes at the step that failed instead of restoring stock or
  // clawing back earnings again. Dates are the claim stamps.
  returnSettlement: {
    inventoryRestoredAt: { type: Date, default: null },
    boostReversedAt: { type: Date, default: null },
    payoutRefundedAt: { type: Date, default: null },
    sellerClawedBackAt: { type: Date, default: null },
    postageChargedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    // Steps whose claim was taken by confirmation-aware code (i.e. the claim is
    // expected to gain an `applied` stamp). Claims from older deploys are not
    // listed, so the audit never reports them as stalled.
    confirmed: [{ type: String }],
    // Confirmation stamps written after the matching step's effect actually
    // returned. The claim above says "someone owns this step, never run it
    // again"; these say "and it really ran". Without the second half a crash
    // between the claim and the action is indistinguishable from success, so
    // the step is skipped forever and the platform keeps the loss (stock never
    // restored, seller never clawed back). Detectable only audit-side, because
    // re-running a claimed step is what caused double restocks.
    applied: {
      inventoryRestoredAt: { type: Date, default: null },
      boostReversedAt: { type: Date, default: null },
      payoutRefundedAt: { type: Date, default: null },
      sellerClawedBackAt: { type: Date, default: null },
      postageChargedAt: { type: Date, default: null },
    },
    // Per-vendor clawback stamps for multi-vendor sales: a fan-out that failed
    // after crediting one partner must resume with the remaining partners
    // instead of clawing the first one twice.
    clawedBackVendors: [{
      seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      amount: { type: Number, default: 0 },
      at: { type: Date, default: null },
    }],
    // What the settlement audit concluded about unresolved claims.
    audit: {
      verdict: { type: String, default: '' },
      unapplied: [{ type: String }],
      blockers: [{ type: String }],
      checkedAt: { type: Date, default: null },
      // When this row was last LOOKED AT (a sighting, not a conclusion): the
      // queue orders by it so live settlements cannot occupy every scan slot.
      // Strict mode dropped this write entirely while it was undeclared.
      lastSeenAt: { type: Date, default: null },
      // When this row was last delivered to operations. An unresolved stall
      // stays in the queue forever, but it is only paged about until this is
      // stamped — and a FAILED delivery leaves it unstamped so the next run
      // retries instead of filing a real loss as reviewed.
      reportedAt: { type: Date, default: null },
    },
  },
  // Shipping details
  shipping: {
    carrier: { type: String, default: '' },
    trackingNumber: { type: String, default: '' },
    trackingUrl: { type: String, default: '' },
    // EasyPost label artifacts. The platform buys postage; these fields are
    // the authoritative label record for printing, refunds and support.
    labelUrl: { type: String, default: '' },
    provider: { type: String, default: '' },
    shipmentId: { type: String, default: '' },
    rateId: { type: String, default: '' },
    trackerId: { type: String, default: '' },
    labelCost: { type: Number, default: 0 },
    labelRefunded: { type: Boolean, default: false },
    // Refund requested but not confirmed/accepted by the carrier yet. The
    // cancellation cron retries these so an EasyPost outage cannot silently
    // turn into permanent platform postage loss.
    labelRefundPending: { type: Boolean, default: false },
    labelRefundStatus: { type: String, default: '' },
    labelRefundRequestedAt: { type: Date, default: null },
    labelCreated: { type: Boolean, default: false },
    labelCreatedDate: { type: Date },
    estimatedDelivery: { type: Date },
    actualDelivery: { type: Date },
    weight: { type: Number, default: 0.5 },
    service: { type: String, default: '' },
    // Label lifecycle is separate from order lifecycle. A mock/real label can
    // be voided without cancelling the sale or restoring inventory.
    voided: { type: Boolean, default: false },
    voidedAt: { type: Date },
    voidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // Full tracking history
    trackingHistory: [{
      status: String,
      label: String,
      description: String,
      timestamp: { type: Date, default: Date.now },
      location: String,
    }],
  },
  shippingAddress: {
    fullName: String,
    street1: String,
    street2: String,
    city: String,
    state: String,
    postalCode: String,
    country: String,
    phone: String,
  },
  sellerAddress: {
    // The parcel origin bought with the first label. fullName/phone are stored
    // too so a re-purchase never has to re-derive the sender from the profile.
    fullName: String,
    street1: String,
    street2: String,
    city: String,
    state: String,
    postalCode: String,
    country: String,
    phone: String,
  },
  // Stripe payment intent ID for webhook reconciliation
  stripePaymentIntentId: {
    type: String,
    default: '',
  },
  // Payout tracking
  payout: {
    status: { type: String, enum: ['pending', 'processing', 'completed', 'failed', 'refunded'], default: 'pending' },
    method: { type: String, default: '' },
    processedAt: { type: Date },
    transactionId: { type: String, default: '' },
    // A refunded payout must say HOW MUCH it reversed and in which currency:
    // settlement, reconciliation and support all read the payout row, and
    // without these a refunded transaction could only be matched to its payout
    // by guessing. Strict subdocuments silently dropped both fields, so the
    // refund path could not record them at all.
    amount: { type: Number },
    currency: { type: String, default: '' },
  },
  // Offer negotiation linking
  // Vendor settlement split recorded at purchase time. Each entry is a real
  // seller's share of the sale's proceeds; the primary seller absorbs the
  // remainder after co-vendor commissions. Legacy rows have none and settle
  // entirely to `seller`.
  vendorSplits: [{
    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    amount: { type: Number, required: true, min: 0 },
    commissionPercent: { type: Number, default: 0, min: 0, max: 100 },
    isPrimary: { type: Boolean, default: false },
  }],
  offer: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Offer',
    default: null,
  },
  negotiatedPrice: {
    type: Number,
    default: null,
  },
  isNegotiated: {
    type: Boolean,
    default: false,
  },
  // Auto-tracking
  autoTracking: {
    enabled: { type: Boolean, default: true },
    lastChecked: { type: Date },
    nextCheck: { type: Date },
    attempts: { type: Number, default: 0 },
  },
  // Buyer confirmation
  buyerConfirmed: {
    received: { type: Boolean, default: false },
    confirmedAt: { type: Date },
  },
  // Return details
  returnDetails: {
    returnId: { type: mongoose.Schema.Types.ObjectId, ref: 'Return', default: null },
    requestedAt: Date,
    deadline: Date,
    acceptedAt: Date,
    approvedAt: Date,
    returnShipDeadline: Date,
    shippedAt: Date,
    buyerShippedAt: Date,
    deliveredAt: Date,
    receivedAt: Date,
    reason: String,
    description: String,
    condition: String,
    buyerPackingProof: [String],
    sellerInspectionProof: [String],
    inspectionNotes: String,
    trackingNumber: String,
    trackerId: String,
    // Return-parcel tracking, mirrored from the Return document and the carrier
    // webhook so the buyer and seller read one ordered timeline.
    trackingStatus: String,
    trackingHistory: [{
      status: String,
      label: String,
      description: String,
      timestamp: { type: Date, default: Date.now },
      location: String,
    }],
    autoRefunded: { type: Boolean, default: false },
    autoRefundedAt: Date,
    refundAmount: Number,
    autoRefundReason: String,
    // Seller-side audit trail. These were written by the cron and the
    // reject-return route long before they were declared here — strict mode
    // silently discarded them, so the "was this automatic?" evidence did not
    // actually exist on the document.
    rejectionReason: String,
    autoRejected: { type: Boolean, default: false },
    autoRejectedAt: Date,
    // 5b: the buyer never shipped an accepted return, so the return expired and
    // the sale stands.
    autoExpired: { type: Boolean, default: false },
    autoExpiredAt: Date,
  },
  // Dispute info (internal platform dispute)
  dispute: {
    reason: String,
    filedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    filedAt: Date,
    resolvedAt: Date,
    resolution: String,
    evidence: [String],
    responseDeadline: Date,
  },
  // Stripe chargeback / dispute tracking (from Stripe webhooks)
  disputeInfo: {
    stripeDisputeId: { type: String, default: '' },
    reason: { type: String, default: '' },
    status: { type: String, default: '' },
    openedAt: { type: Date, default: null },
    evidenceDueBy: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    // Stripe's dispute fee (e.g. 15.00 USD), recorded from the dispute's
    // balance_transactions when the dispute is lost. Charged to the platform,
    // not debited from the seller.
    feeAmount: { type: Number, default: 0 },
    feeCurrency: { type: String, default: '' },
    // Whether the sale's money had already been released when the dispute was
    // opened. `charge.dispute.created` overwrites `status` with
    // chargeback_open, so the transaction status alone can no longer prove the
    // sale was completed by the time the dispute is lost. Persist it at open
    // time (before the overwrite) and use it for the release-aware clawback.
    wasReleased: { type: Boolean, default: false },
    // Immutable inputs for the lost-chargeback settlement, written atomically
    // with the status claim. A webhook replay uses these to finish any side
    // effect (ledger, stats, return, order) a crash skipped.
    lostSettlement: {
      earnings: { type: Number },
      released: { type: Boolean },
      refundAmount: { type: Number },
    },
  },
  // Atomic provider-refund claim. This prevents concurrent admin/support
  // refund requests from issuing duplicate refunds or reversing inventory
  // twice. Failed provider attempts clear the flag so the request is retryable.
  refundProcessing: {
    type: Boolean,
    default: false,
  },
  // Exactly-once claim for auto-completion. This prevents concurrent cron/manual
  // completion attempts from releasing the same seller earnings twice.
  completionProcessing: {
    type: Boolean,
    default: false,
  },
  // When the completion claim was taken. Without it a claim abandoned by a
  // dead worker (deploy restart, OOM kill) is indistinguishable from a live
  // one and the order is stuck forever — see utils/claims.js, which reclaims
  // claims older than its abandonment window.
  completionClaimedAt: {
    type: Date,
    default: null,
  },
  // Exactly-once claim for return settlement/refund processing.
  returnProcessing: {
    type: Boolean,
    default: false,
  },
  // Timestamps for the refund/return claims, used to tell a live claim from one
  // abandoned by a dead worker. See utils/claims.js.
  refundClaimedAt: {
    type: Date,
    default: null,
  },
  returnClaimedAt: {
    type: Date,
    default: null,
  },
  // Deferred seller payout for a COMPLETED order (currently the new-seller
  // hold: <14-day-old account, <5 sales). Withholding the release at
  // completion time is only half a feature — without a record of *when* the
  // hold matures the money stays in `balance.pending` forever, because the
  // order is already `completed` and its seller cannot re-run completion
  // (`completed → completed` is not a transition). This record turns the hold
  // into a scheduled event: `releaseHeldSettlements` pays it out once
  // `releaseAfter` has passed and stamps `releasedAt`.
  settlementHold: {
    reason: { type: String, default: '' },
    releaseAfter: { type: Date, default: null },
    releasedAt: { type: Date, default: null },
  },
  // What the settlement reconciliation concluded about this order's payout, and
  // on what evidence. Historically a completed order could say `completed` while
  // the seller's money never left `balance.pending`; a money-keeping decision
  // that has to be reconstructed from traces (reserve entries, notifications,
  // the resulting balance) deserves a written trail on the document.
  settlementAudit: {
    verdict: { type: String, default: '' },
    evidence: [{ type: String }],
    blockers: [{ type: String }],
    earnings: { type: Number, default: 0 },
    reconciledAt: { type: Date, default: null },
  },
  // Cancellation info
  cancellation: {
    cancelledBy: String,
    reason: String,
    cancelledAt: Date,
    refundAmount: Number,
  },
  // Escrow info for high-value transactions (>$500)
  escrow: {
    status: { type: String, enum: ['inactive', 'active', 'released', 'disputed', 'resolved'], default: 'inactive' },
    amount: { type: Number, default: 0 },
    initiatedAt: { type: Date, default: null },
    releasedAt: { type: Date, default: null },
    resolvedAt: { type: Date, default: null },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    releaseConditions: {
      buyerConfirmed: { type: Boolean, default: false },
      sellerConfirmed: { type: Boolean, default: false },
      inspectionPeriodDays: { type: Number, default: 7 },
    },
    dispute: {
      reason: String,
      evidence: [String],
      disputedAt: { type: Date, default: null },
      disputedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    },
    resolution: { type: String, default: '' },
  },
}, { timestamps: true });

// Indexes
transactionSchema.index({ buyer: 1, createdAt: -1 });
transactionSchema.index({ seller: 1, createdAt: -1 });
transactionSchema.index({ status: 1 });
transactionSchema.index({ 'shipping.trackingNumber': 1 });
transactionSchema.index({ 'autoTracking.nextCheck': 1, status: 1 });
transactionSchema.index({ 'disputeInfo.stripeDisputeId': 1 });
// Payment reconciliation and checkout replay guards query these fields on
// every webhook/retry. Keep them indexed so idempotency remains fast as the
// ledger grows instead of degrading into collection scans.
transactionSchema.index({ 'stripePaymentIntentId': 1 });
// CHECKOUT IDEMPOTENCY (DB-level): one transaction per (payment intent,
// listing). The route-level `existingTxn` guards are read-then-write and
// lose to true parallel races (double-click / retry storms): two confirms of
// the same intent could both pass the check and double-credit the seller.
// The unique index turns that race into a clean E11000 the routes handle.
// Compound (not single-field) because confirm-batch creates one transaction
// per listing for a shared intent. Partial so legacy rows with an empty
// paymentIntentId keep coexisting.
transactionSchema.index(
  { 'paymentBreakdown.paymentIntentId': 1, listing: 1 },
  { unique: true, partialFilterExpression: { 'paymentBreakdown.paymentIntentId': { $gt: '' } } }
);
// Compound indexes for paginated status-filtered queries (enterprise scale)
transactionSchema.index({ buyer: 1, status: 1, createdAt: -1 });
transactionSchema.index({ seller: 1, status: 1, createdAt: -1 });
transactionSchema.index({ buyer: 1, createdAt: -1, _id: -1 });
transactionSchema.index({ seller: 1, createdAt: -1, _id: -1 });
// Both settlement-hold scans (the daily release sweep and the reconciliation
// audit) open with `status: 'completed'` and a settlementHold predicate, and
// both grow with the order history rather than the active queue. Without this
// the hourly/daily money jobs degrade into full collection scans.
transactionSchema.index({ status: 1, 'settlementHold.releaseAfter': 1, 'settlementHold.releasedAt': 1 });

module.exports = mongoose.model('Transaction', transactionSchema);