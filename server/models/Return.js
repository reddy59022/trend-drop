const mongoose = require('mongoose');

const returnSchema = new mongoose.Schema({
  transaction: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
    required: true,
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
  listing: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Listing',
    required: true,
  },
  // The consolidated checkout this item belonged to. One order can hold
  // several sellers' parcels, and each item is returned on its own, so the
  // order link is what lets support reconcile the basket without assuming one
  // return equals one whole order.
  order: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Order',
    default: null,
  },
  reason: {
    type: String,
    required: true,
    enum: [
      'Item not as described',
      'Defective',
      'Wrong item received',
      'Changed mind',
      'Item damaged in shipping',
      'Late delivery',
      'Other',
    ],
  },
  description: {
    type: String,
    default: '',
    maxlength: 1000,
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'shipped', 'in_transit', 'out_for_delivery', 'delivered', 'received', 'denied', 'refunded', 'completed', 'disputed'],
    default: 'pending',
  },
  refundAmount: {
    type: Number,
    default: 0,
    // A refund moves money back to the buyer; a negative value would charge
    // them again for returning an item.
    min: 0,
  },
  // BUSINESS RULES: "Return shipping cost responsibility varies by reason
  // (buyer/seller)". 'seller' = seller-fault reasons (defective / not as
  // described / wrong item / damaged / late) → buyer is refunded the FULL
  // totalPaid. 'buyer' = buyer-remorse reasons (changed mind) → buyer is
  // refunded the item price only; outbound shipping + protection stay with
  // the buyer, and the buyer pays return shipping.
  returnShippingResponsibility: {
    type: String,
    enum: ['buyer', 'seller'],
    default: 'seller',
  },
  trackingNumber: {
    type: String,
    default: '',
  },
  returnLabel: {
    type: String,
    default: '',
  },
  returnTrackingNumber: {
    type: String,
    default: '',
  },
  // EasyPost tracker for the platform-purchased return label.
  trackerId: {
    type: String,
    default: '',
  },
  trackingStatus: {
    type: String,
    default: 'label_created',
  },
  trackingHistory: [{
    status: String,
    label: String,
    description: String,
    timestamp: { type: Date, default: Date.now },
    location: String,
  }],
  deliveredAt: {
    type: Date,
    default: null,
  },
  inventoryRestored: { type: Boolean, default: false },
  boostReversed: { type: Boolean, default: false },
  payoutMarkedRefunded: { type: Boolean, default: false },
  sellerLedgerClawedBack: { type: Boolean, default: false },
  providerRefunded: { type: Boolean, default: false },
  // A lost chargeback refunds the buyer outside the return flow; any in-progress
  // return for that transaction is closed so it cannot be settled twice.
  closedByChargeback: { type: Boolean, default: false },
  chargebackClosedAt: { type: Date, default: null },
  // The provider's actual answer for this return's refund. `providerRefunded`
  // means the money-moving call was accepted; these fields record WHAT Stripe
  // returned (refund id, status, amount in minor units) so a settled return
  // can be audited against the dashboard instead of trusting a boolean.
  providerRefundId: { type: String, default: '' },
  providerRefundStatus: { type: String, default: '' },
  providerRefundAmount: { type: Number, default: null },
  providerRefundedAt: { type: Date, default: null },
  labelCarrier: {
    type: String,
    default: '',
  },
  labelCost: {
    type: Number,
    default: 0,
  },
  // Postage recovered from a seller-responsibility return (return label +
  // consumed outbound label). Audit trail for the platform's shipping P&L.
  postageChargedToSeller: {
    type: Number,
    default: 0,
  },
  // Buyer-responsibility returns: the buyer pays the return postage, withheld
  // from their item refund. Recorded so the deduction is auditable instead of
  // being an unexplained difference in the refund amount.
  postageChargedToBuyer: {
    type: Number,
    default: 0,
  },
  labelGeneratedAt: {
    type: Date,
    default: null,
  },
  sellerResponse: {
    type: String,
    default: '',
  },
  denialReason: {
    type: String,
    default: '',
  },
  returnWindow: {
    type: Date,
    default: function () {
      return new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    },
  },
  images: [{
    type: String,
  }],
  // Live-capture proof. Every photo carries its digest, the moment the buyer's
  // device captured it and the moment we received it, so support can tell a
  // photo taken in the return session from one attached from a gallery.
  evidence: [{
    url: { type: String, default: '' },
    sha256: { type: String, required: true, index: true },
    capturedAt: { type: Date, required: true },
    receivedAt: { type: Date, required: true },
    source: { type: String, default: 'camera' },
  }],
  evidenceIntegrity: {
    ticketId: { type: mongoose.Schema.Types.ObjectId, default: null },
    nonce: { type: String, default: '' },
    photos: { type: Number, default: 0 },
    firstCapturedAt: { type: Date, default: null },
    lastCapturedAt: { type: Date, default: null },
    liveWindowSeconds: { type: Number, default: 0 },
  },
}, { timestamps: true });

returnSchema.virtual('id').get(function () {
  return this._id.toHexString();
});

returnSchema.index({ buyer: 1, status: 1 });
returnSchema.index({ seller: 1, status: 1 });
returnSchema.index({ transaction: 1 }, { unique: true });

module.exports = mongoose.model('Return', returnSchema);