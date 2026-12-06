/**
 * Seller ship-from address validation.
 *
 * TrendDrop never invents a ship-from address: the seller ships from their own
 * premises, so a listing may only go live once that address is real. This
 * module is the single source of truth for what "real" means, shared by the
 * profile update route, the seller-onboarding gate and the listing gate.
 *
 * Deliberately stricter than a mere "is it non-empty" check, because the
 * address is handed straight to the carrier: a bad ZIP or state code produces
 * an unpurchasable label after the buyer has already authorized.
 */

const { countryUsesPostalCode, getAllCountryCodes } = require('../config/countries');

// A ship-from country must be a market we actually have a country record for.
// `ZZ` (or any well-formed nonsense) used to validate, publish the listing and
// then make the item invisible in every storefront, because the visibility
// filter compares shipsFrom against real market codes.
const SHIP_FROM_COUNTRIES = new Set(getAllCountryCodes());

const US_STATES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL',
  'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT',
  'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI',
  'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
  'PR', 'VI', 'GU', 'AS', 'MP',
]);

const CA_PROVINCES = new Set([
  'AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT',
]);

// Tokens that pass a length check but are not an address anyone can ship to.
// Deliberately excludes real place words (City, Street, ...): plenty of
// legitimate addresses contain them.
const PLACEHOLDERS = new Set([
  'na', 'none', 'null', 'nil', 'test', 'testing', 'asdf', 'asdfasdf', 'qwerty',
  'unknown', 'xxxxx', 'xxxx', 'zzzz', 'zzzzz', '123456', '000000', '00000',
]);

const clean = (value) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');

const compact = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const isPlaceholder = (value) => {
  const key = compact(value);
  return key.length === 0 || PLACEHOLDERS.has(key);
};

/** Canonical shape, tolerant of the legacy `street`/`zip` field names. */
const normalizeShipFrom = (raw = {}, { fallbackCountry = 'US' } = {}) => {
  const source = raw && typeof raw === 'object' ? raw : {};
  const country = (clean(source.country) || fallbackCountry || 'US').toUpperCase();
  return {
    fullName: clean(source.fullName),
    street1: clean(source.street1 || source.street),
    street2: clean(source.street2),
    city: clean(source.city),
    state: clean(source.state).toUpperCase(),
    postalCode: clean(source.postalCode || source.zip).toUpperCase(),
    country,
    phone: clean(source.phone),
  };
};

/**
 * Validate a ship-from address.
 * @returns {{ ok: boolean, address: object, errors: Array<{field: string, message: string}> }}
 */
const validateShipFrom = (raw, options = {}) => {
  const address = normalizeShipFrom(raw, options);
  const errors = [];
  const fail = (field, message) => errors.push({ field, message });

  if (address.fullName.length < 2 || address.fullName.length > 80 || isPlaceholder(address.fullName)) {
    fail('fullName', 'Enter the full name of the person shipping the item.');
  }

  if (address.street1.length < 5 || address.street1.length > 120
    || !/[a-z0-9]/i.test(address.street1) || isPlaceholder(address.street1)) {
    fail('street1', 'Enter a deliverable street address, for example 123 Main St.');
  }
  if (address.street2.length > 120) {
    fail('street2', 'Apt/Suite must be at most 120 characters.');
  }
  if (address.city.length < 2 || address.city.length > 80
    || !/[a-z]/i.test(address.city) || isPlaceholder(address.city)) {
    fail('city', 'Enter the city the item ships from.');
  }

  if (!/^[A-Z]{2}$/.test(address.country) || !SHIP_FROM_COUNTRIES.has(address.country)) {
    fail('country', 'Choose the country the item ships from.');
  }

  if (address.country === 'US') {
    if (!US_STATES.has(address.state)) {
      fail('state', 'Enter a valid 2-letter US state code.');
    }
    if (!/^\d{5}(-\d{4})?$/.test(address.postalCode)) {
      fail('postalCode', 'Enter a valid US ZIP code (12345 or 12345-6789).');
    }
  } else if (address.country === 'CA') {
    if (!CA_PROVINCES.has(address.state)) {
      fail('state', 'Enter a valid 2-letter Canadian province code.');
    }
    if (!/^[A-Z]\d[A-Z] ?\d[A-Z]\d$/.test(address.postalCode)) {
      fail('postalCode', 'Enter a valid Canadian postal code, for example K1A 0B1.');
    }
  } else if (errors.length === 0) {
    if (address.state.length > 40) {
      fail('state', 'State/Province must be at most 40 characters.');
    }
    // Only countries whose postal service uses postal codes require one.
    // Empty is correct in Hong Kong, the UAE, Qatar and the rest of the
    // no-postal-code list; a provided code is still sanity-checked there.
    if (!address.postalCode && countryUsesPostalCode(address.country)) {
      fail('postalCode', 'Enter a valid postal code.');
    } else if (address.postalCode && !/^[A-Z0-9][A-Z0-9 -]{2,11}$/.test(address.postalCode)) {
      fail('postalCode', 'Enter a valid postal code.');
    }
  }

  if (address.phone) {
    const digits = address.phone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
      fail('phone', 'Enter a phone number the carrier can reach you on.');
    }
  }

  return { ok: errors.length === 0, address, errors };
};

