/**
 * Checkout shipping quote orchestration.
 *
 * The internal rate table remains the deterministic fallback, but a real
 * carrier quote is preferred whenever EasyPost is configured. Quote results are
 * cached briefly: the cart can re-render on every address keystroke while the
 * buyer is only ever looking at one parcel.
 */
const crypto = require('crypto');
const { quoteShippingRate } = require('./easypostService');
const {
  quoteShippingGroup,
  groupLineInsurance,
  groupQuoteSubtotal,
  round2,
} = require('../utils/shippingGroups');
const { convertPrice } = require('../config/currencies');

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 500;
const cache = new Map();

const addressKey = (address = {}) => [
  address.name || address.fullName,
  address.company,
  address.street1 || address.street,
  address.street2,
  address.city,
  address.state || address.province,
  address.postalCode || address.zip || address.postcode,
  address.country || address.countryCode,
].map((value) => String(value || '').trim().toLowerCase()).join('|');

const cacheKey = (group, fromAddress, toAddress) => crypto
  .createHash('sha256')
  .update(JSON.stringify({
    key: group.key,
    weightKg: group.weightKg,
    itemSubtotal: group.itemSubtotal,
    insurance: group.insuranceValue,
    currencies: [...group.currencies].sort(),
    from: addressKey(fromAddress),
    to: addressKey(toAddress),
  }))
  .digest('hex');

const readCache = (key) => {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return hit.value;
};

const writeCache = (key, value) => {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
};

const fallbackQuote = (group, reason) => ({
  amount: quoteShippingGroup(group),
  currency: group.lines[0]?.currency || 'USD',
  source: 'fallback',
  fallbackReason: reason || 'carrier_unavailable',
  carrier: '',
  service: '',
  deliveryDays: null,
  quotedAt: new Date().toISOString(),
});

/**
 * Quote one seller + origin parcel.
 *
 * @param {object} group from buildShippingGroups()
 * @param {{fromAddress: object, toAddress: object}} addresses full parcel route
 * @returns {Promise<{amount:number,currency:string,source:string,carrier:string,
 *   service:string,deliveryDays:number|null,quotedAt:string}>}
 */
const quoteCheckoutGroup = async (group, { fromAddress, toAddress } = {}) => {
  const fallback = quoteShippingGroup(group);
  if (fallback === 0) {
    return {
      amount: 0,
      currency: group.lines[0]?.currency || 'USD',
      source: 'free',
      carrier: '',
      service: '',
      deliveryDays: null,
      quotedAt: new Date().toISOString(),
    };
  }
  // Without a complete route the carrier cannot quote. The caller may still
  // show the internal estimate in the cart before the buyer enters an address.
  if (!fromAddress || !toAddress) {
    return fallbackQuote(group, 'address_incomplete');
  }

  const key = cacheKey(group, fromAddress, toAddress);
  const cached = readCache(key);
  if (cached) return cached;

  let rate;
  try {
    rate = await quoteShippingRate({
      fromAddress,
      toAddress,
      weightKg: group.weightKg,
      reference: `quote:${group.key}:${group.weightKg}`,
    });
  } catch (error) {
    return fallbackQuote(group, error?.code || 'carrier_unavailable');
  }
  if (!rate || !Number.isFinite(Number(rate.amount)) || Number(rate.amount) <= 0) {
    return fallbackQuote(group, 'carrier_unavailable');
  }

  // The carrier rate is postage. The marketplace's established 2% parcel
  // insurance charge remains on top, calculated from each line's declared
  // value exactly as before.
  const leadCurrency = group.lines[0]?.currency || 'USD';
  // Carrier rates are quoted in USD. A single-currency parcel adds its
  // insurance in that currency; a mixed-currency parcel sums both in USD and
  // converts the one parcel charge into the lead line's currency.
  const amount = group.currencies.size > 1
    ? convertPrice(round2(Number(rate.amount) + groupLineInsurance(group)), leadCurrency)
    : round2(convertPrice(Number(rate.amount), leadCurrency) + groupLineInsurance(group));

  const quote = {
    amount: round2(amount),
    currency: leadCurrency,
    source: 'carrier',
    carrier: rate.carrier || '',
    service: rate.service || '',
    deliveryDays: rate.deliveryDays || null,
    quotedAt: rate.quotedAt || new Date().toISOString(),
    subtotal: groupQuoteSubtotal(group),
  };
  writeCache(key, quote);
  return quote;
};

// Exposed for tests and for operational cache invalidation after a carrier
// outage recovers; never includes quote contents in logs.
const clearShippingQuoteCache = () => cache.clear();

module.exports = {
  quoteCheckoutGroup,
  clearShippingQuoteCache,
  CACHE_TTL_MS,
};
