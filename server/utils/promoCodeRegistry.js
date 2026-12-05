const mongoose = require('mongoose');
const PromoCodeClaim = require('../models/PromoCodeClaim');
const Promo = require('../models/Promo');
const { normalizePromoCode } = require('./promoScope');

// That a create is allowed to proceed at all is decided by `reserve`, which
// runs on a single document, so no read-then-write window exists.
//
// The reservation is not the promo. Both survive independently on purpose:
//   - the claim makes the CODE unique platform-wide (what the buyer experience
//     needs — one code, one seller);
//   - the promo document keeps the discount rules.
// That split is what lets legacy canvases (two sellers holding the same code
// from before this rule) keep being resolved per cart by utils/promoScope,
// while no NEW duplicate can ever be created.
// A dead attempt (deploy restart mid-create) must not own a code forever.
const RESERVATION_STALE_MS = 10 * 60 * 1000;

/**
 * Take ownership of a promo code for one create attempt.
 *
 * @returns {{ok: true, code: string, token: ObjectId, existingPromo: object|null}
 *          |{ok: false, code: string, reason: 'invalid'|'taken'}}
 */
async function reservePromoCode(rawCode, sellerId, { now = Date.now() } = {}) {
  const code = normalizePromoCode(rawCode);
  if (!code) return { ok: false, code, reason: 'invalid' };

  const token = new mongoose.Types.ObjectId();
  const staleBefore = new Date(now - RESERVATION_STALE_MS);
  let claim;
  try {
    claim = await PromoCodeClaim.findOneAndUpdate(
      {
        _id: code,
        $or: [
          // Never claimed (legacy code, or the very first create).
          { token: { $exists: false } },
          { token: null },
          // A previous attempt died before binding a promo.
          { reservedAt: { $not: { $gte: staleBefore } } },
        ],
      },
      { $set: { seller: sellerId, token, reservedAt: new Date(now) } },
      { upsert: true, new: true },
    );
  } catch (error) {
    // The upsert lost the insert race: another create owns this code.
    if (error.code === 11000) return { ok: false, code, reason: 'taken' };
    throw error;
  }
  if (!claim || String(claim.token) !== String(token)) {
    return { ok: false, code, reason: 'taken' };
  }

  // The claim now guards the code, so this read cannot race another creator.
  // A code that already exists (including one of the caller's own) is taken:
  // creating it again would produce a duplicate the checkout cannot resolve.
  const existingPromo = await Promo.findOne({ code }).select('_id seller').lean();
  if (existingPromo) {
    await releasePromoCode(code, sellerId, token);
    return { ok: false, code, reason: 'taken' };
  }
  return { ok: true, code, token };
}

/**
 * Bind the reservation to the promo document that now owns the code.
 *
 * @returns {boolean} false when the reservation was no longer this attempt's,
 *   i.e. the bind changed nothing. The caller must then free the claim: leaving
 *   an unbound reservation behind would read as an abandoned create and could
 *   later be taken over, while the promo it failed to record already owns the
 *   code.
 */
async function bindPromoCode(code, sellerId, token, promoId) {
  const result = await PromoCodeClaim.updateOne(
    { _id: code, seller: sellerId, token },
    { $set: { promo: promoId, token: null } },
  );
  return Boolean(result && (result.matchedCount ?? result.n) === 1);
}

/**
 * Give a reservation back (failed create). Only this attempt's token may be
 * released, so a retry that already took over is never freed by a late loser.
 */
async function releasePromoCode(code, sellerId, token) {
  try {
    await PromoCodeClaim.deleteOne({ _id: normalizePromoCode(code), seller: sellerId, token, promo: null });
  } catch (error) {
    console.error(`Failed to release promo code reservation ${code}:`, error.message);
  }
}

/**
 * Free a code when its promo is deleted, so the seller can reuse the name
 * (deleting a code always allowed recreating it).
 */
async function releasePromoCodeOwnership(promo) {
  if (!promo) return;
  try {
    await PromoCodeClaim.deleteOne({ _id: normalizePromoCode(promo.code), promo: promo._id });
  } catch (error) {
    console.error(`Failed to release promo code ownership ${promo.code}:`, error.message);
  }
}

module.exports = {
  reservePromoCode,
  bindPromoCode,
  releasePromoCode,
  releasePromoCodeOwnership,
  RESERVATION_STALE_MS,
};
