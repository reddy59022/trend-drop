/**
 * Market fixtures for the country release journeys.
 *
 * One object per launch market holds everything that differs between countries:
 * settlement rate, currency, tax, addresses (with real subdivision codes), phone
 * numbers, and the expected local money strings. The journey runner consumes
 * these, so adding a market means adding a fixture, not another test suite.
 */
const MARKETS = {
  AU: {
    code: 'AU',
    name: 'Australia',
    currency: 'AUD',
    rate: 1.53,             // units per USD (config/currencies.js)
    taxRate: 0.1,
    taxName: 'GST',
    taxType: 'gst',
    seller: {
      name: 'Matilda Seller',
      street1: '12 Collins Street', city: 'Melbourne', state: 'VIC',
      postalCode: '3000', phone: '+61412345678',
    },
    buyer: {
      name: 'Jack Buyer',
      street1: '9 George Street', city: 'Sydney', state: 'NSW',
      postalCode: '2000', phone: '+61498765432',
    },
    adminName: 'Platform Admin AU',
    orderLabel: 'AU order',
  },
  IT: {
    code: 'IT',
    name: 'Italy',
    currency: 'EUR',
    rate: 0.92,
    taxRate: 0.22,
    taxName: 'IVA',
    taxType: 'vat',
    seller: {
      name: 'Giulia Venditrice',
      street1: 'Via Montenapoleone 8', city: 'Milano', state: 'MI',
      postalCode: '20121', phone: '+393401234567',
    },
    buyer: {
      name: 'Marco Compratore',
      street1: 'Via del Corso 12', city: 'Roma', state: 'RM',
      postalCode: '00186', phone: '+393479876543',
    },
    adminName: 'Platform Admin IT',
    orderLabel: 'Italian order',
  },
};

const addressFor = (market, who) => {
  const base = who === 'seller' ? market.seller : market.buyer;
  return { ...base, fullName: base.name, country: market.code };
};

module.exports = { MARKETS, addressFor };
