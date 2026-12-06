const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { bcryptRounds } = require('../config/hashing');

const userSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 50,
  },
  email: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    lowercase: true,
    // RFC 5321 caps a full address at 254 characters; an unbounded value is
    // storage no mail provider can ever deliver to.
    maxlength: 254,
  },
  password: {
    type: String,
    minlength: 6,
  },
  // Immutable legal versions accepted by this account. Detailed audit records
  // live in LegalAcceptance; these fields make current-session enforcement O(1).
  legalConsent: {
    termsVersion: { type: String, default: null },
    privacyVersion: { type: String, default: null },
    buyerVersion: { type: String, default: null },
    sellerVersion: { type: String, default: null },
    acceptedAt: { type: Date, default: null },
    country: { type: String, default: null, uppercase: true, maxlength: 2 },
  },
  ageConfirmed: { type: Boolean, default: false },
  // A buyer can be attributed to exactly one referral code. This flag is set
  // atomically so two different codes cannot both claim the same account.
  referralApplied: { type: Boolean, default: false },
  referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  // Role to restore when a suspension is lifted. Suspending used to
  // overwrite roles with 'suspended', and unsuspending always wrote 'user',
  // silently demoting a suspended moderator or admin.
  previousRole: { type: String, enum: ['', 'user', 'moderator', 'admin', 'legal_counsel'], default: '' },
  // Email verification
  emailVerified: {
    type: Boolean,
    default: false,
  },
  verificationToken: {
    type: String,
    default: null,
  },
  verificationTokenExpires: {
    type: Date,
    default: null,
  },
  // Password reset credentials are deliberately separate from email
  // verification tokens. Sharing one field let a reset link verify an
  // unverified email and let a verification link reset the password.
  passwordResetToken: {
    type: String,
    default: null,
  },
  passwordResetExpires: {
    type: Date,
    default: null,
  },
