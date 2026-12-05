const mongoose = require('mongoose');

const subscriptionSchema = new mongoose.Schema({
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  tier: { type: String, enum: ['free', 'basic', 'pro', 'enterprise'], default: 'free' },
  status: { type: String, enum: ['active', 'cancelled', 'expired'], default: 'active' },
  billingCycle: { type: String, enum: ['monthly', 'annual'], default: 'monthly' },
  startDate: { type: Date, default: Date.now },
  endDate: { type: Date },
  renewalDate: { type: Date },
  price: { type: Number, default: 0 },
  // Proof of the payment that activated the current period. A subscription
  // without one is a free plan, never a paid entitlement.
  paymentIntentId: { type: String, default: null },
  cancelAtPeriodEnd: { type: Boolean, default: false },
  features: {
    reducedFees: { type: Boolean, default: false },
    prioritySupport: { type: Boolean, default: false },
    enhancedPromotions: { type: Boolean, default: false },
    analyticsAccess: { type: Boolean, default: false },
    customDomain: { type: Boolean, default: false },
  },
}, {
  timestamps: true,
});

// Exactly one ACTIVE subscription per seller. The activation path reads "no
// active row" and inserts one, so two concurrent confirmations (or a
// confirmation racing the read-time free-plan materialisation) used to leave
// duplicate active rows and duplicate entitlements behind.
subscriptionSchema.index(
  { seller: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'active' },
    name: 'uniq_active_subscription_per_seller',
  },
);

module.exports = mongoose.model('Subscription', subscriptionSchema);