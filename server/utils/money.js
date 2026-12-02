// Money text for notifications.
//
// Marketplace amounts are stored in the listing/transaction currency, but
// buyer- and seller-facing messages used to print a hardcoded "$" for every
// currency — a EUR listing's watchers were told "is now $80" while the listing
// page showed €80. Every message that quotes an amount goes through here.
const formatMoney = (amount, currency) => `${String(currency || 'USD').toUpperCase()} ${amount}`;

module.exports = { formatMoney };