// Google OAuth
   googleId: {
     type: String,
     default: null,
   },
   // Apple Sign-In
   appleId: {
     type: String,
     default: null,
   },
   // Facebook Login
   facebookId: {
     type: String,
     default: null,
   },
  role: {
    type: String,
    enum: ['user', 'admin', 'moderator', 'legal_counsel', 'suspended'],
    default: 'user',
  },
  // Session generation. Every JWT carries the value it was signed with; a
  // password reset increments this so tokens minted before the reset stop
  // working immediately instead of remaining valid for their full 30 days.
  tokenVersion: {
    type: Number,
    default: 0,
  },
  // Accounts are anonymized, not hard-deleted: transaction/order history must
  // keep a resolvable seller reference for buyers, payouts and audits.
  deletedAt: {
    type: Date,
    default: null,
  },
  authProvider: {
    type: String,
    enum: ['email', 'google', 'apple', 'facebook', 'guest'],
    default: 'email',
  },
  avatar: {
    type: String,
    default: '',
  },
  bio: {
    type: String,
    default: '',
    maxlength: 500,
  },
  // Global fields
  country: {
    type: String,
    default: 'US',
    maxlength: 2,
  },
  phone: {
    type: String,
    default: '',
  },
  phoneCode: {
    type: String,
    default: '+1',
  },
  currency: {
    type: String,
    default: 'USD',
  },
  language: {
    type: String,
    default: 'en',
  },
  // Verified seller badge (Poshmark/Depop standard)
  isVerified: {
    type: Boolean,
    default: false,
  },
  // Social media links (Poshmark/Depop standard)
  socialLinks: {
    instagram: { type: String, default: '' },
    tiktok: { type: String, default: '' },
    pinterest: { type: String, default: '' },
    youtube: { type: String, default: '' },
    twitter: { type: String, default: '' },
    facebook: { type: String, default: '' },
  },
  // Seller store customization
  store: {
    banner: { type: String, default: '' },
    logo: { type: String, default: '' },
    colorTheme: { type: String, default: '' },
    tagline: { type: String, default: '', maxlength: 200 },
    returnPolicy: { type: String, default: '' },
  },
  // Shipping address
  shippingAddress: {
    fullName: { type: String, default: '' },
    street1: { type: String, default: '' },
    // Legacy accounts saved `street`/`zip` instead of street1/postalCode.
    // Keep them in the schema so Mongoose does not discard the only copy of
    // the seller's origin street when a label is purchased.
    street: { type: String, default: '' },
    street2: { type: String, default: '' },
    city: { type: String, default: '' },
    state: { type: String, default: '' },
    postalCode: { type: String, default: '' },
    zip: { type: String, default: '' },
    country: { type: String, default: 'US' },
    phone: { type: String, default: '' },
  },
  // Seller onboarding tracking (v21.0)
  onboarding: {
    completed: { type: Boolean, default: false },
    currentStep: { type: Number, default: 0 },
    completedAt: { type: Date, default: null },
    steps: {
      profileSetup: { completed: { type: Boolean, default: false }, completedAt: { type: Date, default: null } },
      firstListing: { completed: { type: Boolean, default: false }, completedAt: { type: Date, default: null } },
      shippingSetup: { completed: { type: Boolean, default: false }, completedAt: { type: Date, default: null } },
      paymentSetup: { completed: { type: Boolean, default: false }, completedAt: { type: Date, default: null } },
      tipsReview: { completed: { type: Boolean, default: false }, completedAt: { type: Date, default: null } },
      // Optional enterprise identity step: completed by submitting KYC
      // documents (routes/verification.js), never by a generic step call.
      identityVerification: { completed: { type: Boolean, default: false }, completedAt: { type: Date, default: null } },
    },
  },
  // Seller integrity state, managed by the server only. `suspicious` and
  // `spam` take a closet offline: listings are hidden and new ones cannot be
  // published until a reviewer (or a valid ship-from address) clears it.
  moderation: {
    status: { type: String, enum: ['clear', 'suspicious', 'spam'], default: 'clear' },
    reason: { type: String, default: '' },
    detail: { type: String, default: '' },
    flaggedAt: { type: Date, default: null },
    flaggedBy: { type: String, default: '' },
    clearedAt: { type: Date, default: null },
    hiddenListingsAt: { type: Date, default: null },
    invalidShipFromAttempts: { type: Number, default: 0 },
    // Seller probation: a buyer issue on one of a new seller's first orders
    // auto-flags the account and hides the closet. Only an admin review can
    // clear it; a ship-from address fix must never bypass that.
    autoFlagged: { type: Boolean, default: false },
    requiresAdminReview: { type: Boolean, default: false },
    review: {
      state: { type: String, enum: ['none', 'pending', 'cleared', 'upheld'], default: 'none' },
      issueType: { type: String, default: '' },
      orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', default: null },
      buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      orderNumber: { type: Number, default: 0 },
      triggeredAt: { type: Date, default: null },
      reviewedAt: { type: Date, default: null },
      reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      note: { type: String, default: '' },
    },
    // Bounded audit trail of every issue that contributed to the flag.
    issueEvidence: [{
      issueType: { type: String, default: '' },
      orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', default: null },
      buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      detail: { type: String, default: '' },
      at: { type: Date, default: Date.now },
    }],
  },
  // Seller balance / payout info
  balance: {
    available: { type: Number, default: 0 },
    pending: { type: Number, default: 0 },
    totalEarned: { type: Number, default: 0 },
    // Rolling reserve: 10% of earnings held for 60 days to protect against chargebacks
    reserve: { type: Number, default: 0 },
    // Track when each reserve amount becomes available
    reserveReleaseDate: [{
      amount: { type: Number, required: true },
      releaseDate: { type: Date, required: true },
      transactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction' },
    }],
    totalPaidOut: { type: Number, default: 0 },
    // Transaction ids whose pending → available release has already been applied
    // to this balance. It is the exactly-once gate for order settlement: the
    // marker and the balance change are written by one atomic update, so a
    // retried cron run or a double-clicked "complete order" cannot pay the
    // seller a second time. Strings (not ObjectIds): pipeline updates are
    // applied verbatim, so a cast applied on only one side of the comparison
    // would silently fail to match.
    settledTransactions: [{ type: String }],
    // Transaction ids whose LOST-chargeback settlement (ledger debit, sales
    // stat reversal, seller notification) has already been applied. Like
    // settledTransactions it is written in the same atomic update as the
    // money/stat changes, so a webhook replay after a crash between the status
    // claim and those effects completes them exactly once.
    chargebackSettlements: [{ type: String }],
    currency: { type: String, default: 'USD' },
  },
  // Stripe Connect account used for real seller payouts. processSellerPayout
  // reads this field, but it was missing from the schema, so any connect
  // account written by onboarding was silently dropped by Mongoose (and the
  // payout path always fell through to the simulated transfer).
  stripeAccountId: {
    type: String,
    default: null,
  },
  payoutMethod: {
    type: { type: String, enum: ['paypal', 'bank', 'stripe', ''], default: '' },
    paypalEmail: { type: String, default: '' },
    bankName: { type: String, default: '' },
    accountNumber: { type: String, default: '' },
    routingNumber: { type: String, default: '' },
    accountHolder: { type: String, default: '' },
  },
  // Platform stats
  stats: {
    totalSales: { type: Number, default: 0 },
    totalPurchases: { type: Number, default: 0 },
    totalListings: { type: Number, default: 0 },
    avgRating: { type: Number, default: 0 },
    ratingCount: { type: Number, default: 0 },
    responseRate: { type: Number, default: 100 },
    shipTime: { type: Number, default: 3 },
    strikes: { type: Number, default: 0 },
  },
  followers: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  following: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  closetName: {
    type: String,
    default: '',
  },
  location: {
    type: String,
    default: '',
  },
  notifications: [{
    type: { type: String, enum: ['like', 'follow', 'comment', 'offer', 'sale', 'share', 'purchase', 'shipping', 'review', 'payout', 'priceDrop', 'restock', 'return', 'refund', 'dispute', 'system'] },
    from: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    listing: { type: mongoose.Schema.Types.ObjectId, ref: 'Listing' },
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction' },
    message: String,
    read: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
  }],
}, {
  timestamps: true,
  toJSON: { virtuals: true, transform: stripSensitiveUserFields },
  toObject: { virtuals: true, transform: stripSensitiveUserFields },
});

