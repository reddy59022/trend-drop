const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema({
  participants: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  listing: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Listing',
    required: true,
  },
  // Deterministic identity for "this buyer + this seller + this listing".
  // A unique index makes concurrent first messages join one thread instead of
  // creating duplicate conversations.
  threadKey: {
    type: String,
  },
  messages: [{
    sender: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    // Mirrors MAX_MESSAGE_LENGTH in routes/messages.js: the route refuses a
    // longer body, so the schema must not accept one written by any other path.
    text: { type: String, required: true, maxlength: 5000 },
    read: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
  }],
}, { timestamps: true });

messageSchema.index({ participants: 1, updatedAt: -1 });
messageSchema.index({ 'messages.read': 1 });
messageSchema.index({ listing: 1 });
messageSchema.index({ threadKey: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('Message', messageSchema);