const mongoose = require('mongoose');

const listingSchema = new mongoose.Schema({
  seller: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  title: {
    type: String,
    required: true,
    trim: true,
    maxlength: 150,
  },
  description: {
    type: String,
    required: true,
    maxlength: 2000,
  },
  price: {
    type: Number,
    required: true,
    min: 0,
  },
  originalPrice: {
    type: Number,
    min: 0,
  },
  currency: {
    type: String,
    default: 'USD',
  },
  images: [{
    type: String,
  }],
  videoUrl: {
    type: String,
    default: '',
  },
  category: {
    type: String,
    required: true,
    enum: ['Women', 'Men', 'Kids', 'Electronics', 'Home', 'Beauty', 'Accessories', 'Clothing'],
  },
  brand: {
    type: String,
    trim: true,
  },
  size: {
    type: String,
  },
  condition: {
    type: String,
    required: true,
    enum: ['New with tags', 'New without tags', 'Good', 'Fair', 'Poor'],
  },
  color: {
    type: String,
  },
  // Weight and shipping
  weight: {
    type: Number,
    default: 0.5,
    min: 0.1,
  },
  weightUnit: {
    type: String,
    enum: ['kg', 'lb', 'oz'],
    default: 'kg',
  },
  dimensions: {
    length: { type: Number, default: 0 },
    width: { type: Number, default: 0 },
    height: { type: Number, default: 0 },
    unit: { type: String, default: 'cm', enum: ['cm', 'in'] },
  },
  // Shipping options
  shipping: {
    domestic: { type: Boolean, default: true },
    international: { type: Boolean, default: false },
    freeShipping: { type: Boolean, default: false },
    shippingCost: { type: Number, default: 0 },
    estimatedDays: { type: String, default: '3-5' },
    carrier: { type: String, default: '' },
  },
  // Origin country (where item ships from). Normalised so the domestic-only
  // catalog filter compares one canonical form ('us' and 'US' are the same
  // market) instead of silently hiding a seller's own-country listing.
  shipsFrom: {
    type: String,
    default: 'US',
    uppercase: true,
    trim: true,
  },
  // Payment breakdown (calculated on purchase)
  paymentBreakdown: {
    sellerEarnings: { type: Number, default: 0 },
    platformFee: { type: Number, default: 0 },
    platformFeePercent: { type: Number, default: 8 },
    shippingCost: { type: Number, default: 0 },
    buyerTotal: { type: Number, default: 0 },
  },
  likes: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  likesCount: {
    type: Number,
    default: 0,
    min: 0,
  },
  comments: [{
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    text: { type: String, required: true },
    createdAt: { type: Date, default: Date.now },
  }],
  shares: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  // Listing status: draft (hidden), active (visible), sold (purchased),
  // deleted (soft-deleted with the seller's account; never publicly served).
  // 'deleted' was already written by DELETE /api/auth/account, but was missing
  // from this enum — any later save() of such a document threw a
  // ValidationError.
  status: {
    type: String,
    enum: ['draft', 'active', 'sold', 'deleted'],
    default: 'active',
  },
  // True when an admin suspension hid this listing. Unsuspend restores only
  // listings carrying this marker, so the seller's own drafts stay drafts.
  suspensionPaused: {
    type: Boolean,
    default: false,
  },
  // Admin removal is a soft delete: order history, vendor rows and payouts must
  // keep resolving the listing after it is taken out of the catalog.
  adminDeletedAt: {
    type: Date,
    default: null,
  },
  adminDeletedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  // True when seller moderation hid this listing (invalid or missing ship-from
  // address). A valid address restores only rows carrying this marker.
  moderationHidden: {
    type: Boolean,
    default: false,
  },
  sold: {
    type: Boolean,
    default: false,
  },
  available: {
    type: Boolean,
    default: true,
  },
  // Auto-expiration: listings expire after this date
  expiresAt: {
    type: Date,
  },
  // Inventory management
  quantity: {
    type: Number,
    default: 1,
    min: 0,
  },
  quantitySold: {
    type: Number,
    default: 0,
  },
  // Reserved inventory (items in active checkout carts)
  // Prevents overselling when multiple buyers are checking out simultaneously
  reserved: {
    type: Number,
    default: 0,
    min: 0,
  },
  // Actual shipping cost (set after label purchase by seller)
  // If actual > estimated, seller pays the difference
  actualShippingCost: {
    type: Number,
    default: 0,
  },
  actualShippingCarrier: {
    type: String,
    default: '',
  },
  shippingCostPaidBy: {
    type: String,
    enum: ['seller', 'buyer', 'platform'],
    default: 'seller',
    // 'seller' = seller pays difference if actual > estimated
    // 'buyer' = buyer pays actual cost at checkout
    // 'platform' = platform covers the difference
  },
  // Boost/promotion system
  boost: {
    active: { type: Boolean, default: false },
    tier: { type: String, enum: ['standard', 'premium', 'elite', ''], default: '' },
    startDate: { type: Date },
    endDate: { type: Date },
    durationDays: { type: Number, default: 14 },
    fee: { type: Number, default: 0 },
    priorityScore: { type: Number, default: 0 },
    // Feature 3 — who boosted this listing:
    //   'listing' → individual boost (default; also after shop revert)
    //   'shop'    → boost applied ONLY by the seller's "boost whole shop"
    //   'both'    → individually boosted AND shop-boosted
    source: { type: String, enum: ['listing', 'shop', 'both', ''], default: 'listing' },
    // Set when the seller bought an individual boost for THIS listing
    // (never flipped by the shop-toggle materializer — drives source).
    individuallyBoosted: { type: Boolean, default: false },
    // Set when the shop toggle materialized onto this listing.
    shopBoostApplied: { type: Boolean, default: false },
    // Pre-shop values so a 'both' listing can revert cleanly.
    originalTier: { type: String, default: '' },
    originalPriorityScore: { type: Number, default: 0 },
    // ITEM-LEVEL BOOST FEE LEDGER
    // Boost fees are tied to THIS listing only — never cross-subsidized
    // from a seller's other earnings. Every sale adds to `owed`; every
    // completed order moves `owed → collected`; every cancelled/refunded
    // order moves `owed → reversed` so the seller loses nothing and the
    // platform never books revenue for a sale that didn't finish.
    feeLedger: {
      // Fees owed from active sales of this listing (incremented at sale)
      owed: { type: Number, default: 0 },
      // Fees finalized when the order completed (platform revenue)
      collected: { type: Number, default: 0 },
      // Fees reversed because the order was cancelled / returned / refunded
      reversed: { type: Number, default: 0 },
    },
  },
  views: {
    type: Number,
    default: 0,
  },
  featured: {
    type: Boolean,
    default: false,
  },
  // Track when offers were shared to likers
  offerSharedAt: {
    type: Date,
  },
  // Feature 4 — Auto-respond / enterprise auto-offer.
  // Sellers set a LEAST price they will accept. When enabled:
  //   - offers >= least price are auto-accepted
  //   - offers < least price are auto-countered to the least price
  //   - (optional) likers automatically receive an accepted offer at the
  //     least price
  // The least price is always expressed in the listing's currency.
  autoRespond: {
    enabled: { type: Boolean, default: false },
    minPrice: { type: Number, min: 0, default: 0 },
    currency: { type: String, default: 'USD' },
    autoOfferToLikers: { type: Boolean, default: false },
    message: { type: String, default: '', maxlength: 200 },
  },
}, { timestamps: true });

