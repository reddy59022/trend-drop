const mongoose = require('mongoose');

const subscriptionPaymentSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  subscription: { type: mongoose.Schema.Types.ObjectId, ref: 'Subscription' },
  paymentIntentId: { type: String, required: true, unique: true },
  tier: { type: String, enum: ['basic', 'pro', 'enterprise'], required: true },
  billingCycle: { type: String, enum: ['monthly', 'annual'], required: true },
  amount: { type: Number, required: true },
  currency: { type: String, default: 'USD' },
  paidAt: { type: Date, default: Date.now },
}, { timestamps: true });

module.exports = mongoose.model('SubscriptionPayment', subscriptionPaymentSchema);
