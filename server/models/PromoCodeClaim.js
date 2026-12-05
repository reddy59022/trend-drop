const mongoose = require('mongoose');

// Platform-wide ownership of a promo CODE.
//
// A buyer types one code into a combined, multi-seller checkout, so a code can
// only ever belong to one seller. The promo document itself could not enforce
// that: its index is per (code, seller), so two sellers inserting "SAVE10" at
// the same moment both succeeded. A read-then-write `findOne` check loses that
// race, and a unique index on `code` alone cannot be built while legacy rows
// still hold duplicate codes.
//
// `_id` is the normalized code, and the `_id` index is unique in every MongoDB
// deployment, so one insert is the whole guard — no index build, no migration,
// no read-then-write window.
//
// `token` is the per-attempt reservation so two concurrent creates of the SAME
// code (even from the same seller) cannot both proceed:
//   claim  → set token; a competing create finds a live token and is rejected
//   bind   → set promo once the promo document exists
//   release→ delete the claim when creation failed (or the promo was deleted)
// A crashed attempt leaves its token behind, so an expired reservation can be
// taken over rather than blocking a code forever.
const promoCodeClaimSchema = new mongoose.Schema({
  // Normalized (trimmed, upper-cased) promo code.
  _id: {
    type: String,
    required: true,
  },
  seller: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  // The promo that now owns this code. Null while a create is in flight.
  promo: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Promo',
    default: null,
  },
  // Reservation nonce for the in-flight create.
  token: {
    type: mongoose.Schema.Types.ObjectId,
    default: null,
  },
  reservedAt: {
    type: Date,
    default: null,
  },
}, { timestamps: true });

promoCodeClaimSchema.index({ seller: 1 });
promoCodeClaimSchema.index({ promo: 1 });

module.exports = mongoose.model('PromoCodeClaim', promoCodeClaimSchema);
