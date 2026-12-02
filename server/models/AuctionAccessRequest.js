const mongoose = require('mongoose');

/**
 * A seller's request for permission to create auction listings.
 *
 * Auctions are disabled until an admin approves a request. Keeping this in a
 * separate collection leaves an audit trail of every application, decision and
 * revocation instead of overwriting a single boolean on the user.
 *
 * `active` is true only while a request is pending or approved. A unique
 * partial index on it prevents two concurrent applications from both becoming
 * the seller's live request.
 */
const auctionAccessRequestSchema = new mongoose.Schema({
  seller: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected', 'revoked'],
    default: 'pending',
    required: true,
  },
  // True for the seller's one pending or approved request.
  active: {
    type: Boolean,
    default: false,
  },
  // Snapshot of the seller's track record at application time. Admin review
  // re-reads live metrics; these values preserve what the seller saw.
  completedOrders: {
    type: Number,
    default: 0,
  },
  issueOrders: {
    type: Number,
    default: 0,
  },
  requiredCompletedOrders: {
    type: Number,
    default: 25,
  },
  maxIssueOrders: {
    type: Number,
    default: 5,
  },
  appliedAt: {
    type: Date,
    default: Date.now,
  },
  reviewedAt: {
    type: Date,
    default: null,
  },
  reviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  decisionNote: {
    type: String,
    default: '',
    maxlength: 1000,
  },
}, { timestamps: true });

// At most one live (pending/approved) request per seller. Rejected and revoked
// rows have active=false and remain as history.
auctionAccessRequestSchema.index(
  { seller: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
auctionAccessRequestSchema.index({ status: 1, createdAt: 1 });

auctionAccessRequestSchema.virtual('id').get(function () {
  return this._id.toHexString();
});

auctionAccessRequestSchema.set('toJSON', { virtuals: true });
auctionAccessRequestSchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('AuctionAccessRequest', auctionAccessRequestSchema);
