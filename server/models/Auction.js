const mongoose = require('mongoose');

const auctionSchema = new mongoose.Schema({
  listing: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Listing',
    required: true,
    unique: true,
  },
  seller: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  startTime: {
    type: Date,
    required: true,
  },
  endTime: {
    type: Date,
    required: true,
  },
  reservePrice: {
    type: Number,
    default: 0,
  },
  currency: {
    type: String,
    default: 'USD',
    uppercase: true,
    trim: true,
  },
  currentBid: {
    type: Number,
    default: 0,
    // The standing bid is what the winner pays: a negative one would make the
    // platform owe the buyer money.
    min: 0,
  },
  // Smallest step a new bid must clear, in the auction's currency (¥100 for a
  // yen lot, €5 for a euro one). A hardcoded +1 made a ¥30000 lot advance by a
  // single yen while a €10 lot advanced by 10% of its price.
  minBidIncrement: {
    type: Number,
    default: 1,
    min: 0,
  },
  status: {
    type: String,
    enum: ['scheduled', 'active', 'closed', 'cancelled'],
    default: 'scheduled',
  },
  // Cron may mark an auction closed before the winner/order finalization
  // endpoint runs. Keep that intermediate state distinguishable from a
  // fully finalized close so the endpoint can safely complete it.
  closeFinalized: {
    type: Boolean,
    // Existing closed auctions predate this field and are already finalized.
    // Cron explicitly writes false for its intermediate state.
    default: true,
  },
  // Short lease that serializes concurrent /close requests. Only the holder
  // may pick a winner and create the order; everyone else gets 409. The lease
  // is released explicitly on success/failure and expires on its own if the
  // process dies mid-close.
  closeLease: {
    token: { type: String, default: null },
    expiresAt: { type: Date, default: null },
  },
  bids: [{
    bidder: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    amount: {
      type: Number,
      required: true,
    },
    currency: {
      type: String,
      default: 'USD',
      uppercase: true,
      trim: true,
    },
    // The card hold that made this bid binding (see models/AuctionBidAuthorization).
    paymentIntentId: { type: String, default: '' },
    authorizationTotal: { type: Number, default: 0 },
    shippingCost: { type: Number, default: 0 },
    buyerProtectionFee: { type: Number, default: 0 },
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
    timestamp: {
      type: Date,
      default: Date.now,
    },
  }],
  winner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  winningBid: {
    type: Number,
    default: 0,
  },
  winningCurrency: {
    type: String,
    default: 'USD',
    uppercase: true,
    trim: true,
  },
  // Presence dedupe for the live viewer count. A client polling the stream
  // endpoint is ONE viewer, not one viewer per request. Bounded, internal only
  // (`select: false`) so presence keys never reach a buyer/seller payload.
  streamViewers: {
    type: [{
      key: { type: String },
      seenAt: { type: Date },
    }],
    default: [],
    select: false,
  },
  // Back-off marker for the failed-winner-charge retry job.
  chargeRetriedAt: { type: Date, default: null },
  // Live video streaming info (client-side WebRTC, zero server load)
  streamInfo: {
    streamId: { type: String, default: null },
    sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    isLive: { type: Boolean, default: false },
    viewerCount: { type: Number, default: 0 },
  },
}, { timestamps: true });

// Indexes
auctionSchema.index({ seller: 1, createdAt: -1 });
auctionSchema.index({ status: 1 });
auctionSchema.index({ endTime: 1 });

module.exports = mongoose.model('Auction', auctionSchema);