const mongoose = require('mongoose');

const reportSchema = new mongoose.Schema({
  reporter: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  listing: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Listing',
    required: true,
  },
  reason: {
    type: String,
    required: true,
    // Kept in step with the categories the report dialog offers and the
    // route's own allow-list: a buyer-facing category the model does not know
    // makes a valid submission fail schema validation with a 400.
    enum: ['Inappropriate', 'Counterfeit', 'Misleading', 'Prohibited', 'Spam', 'Wrong category', 'Other'],
  },
  description: {
    type: String,
    // The dialog's counter and maxLength must match this limit, or a long
    // explanation is accepted by the form and rejected on submit.
    maxlength: 500,
  },
  status: {
    type: String,
    enum: ['pending', 'resolved', 'dismissed'],
    default: 'pending',
  },
}, { timestamps: true });

module.exports = mongoose.model('Report', reportSchema);