/**
 * Short-lived cache for GET /api/listings/marketplace-stats.
 *
 * The landing page asks for these counts on every visit and they are an
 * aggregation, so they are cached — but only per market (a domestic-only
 * catalog shows a different catalogue per country) and only until a listing is
 * written. A time-only cache made a seller's brand-new listing invisible in the
 * "Items live" tile and its category count for up to five minutes, which is
 * exactly the kind of number this endpoint exists to keep honest.
 *
 * Listing writes call clear() from model hooks, so any published, paused, sold
 * or deleted listing is reflected on the next home visit.
 */
const MARKET_STATS_TTL_MS = 5 * 60 * 1000;
const entries = new Map(); // cacheKey -> { at, body }

/** Cached body for this market, or null when missing/expired. */
const get = (key) => {
  const hit = entries.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= MARKET_STATS_TTL_MS) {
    entries.delete(key);
    return null;
  }
  return hit.body;
};

/** Store a body for this market; returns the body for convenient chaining. */
const set = (key, body) => {
  entries.set(key, { at: Date.now(), body });
  return body;
};

/** Drop every market (called whenever a listing is written). */
const clear = () => entries.clear();

/** Exposed for tests: how many markets are cached right now. */
const size = () => entries.size;

module.exports = { MARKET_STATS_TTL_MS, get, set, clear, size };