/** True only for an address that a label can actually be purchased with. */
const isShipFromComplete = (raw) => validateShipFrom(raw).ok;

/**
 * True when an address has already been saved (even a legacy shape that the
 * newer validator would reject). Used for the update-only rule: an existing
 * address may be corrected, never deleted.
 */
const hasStoredShipFrom = (raw) => {
  const address = normalizeShipFrom(raw);
  return Boolean(address.street1 && address.city && address.postalCode);
};

const FIELD_SOURCES = {
  fullName: ['fullName'],
  street1: ['street1', 'street'],
  street2: ['street2'],
  city: ['city'],
  state: ['state'],
  postalCode: ['postalCode', 'zip'],
  country: ['country'],
  phone: ['phone'],
};
const REMOVABLE_FIELDS = ['fullName', 'street1', 'city', 'state', 'postalCode'];
// Optional lines are always replaceable, so an explicitly blanked value has to
// clear the stored one. `value || current[target]` silently kept the old
// apartment number, and the seller could never remove it.
const CLEARABLE_FIELDS = ['street2'];

/**
 * Merge a partial ship-from update over the stored address.
 *
 * The settings form sends the whole address, but API clients may send only the
 * field they changed. Omitted fields keep their stored value; an explicitly
 * blanked required field is reported as an attempted removal so the route can
 * refuse it instead of silently deleting the seller's origin.
 */
const mergeShipFrom = (currentRaw, patchRaw) => {
  const current = normalizeShipFrom(currentRaw);
  const patch = patchRaw && typeof patchRaw === 'object' ? patchRaw : {};
  const merged = {};
  const removals = [];

  for (const [target, sources] of Object.entries(FIELD_SOURCES)) {
    const source = sources.find((key) => Object.prototype.hasOwnProperty.call(patch, key));
    if (!source) {
      merged[target] = current[target];
      continue;
    }
    const value = clean(patch[source]);
    if (!value && REMOVABLE_FIELDS.includes(target) && current[target]) {
      removals.push(target);
    }
    merged[target] = value || (CLEARABLE_FIELDS.includes(target) ? '' : current[target]);
  }

  return { address: normalizeShipFrom(merged), removals };
};

/**
 * True when the submitted address carries no information at all - the shape a
 * client sends when it clears a form. Used to tell "remove my address" apart
 * from "I typed a wrong address".
 */
const isShipFromBlank = (raw) => {
  const address = normalizeShipFrom(raw);
  return !address.fullName
    && !address.street1
    && !address.city
    && !address.state
    && !address.postalCode;
};

module.exports = {
  US_STATES,
  CA_PROVINCES,
  normalizeShipFrom,
  validateShipFrom,
  isShipFromComplete,
  isShipFromBlank,
  hasStoredShipFrom,
  mergeShipFrom,
};
