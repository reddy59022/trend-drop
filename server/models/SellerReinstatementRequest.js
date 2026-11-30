const mongoose = require('mongoose');

/**
 * A flagged seller's request to re-enable their business.
 *
 * The request is only actionable by an admin after the seller's identity
 * verification is approved. Approving the request calls the same reinstate
 * service as the admin trust queue, so listings are restored exactly once and
 * only the rows moderation hid.
 */
const sellerReinstatementRequestSchema = new mongoose.Schema({
  seller: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  verification: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SellerVerification',
    default: null,
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected', 'cancelled'],
    default: 'pending',
    index: true,
  },
  message: { type: String, default: '', maxlength: 1000 },
  reviewedAt: { type: Date, default: null },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  decisionNote: { type: String, default: '', maxlength: 1000 },
}, { timestamps: true });

// At most one open request per seller. Partial index keeps closed history.
sellerReinstatementRequestSchema.index(
  { seller: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } },
);
sellerReinstatementRequestSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('SellerReinstatementRequest', sellerReinstatementRequestSchema);
