const mongoose = require('mongoose');

// ============================================================
// Enterprise Order Model
// One Order = one buyer checkout event (can span multiple sellers).
// Sellers get separate "shipments" — each fulfilled independently —
// buyer sees one consolidated order history with role privileges.
// Money is CAPTURED and HELD at order creation; funds release to
// seller balances only via the payout lifecycle after delivery
// confirmation + return-window protection.
// ============================================================

const shipmentSchema = new mongoose.Schema({
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  items: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Transaction' }],
  // One shipment is one seller + ship-from origin parcel. The country is
  // shown to buyer/seller so two parcels from the same closet are distinct.
  shipFromCountry: { type: String, default: 'US' },
  shippingCost: { type: Number, default: 0 },
  // The carrier-rate quote shown/authorized at checkout and the actual label
  // cost at purchase. Their difference is postage reconciliation, not a
  // buyer charge or a seller deduction.
  quotedShippingCost: { type: Number, default: 0 },
  labelCost: { type: Number, default: 0 },
  postageVariance: { type: Number, default: 0 },
  currency: { type: String, default: 'USD' },
  labelStatus: { type: String, enum: ['created', 'pending', 'failed'], default: 'created' },
  status: { type: String, enum: ['pending', 'ready', 'shipped', 'in_transit', 'out_for_delivery', 'delivered', 'confirmed', 'cancelled'], default: 'pending' },
  trackingNumber: { type: String, default: '' },
  carrier: { type: String, default: '' },
  trackingUrl: { type: String, default: '' },
  shippedAt: { type: Date, default: null },
  deliveredAt: { type: Date, default: null },
  labelUrl: { type: String, default: '' },
  // Return parcel. The same Order document is served to the buyer and every
  // seller, so mirroring return tracking here is what keeps their status
  // identical while an item travels back.
  returnStatus: { type: String, default: '' },
  returnTrackingStatus: { type: String, default: '' },
  returnTrackingNumber: { type: String, default: '' },
  returnCarrier: { type: String, default: '' },
  returnTrackingUrl: { type: String, default: '' },
  returnRequestedAt: { type: Date, default: null },
  returnShippedAt: { type: Date, default: null },
  returnDeliveredAt: { type: Date, default: null },
  returnTrackingHistory: [{
    status: String,
    label: String,
    description: String,
    timestamp: { type: Date, default: Date.now },
    location: String,
  }],
}, { _id: true });

const orderItemSchema = new mongoose.Schema({
  listing: { type: mongoose.Schema.Types.ObjectId, ref: 'Listing', required: true },
  transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', required: true },
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  title: { type: String, default: '' },
  price: { type: Number, required: true },
  quantity: { type: Number, default: 1 },
  currency: { type: String, default: 'USD' },
  image: { type: String, default: '' },
  condition: { type: String, default: '' },
  size: { type: String, default: '' },
  brand: { type: String, default: '' },
}, { _id: true });

// Client-driven allowed actions per role — "right buttons" for the UI.
function getAllowedOrderActions(order, role, userId) {
  const actions = [];
  const myShipments = (order.shipments || []).filter((s) =>
    s.seller && (s.seller._id ? s.seller._id.toString() : s.seller.toString()) === userId
  );

  if (role === 'buyer') {
    actions.push('view_order', 'view_tracking', 'contact_support');
    // A shipment that is fully cancelled no longer blocks cancelling the
    // remaining (other-seller) shipments of the same consolidated order.
    const cancellableShipment = (s) => s.status === 'pending' || s.status === 'ready' || s.status === 'cancelled';
    // A won auction is a binding sale: the winner's card was charged at close
    // and cancellation is not offered.
    if (!order.auction && order.payment && order.payment.status === 'captured' &&
        (order.shipments || []).every(cancellableShipment)) {
      actions.push('cancel_within_window');
    }
  } else if (role === 'seller') {
    // Only advertise actions that have a mounted endpoint. `mark_dispatched`
    // and `add_tracking` were dead action names with no route behind them;
    // shipping (with optional tracking) goes through POST /ship.
    actions.push('view_order');
    if (myShipments.some((s) => s.status === 'pending' || s.status === 'ready')) actions.push('ship');
  }
  return [...new Set(actions)];
}

