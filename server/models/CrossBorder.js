const mongoose = require('mongoose');

const crossBorderSchema = new mongoose.Schema({
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  country: { type: String, required: true },
  currency: { type: String, required: true },
  taxRate: { type: Number, default: 0 },
  taxId: { type: String },
  shippingPartners: [{
    name: { type: String },
    enabled: { type: Boolean, default: true },
    rateMultiplier: { type: Number, default: 1 },
  }],
  isActive: { type: Boolean, default: true },
}, {
  timestamps: true,
});

// A seller has at most one active cross-border profile. The read-or-create path
// is an upsert, and without this index two concurrent reads could both insert,
// leaving duplicate carrier multipliers and two destinations in use.
crossBorderSchema.index(
  { seller: 1 },
  { unique: true, partialFilterExpression: { isActive: true }, name: 'uniq_active_crossborder_per_seller' },
);

module.exports = mongoose.model('CrossBorder', crossBorderSchema);