// Never serialize credential material. PUT /api/auth/profile and
// PUT /api/auth/avatar return the user document directly; without this
// transform those responses carried the bcrypt password hash and the live
// email-verification token.
function stripSensitiveUserFields(_doc, ret) {
  delete ret.password;
  delete ret.verificationToken;
  delete ret.verificationTokenExpires;
  delete ret.passwordResetToken;
  delete ret.passwordResetExpires;
  return ret;
}

// Virtual 'id' field for client compatibility
userSchema.virtual('id').get(function () {
  return this._id.toHexString();
});

// Performance indexes
userSchema.index({ email: 1 });
userSchema.index({ name: 'text' });
userSchema.index({ 'notifications.read': 1, 'notifications.createdAt': -1 });
userSchema.index({ country: 1 });

// LEGACY-DATA SANITIZER (production seed-schema mismatch fix): legacy seed
// docs inserted raw into Mongo carry shapes the production schema no longer
// accepts (object `location`, string `payoutMethod`, unknown flat fields).
// MUST run pre-VALIDATE (not pre-save): Mongoose runs `pre('validate')` →
// `validate()` → `pre('save')`, and a cast failure during `validate()` aborts
// the save before `pre('save')` ever executes. Worse, Mongoose 7 CACHES the
// failed cast in `$errors.location.value` and rethrows it on every retry, so
// even a subsequent `pre('save')` never runs. Flattening here — BEFORE the
// first validation — prevents the cast error entirely and also self-heals an
// already-poisoned in-memory doc by clearing the stale cached error.
userSchema.pre('validate', function (next) {
  try {
    // --- location: legacy seeds store { city, state, country }; schema is String ---
    let rawLoc = this.get('location');
    if (!rawLoc || typeof rawLoc !== 'object' || Array.isArray(rawLoc)) {
      // Mongoose 7 quirk: a type-mismatched raw value that failed init/save
      // casting is cached in $errors.location.value (not hydrated into _doc).
      // Recover it from there so we can still flatten it to a valid string.
      const cached = this.$errors && this.$errors.location && this.$errors.location.value;
      if (cached && typeof cached === 'object' && !Array.isArray(cached)) rawLoc = cached;
    }
    if (rawLoc && typeof rawLoc === 'object' && !Array.isArray(rawLoc)) {
      const parts = [rawLoc.city, rawLoc.state, rawLoc.country].filter(Boolean);
      const flat = parts.join(', ');
      if (this._doc) {
        this._doc.location = flat;
        // Direct `this.set()` can throw at cast-time (Mongoose tries to cast
        // immediately against the still-poisoned path) — but even when it
        // succeeds it may not mark the path dirty because the original value
        // never hydrated. markModified() forces Mongoose to $set location to
        // the new string during save. Critical: without it, save() writes
        // nothing for location and the raw object stays in the DB.
        try { this.set('location', flat); } catch (e) { /* handled by markModified */ }
        try { this.markModified('location'); } catch (e) { /* ignore */ }
      }
      // Drop the stale cached cast error so validation re-runs on the fixed value.
      if (this.$errors && this.$errors.location) delete this.$errors.location;
      if (this.$__ && this.$__.validationError && this.$__.validationError.errors) {
        delete this.$__.validationError.errors.location;
      }
    }

    // --- payoutMethod: legacy string OR object-with-unknown-paths ---
    const pm = this.get('payoutMethod');
    if (typeof pm === 'string') {
      this.set('payoutMethod', pm ? { type: 'stripe' } : { type: '' });
    } else if (pm && typeof pm === 'object' && !Array.isArray(pm) && 'details' in pm) {
      const d = pm.details || {};
      const clean = { type: pm.type };
      if (d.accountNumber) clean.accountNumber = String(d.accountNumber);
      if (d.routingNumber) clean.routingNumber = String(d.routingNumber);
      if (d.accountHolderName) clean.accountHolder = String(d.accountHolderName);
      if (this._doc) this._doc.payoutMethod = clean;
      this.set('payoutMethod', clean);
    }
  } catch (e) { /* never block save on sanitizer */ }
  next();
});

