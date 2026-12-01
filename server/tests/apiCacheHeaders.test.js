/**
 * Market-scoped responses must not be stored by shared caches.
 *
 * The catalog is domestic-only per market, so GET /api/listings and
 * GET /api/search return a DIFFERENT payload for the same URL depending on
 * where the requester is. They were served with `Cache-Control: public,
 * max-age=60`, which lets a CDN or proxy hand one country's catalogue to
 * another visitor — and keeps a stale "Items live" count for a minute after a
 * seller publishes. Market-independent lists keep their short public cache.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const api = request(app);

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

test('the catalog list is never publicly cacheable', async () => {
  const res = await api.get('/api/listings?limit=1');
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
});

test('the marketplace counters are never publicly cacheable', async () => {
  const res = await api.get('/api/listings/marketplace-stats');
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
});

test('market-scoped search results are never publicly cacheable', async () => {
  const res = await api.get('/api/search?q=jacket');
  expect([200, 404]).toContain(res.status);
  expect(res.headers['cache-control']).toBe('no-store');
});

test('a market-independent public list keeps its short shared cache', async () => {
  const res = await api.get('/api/trends');
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toBe('public, max-age=60');
});
