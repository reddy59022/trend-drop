/**
 * Address validation has to work in every country, not just the US.
 *
 * The ship-from validator required a postal code for every country except the
 * US and Canada, so sellers in Hong Kong, the UAE, Qatar and dozens of other
 * places without postal codes could never finish onboarding. The client had
 * the mirror-image problem: checkout and the seller form required a
 * state/province and a postal code for every country, which blocked buyers and
 * sellers in Singapore (no state), Hong Kong (no postal code) and the UAE.
 *
 * US and Canadian rules stay strict; countries that use postal codes still
 * require one.
 */
const { validateShipFrom, normalizeShipFrom } = require('../utils/shipFromAddress');
const { sellerParcelAddress } = require('../services/shippingPurchase');

const baseAddress = {
  fullName: 'Ada Lovelace',
  street1: '1 Market Street',
  city: 'Central',
  phone: '+971501234567',
};

describe('ship-from validation outside the US', () => {
  test('a UAE address without a postal code is accepted', () => {
    const result = validateShipFrom({ ...baseAddress, country: 'AE' });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.address.country).toBe('AE');
  });

  test('a Hong Kong address without a state or postal code is accepted', () => {
    const result = validateShipFrom({ ...baseAddress, country: 'HK', phone: '+85221234567' });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test('a country that uses postal codes still requires one', () => {
    const result = validateShipFrom({ ...baseAddress, country: 'IT', phone: '+390212345678' });
    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.field)).toContain('postalCode');
  });

  test('a valid Italian postal code and province are accepted', () => {
    const result = validateShipFrom({
      ...baseAddress,
      country: 'IT',
      state: 'MI',
      postalCode: '20121',
      phone: '+390212345678',
    });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test('US addresses still require a state and ZIP', () => {
    const missing = validateShipFrom({ ...baseAddress, country: 'US', phone: '+12125550123' });
    expect(missing.ok).toBe(false);
    expect(missing.errors.map((e) => e.field)).toEqual(expect.arrayContaining(['state', 'postalCode']));

    const valid = validateShipFrom({
      ...baseAddress,
      country: 'US',
      state: 'NY',
      postalCode: '10001',
      phone: '+12125550123',
    });
    expect(valid.errors).toEqual([]);
    expect(valid.ok).toBe(true);
  });

  test('normalizeShipFrom defaults to the fallback country, not the US', () => {
    const address = normalizeShipFrom({ ...baseAddress }, { fallbackCountry: 'IT' });
    expect(address.country).toBe('IT');
  });
});

describe('label purchase address requirements', () => {
  const sellerIn = (country, extra = {}) => ({
    name: 'Seller One',
    shippingAddress: {
      fullName: 'Seller One',
      street1: '1 Market Street',
      city: 'Central',
      country,
      ...extra,
    },
  });

  test('a Hong Kong seller can buy a label without a postal code', () => {
    expect(() => sellerParcelAddress(sellerIn('HK'), 'US')).not.toThrow();
  });

  test('an Italian seller still needs a postal code', () => {
    expect(() => sellerParcelAddress(sellerIn('IT'), 'US')).toThrow(/complete ship-from address/);
    expect(() => sellerParcelAddress(sellerIn('IT', { postalCode: '20121' }), 'US')).not.toThrow();
  });
});