userSchema.pre('save', async function (next) {
  // LEGACY-DATA SANITIZER (production seed-schema mismatch fix): legacy seed
  // docs inserted raw into Mongo carry shapes the production schema no longer
  // accepts (object `location`, string `payoutMethod`, unknown flat fields).
  // Any money flow that loads + saves such a user (checkout, payouts, cancel)
  // would otherwise 500 on validation/cast. Coerce here so ONE fix covers
  // every current + future caller — no per-route patching needed.
  //
  // MONGOOSE 7 QUIRK (verified by local repro): a type-mismatched raw value
  // (object where schema says String) is NOT hydrated into _doc — init casts
  // it, the cast fails, and the raw value is cached ONLY in the document's
  // validation-error slot ($errors.location.value). save() re-validates that
  // cached error, so this.set()/direct _doc writes can never clear it. The
  // working repair is: flatten the cached raw object into location, then
  // DELETE the stale cached error (this.$errors.location) so validation
  // re-runs against the fixed value. Same for payoutMethod.details (a key
  // with no schema path): fold it into the real fields and drop the cache.
  try {
    const errs = this.$errors;
    if (errs && errs.location && errs.location.value && typeof errs.location.value === 'object') {
      const rawLoc = errs.location.value;
      const parts = [rawLoc.city, rawLoc.state, rawLoc.country].filter(Boolean);
      const flat = parts.join(', ');
      if (this._doc) this._doc.location = flat;
      try { this.set('location', flat); } catch (e) { /* fall through to cache clear */ }
      delete errs.location;
      if (this.$__ && this.$__.validationError && this.$__.validationError.errors) {
        delete this.$__.validationError.errors.location;
      }
    }
    const pm = this.get('payoutMethod');
    if (typeof pm === 'string') {
      this.set('payoutMethod', pm ? { type: 'stripe' } : { type: '' });
    } else if (pm && typeof pm === 'object' && !Array.isArray(pm)) {
      // Tests + clients sometimes send `details: {...}` (bank acct info);
      // schema has no `details` path, so strip it — otherwise strict-mode
      // saves throw "not in schema" ValidationError-adjacent failures on
      // User.create (e.g. sellerE2E createUser with payoutMethod.details).
      // NOTE: `details` is not in the schema so reading it requires _doc
      // access — this.get('payoutMethod') may return a subdoc without it.
      const rawPm = (this._doc && this._doc.payoutMethod) || {};
      if (rawPm && typeof rawPm === 'object' && 'details' in rawPm) {
        const d = rawPm.details || {};
        const clean = { type: pm.type };
        if (d.accountNumber) clean.accountNumber = String(d.accountNumber);
        if (d.routingNumber) clean.routingNumber = String(d.routingNumber);
        if (d.accountHolderName) clean.accountHolder = String(d.accountHolderName);
        if (this._doc) this._doc.payoutMethod = clean;
        this.set('payoutMethod', clean);
      }
    }
  } catch (e) { /* never block save on sanitizer */ }
  // Callers that already hold a bcrypt hash (e.g. verification flow copying
  // a PendingUser hash into a new User) set _skipPasswordHash to avoid
  // double-hashing.
  if (this._skipPasswordHash) return next();
  if (!this.isModified('password') || !this.password) return next();
  // Defense-in-depth: never hash an already-hashed bcrypt string.
  if (typeof this.password === 'string' && this.password.startsWith('$2')) return next();
  // Cost is 10 in production; the test suite hashes at a lower cost (see
  // config/hashing.js) so thousands of fixture users do not dominate runtime.
  const salt = await bcrypt.genSalt(bcryptRounds());
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

userSchema.methods.comparePassword = async function (candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

// Generate JWT token for the user (used in tests and elsewhere)
userSchema.methods.generateAuthToken = function () {
  const jwt = require('jsonwebtoken');
  const { getJwtSecret } = require('../config/security');
  // Token expiry consistent with other auth routes (30 days)
  return jwt.sign(
    { id: this._id, tv: this.tokenVersion || 0 },
    getJwtSecret(),
    { expiresIn: '30d' },
  );
};

module.exports = mongoose.model('User', userSchema);