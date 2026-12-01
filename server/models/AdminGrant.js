const mongoose = require('mongoose');

/**
 * Record of a one-time platform admin grant.
 *
 * The record is the safety mechanism, not bookkeeping: once a grant has run
 * for an address, a later boot must not repeat it, otherwise an admin who is
 * deliberately demoted would silently regain the role on the next restart.
 */
const adminGrantSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true,
  },
  email: {
    type: String,
    required: true,
    lowercase: true,
  },
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  },
  source: {
    type: String,
    default: 'startup',
  },
  grantedAt: {
    type: Date,
    default: Date.now,
  },
});

module.exports = mongoose.model('AdminGrant', adminGrantSchema);
