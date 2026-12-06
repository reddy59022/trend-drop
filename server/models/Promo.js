const mongoose = require('mongoose');

const promoSchema = new mongoose.Schema({
  code: {
    type: String,
    required: true,
    uppercase: true,
    trim: true,
  },
  seller: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  discountType: {
    type: String,
    enum: ['percentage', 'fixed'],
    required: true,
  },
  discountValue: {
    type: Number,
    required: true,
    min: 0.01,
    // A percentage above 100 exceeds the order it discounts. The create route
    // already refuses it, so any other writer (seed, admin tool, migration)
    // was the only way to store one and every checkout then trusted it.
    validate: {
      validator(value) {
        return !(this.discountType === 'percentage' && Number(value) > 100);
      },
      message: 'A percentage discount cannot exceed 100',
    },
  },
  // Optional: minimum purchase amount to apply promo
  minPurchaseAmount: {
    type: Number,
    default: 0,
  },
  // Optional: maximum discount amount (for percentage discounts)
  maxDiscountAmount: {
    type: Number,
    default: 0,
  },
  expiresAt: {
    type: Date,
  },
  usageLimit: {
    type: Number,
    default: 0, // 0 = unlimited
  },
  usageCount: {
    type: Number,
    default: 0,
  },
  // Buyers who already took a standalone redemption (POST /promos/:id/use with
  // no order behind it). Order-backed uses are counted at checkout instead.
  // This bounds the endpoint so one account cannot drain usageLimit in a loop.
  usedBy: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  // If true, applies to entire platform (admin only)
  isPlatformWide: {
    type: Boolean,
    default: false,
  },
  // Optional: applicable categories (empty = all)
  applicableCategories: [{
    type: String,
    trim: true,
  }],
  isActive: {
    type: Boolean,
    default: true,
  },
  description: {
    type: String,
    default: '',
  },
}, { timestamps: true });

promoSchema.index({ code: 1, seller: 1 }, { unique: true });
promoSchema.index({ seller: 1 });
promoSchema.index({ isPlatformWide: 1, isActive: 1 });

module.exports = mongoose.model('Promo', promoSchema);