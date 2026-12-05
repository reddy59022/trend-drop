const Promo = require('../models/Promo');

// One checkout can combine several sellers, but a promo code still belongs to
// exactly one seller. Resolving the code against the sellers actually present
// in the cart is what keeps a code from ever discounting another seller's lines
// (or from randomly picking the wrong seller's promo when legacy data holds the
// same code twice).
const normalizePromoCode = (code) => String(code || '').trim().toUpperCase();

/**
 * @returns {{promo: object|null, ambiguous: boolean}}
 *   ambiguous = the code exists for more than one seller in this cart, so no
 *   single seller can be chosen without guessing.
 */
async function findPromoForCart(rawCode, sellerIds) {
  const code = normalizePromoCode(rawCode);
  if (!code) return { promo: null, ambiguous: false };

  const promos = await Promo.find({
    code,
    isActive: true,
    $or: [
      { expiresAt: { $exists: false } },
      { expiresAt: null },
      { expiresAt: { $gt: new Date() } },
    ],
  });
  if (promos.length === 0) return { promo: null, ambiguous: false };

  const cartSellerIds = new Set((sellerIds || []).filter(Boolean).map(String));
  const owned = promos.filter((promo) => cartSellerIds.has(String(promo.seller)));
  if (owned.length === 1) return { promo: owned[0], ambiguous: false };
  if (owned.length === 0) {
    // The code exists but its owner has nothing in this cart. Keep the explicit
    // "does not apply" response instead of silently charging full price.
    return { promo: promos[0], ambiguous: false };
  }
  return { promo: null, ambiguous: true };
}

module.exports = { findPromoForCart, normalizePromoCode };
