// Money text and precision for notifications and money validation.
//
// Marketplace amounts are stored in the listing/transaction currency, but
// buyer- and seller-facing messages used to print a hardcoded "$" for every
// currency — a EUR listing's watchers were told "is now $80" while the listing
// page showed €80. Every message that quotes an amount goes through here.
const { currencies } = require('../config/currencies');

const normalizeCurrency = (currency) => String(currency || 'USD').trim().toUpperCase();

const formatMoney = (amount, currency) => `${normalizeCurrency(currency)} ${amount}`;

/** Number of decimal places the currency actually has (¥0, €2, KWD 3). */
const currencyDecimals = (currency) => {
  const entry = currencies[normalizeCurrency(currency)];
  return entry && entry.decimals != null ? entry.decimals : 2;
};

/**
 * True when `amount` is money that can exist in this currency: ¥30500.5 and
 * €12.345 are not, ¥30500 and €12.34 are. Unknown currencies are read as USD,
 * matching the rest of the platform.
 */
const hasValidPrecision = (amount, currency) => {
  const value = Number(amount);
  if (!Number.isFinite(value)) return false;
  const scaled = value * Math.pow(10, currencyDecimals(currency));
  return Math.abs(Math.round(scaled) - scaled) < 1e-6;
};

/** Smallest representable step: 1 for whole-unit currencies, 0.01 for 2dp. */
const minorUnit = (currency) => 1 / Math.pow(10, currencyDecimals(currency));

/**
 * Round half AWAY FROM ZERO onto the currency's grid (used when deriving an
 * amount, never for input).
 *
 * `Math.round(amount * factor)` rounds the wrong way on binary-float
 * boundaries: 1.005 * 100 is 100.49999999999999, so a derived cent was lost
 * while 2.675 rounded up — two boundary amounts, two different answers, and
 * utils/balances.round2 (which adds Number.EPSILON) disagreed with this one.
 * A relative epsilon proportional to the scaled value snaps the representable
 * "n.xx5" cases back onto the half before rounding, without affecting genuine
 * amounts. Non-finite input is not money and rounds to 0.
 */
const roundToCurrency = (amount, currency) => {
  const value = Number(amount);
  if (!Number.isFinite(value)) return 0;
  const factor = Math.pow(10, currencyDecimals(currency));
  const scaled = value * factor;
  const sign = scaled < 0 ? -1 : 1;
  const abs = Math.abs(scaled);
  const rounded = Math.round(abs + abs * 1e-12 + 1e-9);
  if (rounded === 0) return 0;
  // A negative amount smaller than half a minor unit rounds to ZERO, not to
  // negative zero: `-0` is a different number to Object.is, serialises oddly
  // and `1 / -0` is -Infinity, so a fee or refund rounded away wrote -0 into
  // ledgers and message text.
  return (sign * rounded) / factor;
};

module.exports = {
  formatMoney, hasValidPrecision, minorUnit, roundToCurrency, currencyDecimals,
};
