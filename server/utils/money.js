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

/** Round to the currency's grid (used when deriving an amount, never for input). */
const roundToCurrency = (amount, currency) => {
  const factor = Math.pow(10, currencyDecimals(currency));
  return Math.round(Number(amount) * factor) / factor;
};

module.exports = {
  formatMoney, hasValidPrecision, minorUnit, roundToCurrency, currencyDecimals,
};