// Performance indexes
listingSchema.index({ title: 'text', brand: 'text' });
listingSchema.index({ available: 1, sold: 1, createdAt: -1 });
listingSchema.index({ available: 1, sold: 1, category: 1, price: 1 });
listingSchema.index({ seller: 1, sold: 1, createdAt: -1 });
listingSchema.index({ category: 1, available: 1, sold: 1, price: 1 });
listingSchema.index({ shipsFrom: 1 });
listingSchema.index({ currency: 1 });
listingSchema.index({ quantity: 1, available: 1 });
listingSchema.index({ 'boost.active': 1, 'boost.endDate': 1 });
listingSchema.index({ 'boost.priorityScore': -1 });
listingSchema.index({ likesCount: -1 });

// The public marketplace counters are cached per market; any write to a listing
// can change them, so they are dropped here rather than remembered by every
// write path (create, publish, pause, sell, moderate, delete). Lazy require plus
// a swallow: a cache can never be allowed to break a listing write.
const dropMarketStats = () => {
  try {
    require('../services/marketplaceStatsCache').clear();
  } catch (e) { /* cache is optional */ }
};
listingSchema.post('save', dropMarketStats);
listingSchema.post('insertMany', dropMarketStats);
listingSchema.post('findOneAndUpdate', dropMarketStats);
listingSchema.post('findOneAndDelete', dropMarketStats);
listingSchema.post('updateOne', dropMarketStats);
listingSchema.post('updateMany', dropMarketStats);
// deleteOne runs as DOCUMENT middleware when a route calls listing.deleteOne()
// (the seller delete path) and as QUERY middleware for Model.deleteOne(); both
// shapes must bust the counters.
listingSchema.post('deleteOne', { document: true, query: false }, dropMarketStats);
listingSchema.post('deleteOne', { query: true, document: false }, dropMarketStats);
listingSchema.post('deleteMany', { query: true, document: false }, dropMarketStats);

module.exports = mongoose.model('Listing', listingSchema);