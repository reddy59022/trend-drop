/**
 * The marketplace counters cache: per-market entries that expire, and that can
 * be dropped wholesale the moment a listing changes.
 */
const cache = require('../services/marketplaceStatsCache');

afterEach(() => {
  cache.clear();
  jest.useRealTimers();
});

test('keeps one entry per market so countries never read each other\'s totals', () => {
  cache.set('US', { totalListings: 40 });
  cache.set('GB', { totalListings: 0 });

  expect(cache.get('US')).toEqual({ totalListings: 40 });
  expect(cache.get('GB')).toEqual({ totalListings: 0 });
  expect(cache.get('DE')).toBeNull();
  expect(cache.size()).toBe(2);
});

test('expires an entry after its TTL instead of serving stale numbers forever', () => {
  jest.useFakeTimers();
  cache.set('US', { totalListings: 40 });
  expect(cache.get('US')).toEqual({ totalListings: 40 });

  jest.advanceTimersByTime(cache.MARKET_STATS_TTL_MS + 1);
  expect(cache.get('US')).toBeNull();
  expect(cache.size()).toBe(0);
});

test('clear drops every market so a listing write is visible immediately', () => {
  cache.set('US', { totalListings: 40 });
  cache.set('GB', { totalListings: 2 });

  cache.clear();

  expect(cache.get('US')).toBeNull();
  expect(cache.get('GB')).toBeNull();
  expect(cache.size()).toBe(0);
});
