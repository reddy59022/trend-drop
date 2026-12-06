const mongoose = require('mongoose');

const payoutSchema = new mongoose.Schema({
  seller: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  transaction: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
    required: true,
  },
  listing: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Listing',
    required: true,
  },
  // Breakdown of the payout
  salePrice: {
    type: Number,
    required: true,
    // A sale cannot be worth a negative amount: the payout maths downstream
    // would subtract it from the seller's balance.
    min: 0,
  },
  commissionRate: {
    type: Number,
    default: 0.08, // 8% platform fee
    min: 0,
    max: 1,
  },
  commissionAmount: {
    type: Number,
    required: true,
    min: 0,
  },
  payoutAmount: {
    type: Number,
    required: true,
    // This is money paid TO the seller: a negative row debits them for a sale
    // they made, so the schema refuses it rather than trusting every writer.
    min: 0,
  },
  // The seller's primary share vs. the co-vendors' share of this transaction.
  // `payoutAmount` is what THIS seller receives; `vendorShareAmount` is money
  // paid to other vendor members, recorded so reconciliation does not mistake
  // it for platform commission.
  vendorShareAmount: {
    type: Number,
    default: 0,
  },
  vendorSplits: [{
    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    amount: { type: Number, required: true, min: 0 },
    commissionPercent: { type: Number, default: 0 },
    status: { type: String, enum: ['pending', 'completed', 'refunded'], default: 'pending' },
    paidAt: { type: Date, default: null },
  }],
  // Payout status
  status: {
    type: String,
    enum: ['pending', 'processing', 'completed', 'failed', 'refunded'],
    default: 'pending',
  },
  // Payment method info (placeholder for Stripe Connect, PayPal, etc.)
  paymentMethod: {
    type: String,
    default: 'balance',
  },
  paidAt: {
    type: Date,
  },
  // When the payout ledger row was reversed. Several paths `$set` this
  // (`cron.js` auto-cancel, `routes/escrow.js`, `routes/orderLifecycle.js`);
  // with no schema path, Mongoose strict mode silently dropped every one, so a
  // refunded payout carried no refund date at all.
  refundedAt: {
    type: Date,
    default: null,
  },
  // Seller balance tracking
  availableBalance: {
    type: Number,
    default: 0,
  },
  // LEGACY schema fields (old seed data). Kept optional so historical docs
  // are not stripped by Mongoose strict mode — the dashboard/balance
  // aggregates fall back to `amount` when payoutAmount is absent.
  amount: {
    type: Number,
  },
  currency: {
    type: String,
    default: 'USD',
  },
  method: {
    type: String,
  },
  stripePayoutId: {
    type: String,
  },
  transactions: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
  }],

  // Deduplication: track payment intent to prevent double processing
  paymentIntentId: {
    type: String,
    default: '',
  },
}, { timestamps: true });

payoutSchema.index({ seller: 1, status: 1 });
payoutSchema.index({ seller: 1, createdAt: -1 });
// Confirm/retry deduplication looks payouts up by provider intent.
payoutSchema.index({ paymentIntentId: 1 });
// REVENUE INVARIANT (round 25): one transaction can produce EXACTLY ONE payout
// record. The find-then-create in /process and /auto-create races under
// concurrent retries (double-click, mobile flaky network) and could mint two
// 'completed' payouts for one sale — double cash-out money. The unique index
// makes the database the referee; callers treat E11000 as "already paid".
payoutSchema.index({ transaction: 1 }, { unique: true, name: 'uniq_payout_per_transaction' });

module.exports = mongoose.model('Payout', payoutSchema);