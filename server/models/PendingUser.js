const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { bcryptRounds } = require('../config/hashing');

// Schema for temporarily storing user registration data before email verification.
// Once the verification token is validated, a proper User document will be created
// and this pending entry will be removed.
const PendingUserSchema = new mongoose.Schema({
  name: { type: String, required: true },
  // Normalised exactly like User.email: 'Ada@Example.com' and 'ada@example.com'
  // are one address, and storing them as two let the second registration sit
  // pending until verification failed on the User unique index.
  email: { type: String, required: true, unique: true, trim: true, lowercase: true, maxlength: 254 },
  // Password is hashed with bcrypt before persistence (never stored in plaintext).
  password: { type: String, required: true },
  avatar: { type: String, default: '' },
  verificationToken: { type: String, required: true },
  // expiresAt drives a MongoDB TTL index so unverified registrations are
  // auto-removed 24h after creation (mirrors verificationTokenExpires).
  expiresAt: { type: Date, required: true },
  // Backwards-compatible alias used by verification lookups.
  verificationTokenExpires: { type: Date },
  // Country selected at registration (Feature 1: market availability).
  // Propagated to the User document on email verification.
  country: { type: String, default: 'US', maxlength: 2 },
  // Referral code supplied by a shared /register?ref=... link. It is applied
  // only after the email is verified, so an attacker cannot reserve or credit
  // a referral for an address they do not control.
  referralCode: { type: String, default: '', uppercase: true, trim: true, maxlength: 32 },
  // Consent is captured before an account is created and carried through
  // verification so the final User has an auditable acceptance boundary.
  legalConsent: {
    termsVersion: { type: String, default: null },
    privacyVersion: { type: String, default: null },
    buyerVersion: { type: String, default: null },
    sellerVersion: { type: String, default: null },
    acceptedAt: { type: Date, default: null },
    ageConfirmed: { type: Boolean, default: false },
  },
}, { timestamps: true });

// Hash the password whenever it is set/changed on a PendingUser document.
// The User model skips re-hashing when the pending hash is copied over
// (see User._skipPasswordHash flag), so the stored bcrypt hash is never
// double-hashed.
PendingUserSchema.pre('save', async function (next) {
  if (!this.isModified('password') || !this.password) return next();
  // Guard: never hash an already-hashed bcrypt string.
  if (typeof this.password === 'string' && this.password.startsWith('$2')) return next();
  try {
    // Same test-only cost knob as User (config/hashing.js): production is 10.
    const salt = await bcrypt.genSalt(bcryptRounds());
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (err) {
    next(err);
  }
});

// Auto-expire pending users 24 hours after creation.
PendingUserSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// Keep lookups fast.
PendingUserSchema.index({ verificationToken: 1 });
PendingUserSchema.index({ email: 1 });

module.exports = mongoose.model('PendingUser', PendingUserSchema);
