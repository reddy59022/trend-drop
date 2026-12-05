/**
 * Defect batch 4 — server core (config, utils, middleware, app shell).
 *
 * Every test here failed on the code as it stood before the fix it documents.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const { detectCountry, getCountryFromHostRegion, resetGeoState } = require('../config/geo');
const { round2 } = require('../utils/balances');
const { roundToCurrency } = require('../utils/money');
const { calculateShipping } = require('../config/shipping');
const { errorHandler } = require('../middleware/errorHandler');
const { paginate } = require('../utils/pagination');
const Listing = require('../models/Listing');

const fakeReq = (headers = {}, ip = '127.0.0.1', socketIp = ip) => ({
  headers,
  ip,
  query: {},
  socket: { remoteAddress: socketIp },
  connection: { remoteAddress: socketIp },
  method: 'GET',
  originalUrl: '/test',
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

// ---------------------------------------------------------------------------
// 1. A CDN-header country is cached under the CLIENT's IP, so that client then
//    resolves to the header country for the whole TTL without sending the
//    header. Country drives the market gate, so the value must never be
//    attributed to an IP it did not come from.
// ---------------------------------------------------------------------------
test('CORE1 a header-derived country is not cached against the client IP', () => {
  resetGeoState();
  // Proxied request claiming DE, for a client whose real IP is in AU.
  const proxied = detectCountry(fakeReq(
    { 'cf-ipcountry': 'DE', 'x-forwarded-for': '1.1.1.1' },
    '127.0.0.1',
    '127.0.0.1',
  ));
  expect(proxied.country).toBe('DE');

  // The same real client now arrives directly, without any edge header.
  const direct = detectCountry(fakeReq({}, '1.1.1.1', '1.1.1.1'));
  expect(direct.source).not.toBe('ip-cache');
  expect(direct.country).not.toBe('DE');
});

// ---------------------------------------------------------------------------
// 2. The host-region layer trusts `x-render-region` from ANY caller. A direct
//    client on an IP with no geo data can therefore pick its own country.
// ---------------------------------------------------------------------------
test('CORE2 a direct client cannot choose its country with x-render-region', () => {
  resetGeoState();
  // Public socket = a direct connection: the header is client-controlled.
  const spoofed = getCountryFromHostRegion(fakeReq({ 'x-render-region': 'frankfurt' }, '8.8.4.4', '8.8.4.4'));
  expect(spoofed).toBeNull();

  // Behind the edge (loopback/private socket) the same header is platform data.
  const proxied = getCountryFromHostRegion(fakeReq({ 'x-render-region': 'frankfurt' }, '127.0.0.1', '127.0.0.1'));
  expect(proxied && proxied.country).toBe('DE');
});

// ---------------------------------------------------------------------------
// 3. Two money rounders disagree on negatives: round2(-1.005) rounds toward
//    zero (-1) while roundToCurrency rounds half away from zero (-1.01). A
//    refund or negative adjustment loses a cent depending on the helper used.
// ---------------------------------------------------------------------------
test('CORE3 round2 rounds half away from zero for negative amounts', () => {
  expect(round2(-1.005)).toBe(-1.01);
  expect(round2(-2.675)).toBe(-2.68);
  expect(round2(-1.005)).toBe(roundToCurrency(-1.005, 'USD'));
  expect(round2(1.005)).toBe(roundToCurrency(1.005, 'USD'));
});

// ---------------------------------------------------------------------------
// 4. A non-numeric weight makes every derived charge NaN, so the quote comes
//    back with cost: null instead of a usable number.
// ---------------------------------------------------------------------------
test('CORE4 a non-numeric weight still produces a finite shipping cost', () => {
  const quote = calculateShipping('US', 'US', 'abc');
  expect(Number.isFinite(quote.cost)).toBe(true);
  expect(Number.isFinite(quote.breakdown.total)).toBe(true);
});

test('CORE4b a negative weight is treated as the minimum parcel weight', () => {
  const negative = calculateShipping('US', 'US', -5);
  const minimum = calculateShipping('US', 'US', 0.1);
  expect(negative.cost).toBe(minimum.cost);
});

// ---------------------------------------------------------------------------
// 5. The public-cache allow-list is matched by prefix, so `/shipping` also
//    matches `/shipping-insurance/*` — a per-user, authenticated route. An
//    unauthenticated call is answered with a PUBLIC cache header.
// ---------------------------------------------------------------------------
test('CORE5 /shipping-insurance is not served with a public cache header', async () => {
  const res = await request(app).get('/api/shipping-insurance/my');
  expect(res.headers['cache-control']).not.toMatch(/public/);
});

// ---------------------------------------------------------------------------
// 6. Every API response is stamped with an empty ETag, which is not a valid
//    entity tag and defeats conditional requests.
// ---------------------------------------------------------------------------
test('CORE6 API responses never carry an empty ETag header', async () => {
  const res = await request(app).get('/api/marketplace/status');
  expect(res.status).toBe(200);
  const tag = res.headers.etag;
  // Present is fine (Express computes one); empty or unquoted is not an ETag.
  if (tag !== undefined) expect(tag).toMatch(/^(W\/)?"[^"]+"$/);
});

// ---------------------------------------------------------------------------
// 7. The final error handler collapses every error without a special name to
//    500, discarding the status a route or library attached (err.status).
// ---------------------------------------------------------------------------
test('CORE7 errorHandler preserves a 4xx status set by the thrower', () => {
  const res = {
    statusCode: null,
    headers: {},
    body: null,
    set(key, value) { this.headers[key] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  errorHandler({ status: 413, message: 'Payload too large' }, fakeReq(), res, () => {});
  expect(res.statusCode).toBe(413);
});

test('CORE7b errorHandler maps a bare 500 to the generic production message', () => {
  const res = {
    statusCode: null,
    headers: {},
    body: null,
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    errorHandler(new Error('boom'), fakeReq(), res, () => {});
  } finally {
    process.env.NODE_ENV = previous;
  }
  expect(res.statusCode).toBe(500);
  expect(res.body.message).toBe('Internal Server Error');
});

// ---------------------------------------------------------------------------
// 8. Monitoring endpoints answer without Cache-Control, so a CDN or browser
//    may serve a stale readiness/metrics body.
// ---------------------------------------------------------------------------
test('CORE8 health, readiness and metrics are never cached', async () => {
  for (const path of ['/health', '/readyz', '/metrics']) {
    // eslint-disable-next-line no-await-in-loop
    const res = await request(app).get(path);
    if (res.headers['cache-control'] !== 'no-store') {
      throw new Error(`${path} answered with cache-control "${res.headers['cache-control']}"`);
    }
  }
});

// ---------------------------------------------------------------------------
// 9. A malformed cursor reaches Mongo as an ObjectId comparison and throws a
//    CastError, turning a client typo into a 500 instead of an empty page.
// ---------------------------------------------------------------------------
test('CORE9 an invalid pagination cursor yields an empty page, not a throw', async () => {
  const result = await paginate(Listing, { cursor: 'not-an-object-id', filter: { status: 'active' } });
  expect(Array.isArray(result.docs)).toBe(true);
  expect(result.docs).toHaveLength(0);
});
