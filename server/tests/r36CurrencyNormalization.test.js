/**
 * R36 — the currency helpers disagreed with each other on non-canonical input.
 *
 * Proven defects (server/config/currencies.js):
 *   convertPrice(100,'eur')      -> 100         (should be 108.70, EUR rate 0.92)
 *   toUsdCents(100,'eur')        -> 10870       (already normalizes)
 *   formatPrice(100,'eur')       -> "$100.00"   (should be "€100.00")
 *   convertPriceFloor(100,'eur') -> 100
 *   getCurrencyByCountry('gb')   -> US Dollar   (should be British Pound)
 *   formatPrice('abc','USD')     -> "$NaN"      (leaks NaN into receipts)
 *
 * A lowercase currency arrives from `user.currency`, `line.currency` or a
 * locale-derived country code, so a EUR 100 amount was priced 1:1 as USD.
 */
const {
  convertPrice, convertPriceFloor, formatPrice, getCurrencyByCountry, currencies,
} = require('../config/currencies');

describe('R36 currency code normalization', () => {
  test('R36.14 convertPrice treats a lowercase code like its canonical one', () => {
    expect(convertPrice(100, 'eur')).toBe(convertPrice(100, 'EUR'));
    expect(convertPrice(100, ' eur ')).toBe(convertPrice(100, 'EUR'));
    // 100 USD at 0.92 EUR per USD.
    expect(convertPrice(100, 'EUR')).toBe(92);
  });

  test('R36.15 convertPriceFloor treats a lowercase code like its canonical one', () => {
    expect(convertPriceFloor(100, 'gbp')).toBe(convertPriceFloor(100, 'GBP'));
    expect(convertPriceFloor(100, 'gbp')).toBe(79);
  });

  test('R36.16 formatPrice treats a lowercase code like its canonical one', () => {
    expect(formatPrice(100, 'eur')).toBe(formatPrice(100, 'EUR'));
    expect(formatPrice(100, 'eur')).toContain('€');
    expect(formatPrice(100, 'gbp')).toBe('£100.00');
  });

  test('R36.17 formatPrice never prints NaN for an unusable amount', () => {
    expect(formatPrice('abc', 'USD')).not.toContain('NaN');
    expect(formatPrice('abc', 'USD')).toBe('$0.00');
    expect(formatPrice(NaN, 'EUR')).not.toContain('NaN');
    expect(formatPrice(undefined, 'USD')).toBe('$0.00');
  });

  test('R36.18 convertPrice never returns NaN for a missing or non-numeric amount', () => {
    expect(convertPrice(undefined, 'EUR')).toBe(0);
    expect(convertPrice('abc', 'EUR')).toBe(0);
    expect(Number.isNaN(convertPrice(null, 'EUR'))).toBe(false);
  });

  test('R36.19 getCurrencyByCountry is case- and whitespace-insensitive', () => {
    expect(getCurrencyByCountry('gb')).toBe(currencies.GBP);
    expect(getCurrencyByCountry(' gb ')).toBe(currencies.GBP);
    expect(getCurrencyByCountry('us')).toBe(currencies.USD);
    expect(getCurrencyByCountry(undefined)).toBe(currencies.USD);
    expect(getCurrencyByCountry('ZZ')).toBe(currencies.USD);
  });
});
