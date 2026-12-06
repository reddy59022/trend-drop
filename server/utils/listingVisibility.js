/**
 * Country-scoped catalog visibility (Feature 2 — international shopping flag).
 *
 * When INTERNATIONAL_SHOPPING_ENABLED is true, cross-border commerce is on and
 * every listing is discoverable everywhere. When it is false (the default),
 * a market is domestic-only: a visitor browsing from the US must see every US
 * listing and nothing that ships from another country — otherwise they can
 * discover, favourite and try to buy an item the checkout gate will refuse.
 *
 * The scope is derived from `resolveRequestCountry`, the same resolver the
 * region gate uses:
 *   1. IP evidence (CDN geo header / offline geoip lookup) — cannot be spoofed
 *      with a client hint,
 *   2. the authenticated user's profile country,
 *   3. an explicit X-Country-Code client hint (native apps).
 *
 * `shipsFrom` is the item's origin country: the value shown on the card, used
 * for shipping quotes and enforced by the checkout gate, so it is the single
 * authority for "which market is this item in".
 *
 * Fail-open: when no country can be resolved (private IP, unknown lookup), the
 * catalog is returned unscoped. This mirrors the documented region-gate policy
 * (commerce must never break because a geo lookup failed) and is safe because
 * checkout still refuses a cross-border purchase.
 */
const { isInternationalShippingEnabled } = require('../config/features');
const { getAllCountryCodes } = require('../config/countries');
const { resolveRequestCountry } = require('../middleware/marketAccess');

// Only a real market scopes the catalog. The hint only had to be two letters,
// so `X-Country-Code: ZZ` scoped the storefront to a market that does not
// exist and every catalog read answered with an empty list.
const COUNTRY_CODES = new Set(getAllCountryCodes());

const normalizeCountry = (value) => {
  const code = String(value || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) && COUNTRY_CODES.has(code) ? code : null;
};

/**
 * The ISO country whose listings this request may see, or null when the
 * catalog is unscoped (international shopping enabled, or country unknown).
 */
const visibilityCountry = async (req) => {
  if (isInternationalShippingEnabled()) return null;
  try {
    return normalizeCountry(await resolveRequestCountry(req));
  } catch (e) {
    return null; // fail open, exactly like the region gate
  }
};

/** Merge the scope into a Mongo filter. No-op when unscoped. */
const withCountryVisibility = (filter, country) => (
  country ? { ...filter, shipsFrom: country } : filter
);

/** Same merge for aggregation $match stages. */
const withCountryMatch = (match, country) => withCountryVisibility(match, country);

/** Response metadata so clients and tests can see which market answered. */
const marketScope = (country) => ({
  countryScoped: Boolean(country),
  country: country || null,
});

module.exports = {
  normalizeCountry,
  visibilityCountry,
  withCountryVisibility,
  withCountryMatch,
  marketScope,
};
