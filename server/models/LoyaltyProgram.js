const mongoose = require('mongoose');

const loyaltySchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  points: { type: Number, default: 0 },
  tier: { type: String, enum: ['Silver', 'Gold', 'Platinum'], default: 'Silver' },
  pointsHistory: [{
    amount: { type: Number, required: true },
    reason: { type: String, required: true }, // purchase, referral, anniversary, etc.
    listing: { type: mongoose.Schema.Types.ObjectId, ref: 'Listing' },
    // The sale that granted purchase points. Awards are keyed by transaction
    // so a retried settlement cannot grant the same purchase twice.
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction' },
    // Cumulative points reversed for that sale after this ledger entry. A
    // partial refund reverses only its share; this marker makes repeated
    // refund events idempotent and lets a later, larger refund add the rest.
    reversedTotal: { type: Number },
    // Correlates a redemption debit with its account-credit credit so a
    // failed credit can restore exactly this ledger entry.
    redemptionId: { type: String },
    createdAt: { type: Date, default: Date.now }
  }],
  anniversaryRewards: [{
    year: { type: Number },
    reward: { type: String },
    claimed: { type: Boolean, default: false }
  }]
}, {
  timestamps: true,
});

// A user must have exactly one loyalty ledger. Without this unique index,
// concurrent first-time earns can upsert separate documents and bypass the
// rolling daily ceiling.
loyaltySchema.index({ user: 1 }, { unique: true });

module.exports = mongoose.model('LoyaltyProgram', loyaltySchema);