/**
 * R36 — client money formatting must never print "$NaN".
 *
 * helpers.test.js asserts "never NaN" only for valid numeric amounts. The
 * malformed path is uncovered: convertAmount() returns a non-finite Number
 * unchanged (its guard is `if (!isFinite(value)) return value`), and
 * Intl.NumberFormat.format(NaN) prints the literal "$NaN". Any string price,
 * `price * undefined` or a quantity-less calculation surfaces it on a money
 * screen — including receipts.
 *
 * helpersDefect.test.js covers the prototype-key path; this file covers
 * unusable amounts.
 */
import { formatPrice, formatPriceRaw, convertAmount } from './helpers';

describe('R36 client price formatting', () => {
  test('R36.31 formatPrice renders a non-numeric amount as zero, not $NaN', () => {
    expect(formatPrice('abc')).toBe('$0.00');
    expect(formatPrice(NaN)).toBe('$0.00');
    expect(formatPrice({})).toBe('$0.00');
    expect(formatPrice('abc')).not.toContain('NaN');
  });

  test('R36.32 formatPriceRaw renders a non-numeric amount as zero, not $NaN', () => {
    expect(formatPriceRaw('abc')).toBe('$0.00');
    expect(formatPriceRaw(NaN)).toBe('$0.00');
    expect(formatPriceRaw(undefined)).toBe('$0.00');
  });

  test('R36.33 convertAmount never returns NaN for a non-numeric amount', () => {
    expect(convertAmount('abc', 'USD', 'EUR')).toBe(0);
    expect(convertAmount(NaN, 'USD', 'EUR')).toBe(0);
  });

  test('R36.34 valid amounts are untouched', () => {
    expect(formatPrice(12.5)).toBe('$12.50');
    expect(formatPrice(0)).toBe('$0.00');
  });
});
