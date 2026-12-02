// Money text for notifications.
//
// Marketplace amounts are stored in the listing/transaction currency, but
// buyer- and seller-facing messages used to print a hardcoded "$" for every
// currency — a EUR listing's watchers were told "is now $80" while the listing
// page showed €80. Every message that quotes an amount goes through here.
const formatMoney = (amount, currency) => `${String(currency || 'USD').toUpperCase()} ${amount}`;

// A promo minimum is compared against a raw sum of the seller's line prices.
// Quote the currency those lines share; when a cart mixes currencies no single
// symbol is honest, so fall back to the USD default.
const sharedCurrency = (currencies) => {
  const unique = new Set((currencies || []).filter(Boolean).map((c) => String(c).toUpperCase()));
  return unique.size === 1 ? [...unique][0] : 'USD';
};

module.exports = { formatMoney, sharedCurrency };
