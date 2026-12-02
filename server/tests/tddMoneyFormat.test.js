const { formatMoney } = require('../utils/money');

describe('formatMoney for notification text', () => {
  test('quotes the amount in its own currency', () => {
    expect(formatMoney(80, 'EUR')).toBe('EUR 80');
    expect(formatMoney('72.50', 'GBP')).toBe('GBP 72.50');
    expect(formatMoney(1200, 'INR')).toBe('INR 1200');
  });

  test('defaults to USD and normalises case', () => {
    expect(formatMoney(50)).toBe('USD 50');
    expect(formatMoney(50, null)).toBe('USD 50');
    expect(formatMoney(50, 'usd')).toBe('USD 50');
  });
});
