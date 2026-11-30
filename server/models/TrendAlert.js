const mongoose = require('mongoose');

const trendAlertSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  categories: [{ type: String, trim: true }],
  notificationType: { type: String, enum: ['email', 'push'], default: 'email' },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });

module.exports = mongoose.model('TrendAlert', trendAlertSchema);
