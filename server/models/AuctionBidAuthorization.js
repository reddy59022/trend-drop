const mongoose = require('mongoose');

/**
 * A card hold created before an auction bid.
 *
 * Auctions are binding: a bidder may not bid without a confirmed card hold for
 * the full amount they would owe if they won — the bid plus the shipping label
 * the platform buys and the buyer-protection fee. The hold is stored here (not
 * only in PaymentIntent metadata) because the delivery address and the exact
 * money breakdown are needed when the auction closes and the hold is captured.
 *
 * One authorized hold per bid. A new (higher) bid creates a new hold, and the
 * previous one is released after the new bid is accepted. When the auction
 * closes, all holds except the winner's are released and the winner's is
 * captured automatically.
 */
const auctionBidAuthorizationSchema = new mongoose.Schema({
  auction: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Auction',
    required: true,
  },
  bidder: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  paymentIntentId: {
    type: String,
    required: true,
    unique: true,
  },
  bidAmount: {
    type: Number,
    required: true,
    min: 0,
  },
  shippingCost: {
    type: Number,
    default: 0,
    min: 0,
  },
  buyerProtectionFee: {
    type: Number,
    default: 0,
    min: 0,
  },
  totalAmount: {
    type: Number,
    required: true,
    min: 0,
  },
  currency: {
    type: String,
    required: true,
    uppercase: true,
    trim: true,
  },
  shippingAddress: {
    fullName: { type: String, default: '' },
    street1: { type: String, default: '' },
    street2: { type: String, default: '' },
    city: { type: String, default: '' },
    state: { type: String, default: '' },
    postalCode: { type: String, default: '' },
    country: { type: String, default: '' },
    phone: { type: String, default: '' },
  },
  status: {
    type: String,
    enum: ['authorized', 'released', 'captured', 'expired'],
    default: 'authorized',
  },
  releasedAt: { type: Date, default: null },
}, { timestamps: true });

auctionBidAuthorizationSchema.index({ auction: 1, bidder: 1, status: 1 });

module.exports = mongoose.model('AuctionBidAuthorization', auctionBidAuthorizationSchema);
