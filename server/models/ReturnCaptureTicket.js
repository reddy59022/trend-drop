const mongoose = require('mongoose');

/**
 * A short-lived, single-use permission to capture return evidence.
 *
 * Return photos can only be submitted while a ticket issued to this buyer for
 * this item is open, so a buyer cannot attach a stock photo, a photo of another
 * purchase, or a picture downloaded from the listing itself. The ticket also
 * carries the nonce burned into the photo's watermark, tying the pixels to this
 * particular request.
 */
const returnCaptureTicketSchema = new mongoose.Schema({
  buyer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', required: true, index: true },
  nonce: { type: String, required: true, unique: true },
  issuedAt: { type: Date, default: Date.now },
  // Mongo drops the document once the window closes, so an old ticket can never
  // be resurrected by a slow request.
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
  usedAt: { type: Date, default: null },
});

module.exports = mongoose.model('ReturnCaptureTicket', returnCaptureTicketSchema);
