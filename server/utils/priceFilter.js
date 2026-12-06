const { currencies } = require('../config/currencies');

/**
 * A catalog price filter is typed in the shopper's display currency, while each
 * listing stores its price in the currency its seller chose. Rates in
 * config/currencies are units per USD, so an amount converts to USD as
 * `amount / rate` and back as `usd * rate`.
 *
 * The previous filter compared the raw numbers (`price >= 100`), which silently
 * mixed currencies: "min 100 EUR" matched a 105 USD listing (worth 96.6 EUR) and
 * missed nothing cheaper, and "max 100 EUR" dropped a 105 USD listing that is
 * inside the cap. Prices are now matched per currency, with the bounds rounded
 * OUTWARD (floor the minimum, ceil the maximum) so an item sitting exactly on
 * the shopper's limit is never lost, and onto each currency's own decimal grid
 * so a zero-decimal currency is never asked for a fractional yen.
 *
 * Returns one Mongo clause per configured currency; documents with no currency
 * count as USD, which is how the rest of the platform reads them.
 */
const priceRangeClauses = ({ minPrice, maxPrice, currency } = {}) => {
  const requested = String(currency || 'USD').toUpperCase();
  const viewer = currencies[requested] ? requested : 'USD';
  const viewerRate = currencies[viewer].rate || 1;

  // A cleared price box sends `minPrice=` (an empty string), and Number('') is
  // 0 — so "no minimum and no maximum" became `price >= 0 AND price <= 0` in
  // every currency and the catalog answered empty the moment the shopper
  // cleared the filter. Only a real number is a bound; blanks and non-scalars
  // are absent.
  const bound = (value) => {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && value.trim() === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const min = bound(minPrice);
  const max = bound(maxPrice);
  const minUsd = min !== null ? min / viewerRate : null;
  const maxUsd = max !== null ? max / viewerRate : null;
  if (minUsd === null && maxUsd === null) return [];

  const clauses = [];
  Object.keys(currencies).forEach((code) => {
    const { rate, decimals } = currencies[code];
    const unitsPerUsd = rate > 0 ? rate : 1;
    const factor = Math.pow(10, decimals != null ? decimals : 2);
    const price = {};
    if (minUsd !== null) price.$gte = Math.floor(minUsd * unitsPerUsd * factor) / factor;
    if (maxUsd !== null) price.$lte = Math.ceil(maxUsd * unitsPerUsd * factor) / factor;
    clauses.push({
      // A missing currency is treated as USD everywhere else in the app.
      ...(code === 'USD'
        ? { $or: [{ currency: 'USD' }, { currency: { $exists: false } }, { currency: null }] }
        : { currency: code }),
      price,
    });
  });
  return clauses;
};

module.exports = { priceRangeClauses };