const orderSchema = new mongoose.Schema({
  orderNumber: { type: String, unique: true, sparse: true },
  // Auction wins are binding: the order is charged automatically when the
  // gavel falls and the buyer cannot cancel it. Store the link so the order
  // lifecycle can enforce that instead of inferring it from the items.
  auction: { type: mongoose.Schema.Types.ObjectId, ref: 'Auction', default: null },
  buyer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  sellers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  currency: { type: String, default: 'USD' },
  items: [orderItemSchema],
  shipments: [shipmentSchema],
  totals: {
    subtotal: { type: Number, default: 0 },
    shipping: { type: Number, default: 0 },
    protectionFees: { type: Number, default: 0 },
    discounts: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
  },
  payment: {
    paymentIntentId: { type: String, default: '' },
    status: { type: String, enum: ['pending', 'requires_capture', 'captured', 'refunded', 'failed'], default: 'captured' },
    currency: { type: String, default: 'USD' },
    totalHeld: { type: Number, default: 0 },
    // Money already returned against this order (cash + restored credit),
    // accumulated by syncOrderFromTransaction as items are refunded.
    refundAmount: { type: Number, default: 0 },
  },
  // Cancellation audit trail (set by the order lifecycle when a full or
  // partial refund/cancel settles). refundAmount accumulates across all
  // refunded transactions in this consolidated order.
  cancellation: {
    cancelledBy: { type: String, default: null },   // 'buyer' | 'seller'
    reason: { type: String, default: null },
    cancelledAt: { type: Date, default: null },
    refundAmount: { type: Number, default: 0 },
    currency: { type: String, default: null },
  },
  status: {
    type: String,
    enum: ['confirmed', 'partially_shipped', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded'],
    default: 'confirmed',
  },
  confirmation: {
    sentAt: { type: Date, default: null },
    approach: { type: String, default: 'email_and_push' },
    emailSent: { type: Boolean, default: false },
    pushSent: { type: Boolean, default: false },
  },
  shippingAddress: {
    fullName: { type: String, default: '' },
    street1: { type: String, default: '' },
    street2: { type: String, default: '' },
    city: { type: String, default: '' },
    state: { type: String, default: '' },
    postalCode: { type: String, default: '' },
    country: { type: String, default: 'US' },
    phone: { type: String, default: '' },
  },
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
});

function deriveStatus(shipments) {
  if (!shipments || shipments.length === 0) return 'confirmed';
  // Fully-cancelled shipments are terminal — they are neither in-flight nor
  // outstanding, so they must not force a 'partially_shipped' derivation.
  const active = shipments.filter((s) => s.status !== 'cancelled' && (s.items || []).length > 0);
  if (active.length === 0) return 'confirmed';
  const shipped = active.filter((s) => ['shipped', 'in_transit', 'out_for_delivery', 'delivered', 'confirmed'].includes(s.status));
  if (shipped.length === 0) return 'confirmed';
  // Every parcel has reached the buyer's address but the buyer has not yet
  // confirmed receipt. This is the order-level state that enables the
  // "I've Received the Item" action; without it a fully delivered order stayed
  // 'shipped' forever and the buyer could never confirm.
  if (active.every((s) => ['delivered', 'confirmed'].includes(s.status))) return 'delivered';
  if (shipped.length === active.length) return 'shipped';
  return 'partially_shipped';
}

// Same-seller bundle shipping rule:
//  - All free → 0
//  - Otherwise → highest single-item shipping (one box, one label)
// Virtual: `order.totalAmount` mirrors totals.total for client convenience
orderSchema.virtual('totalAmount').get(function () {
  return this.totals ? this.totals.total : 0;
});

orderSchema.statics.calculateBundleShipping = function (items) {
  // An empty bundle has nothing to ship. Without this guard Math.max() of no
  // arguments returned -Infinity and the quote poisoned every caller that
  // rendered or persisted it.
  if (!Array.isArray(items) || items.length === 0) {
    return { shippingCost: 0, savings: 0, perItemOriginal: 0, currency: 'USD' };
  }
  const perItemOriginal = items.reduce((sum, i) => sum + (i.shippingCost || 0), 0);
  const allFree = items.length > 0 && items.every((i) => i.freeShipping);
  const cost = allFree ? 0 : Math.max(...items.map((i) => i.shippingCost || 0));
  return {
    shippingCost: cost,
    savings: Math.round((perItemOriginal - cost) * 100) / 100,
    perItemOriginal,
    currency: items[0]?.currency || 'USD',
  };
};

orderSchema.statics.getAllowedOrderActions = getAllowedOrderActions;

orderSchema.pre('save', function (next) {
  if (!this.orderNumber) {
    this.orderNumber = `TD-${Math.floor(100000 + Math.random() * 900000)}`;
  }
  if (!this.confirmation.sentAt) this.confirmation.sentAt = new Date();
  if (this.isNew) {
    this.confirmation.approach = 'email_and_push';
    this.confirmation.emailSent = false;
    this.confirmation.pushSent = false;
  }
  // CRITICAL: never overwrite FINAL states. deriveStatus is for *in-flight*
  // fulfillment progression only. Once an order is cancelled/refunded/completed
  // it must stay that way — otherwise a later save (e.g. a shipment touch)
  // would resurrect the order back to 'shipped'.
  const FINAL_STATES = ['cancelled', 'refunded', 'completed'];
  if (!FINAL_STATES.includes(this.status)) {
    this.status = deriveStatus(this.shipments || []);
  }
  next();
});

orderSchema.index({ buyer: 1, createdAt: -1 });
orderSchema.index({ sellers: 1, createdAt: -1 });
orderSchema.index({ orderNumber: 1 });
orderSchema.index({ 'payment.paymentIntentId': 1 });

module.exports = mongoose.model('Order', orderSchema);