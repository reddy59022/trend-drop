/**
 * R37 — remaining server-side gaps from the audit.
 *
 * R37.6 GET /api/users/:id/notifications returned the WHOLE notifications
 *   array in one response while GET /api/notifications paginates and clamps to
 *   100. Every like/follow/comment/price-drop $push is uncapped, so a popular
 *   seller's document grew toward the 16MB limit and this route serialised all
 *   of it.
 *
 * R37.7 Cursor pagination filtered `_id > cursor` while the caller sorted by
 *   `createdAt`. Whenever the two orders disagree (restored, backfilled or
 *   seeded rows) paging skipped documents forever or repeated them.
 *
 * R37.8 asNumber('' , fallback) and asNumber(null, fallback) returned 0
 *   instead of the fallback, because Number('') and Number(null) are 0. A
 *   `?limit=` therefore reached `Model.find().limit(0)`, which Mongo reads as
 *   "no limit" — the exact unbounded query the helper exists to prevent.
 *
 * R37.9 The client ErrorBoundary POSTs crashes to /api/reports/client-error,
 *   which did not exist: every production React crash was lost to a 404 while
 *   the UI claimed "our team has been notified".
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const { paginate } = require('../utils/pagination');
const { asNumber } = require('../utils/validators');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `r37notif_${Date.now()}`;
const EMAIL = `${RUN}@test.com`;

let user;
let token;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  user = await User.create({
    ...sellerReadyFields(),
    name: 'R37 Notifications',
    email: EMAIL,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    notifications: Array.from({ length: 5 }, (_, i) => ({
      type: 'like',
      message: `notification ${i + 1}`,
      createdAt: new Date(Date.now() - i * 1000),
    })),
  });
  token = jwt.sign({ id: user._id }, SECRET, { expiresIn: '1d' });
});

afterAll(async () => {
  await User.deleteMany({ email: EMAIL });
  await User.deleteMany({ email: { $regex: RUN } });
});

describe('R37.6 notifications pagination', () => {
  test('caps the payload and reports pagination metadata', async () => {
    const res = await request(app)
      .get(`/api/users/${user._id}/notifications?page=2&limit=2`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const body = res.body;
    expect(Array.isArray(body.notifications)).toBe(true);
    expect(body.notifications.length).toBe(2);
    expect(body.pagination.total).toBe(5);
    expect(body.pagination.currentPage).toBe(2);
    expect(body.pagination.limit).toBe(2);
  });

  test('clamps an oversized limit instead of returning everything', async () => {
    const res = await request(app)
      .get(`/api/users/${user._id}/notifications?limit=100000`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.pagination.limit).toBe(100);
    expect(res.body.notifications.length).toBeLessThanOrEqual(100);
  });
});

describe('R37.7 cursor pagination follows the sort key', () => {
  test('every document is returned exactly once when createdAt and _id disagree', async () => {
    // createdAt ascending while _id DESCENDS: the old `_id > cursor` filter
    // then skipped every row that sorted before the cursor.
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      const _id = new mongoose.Types.ObjectId(`${'f'.repeat(23)}${9 - i}`);
      ids.push(_id);
      await User.create({
        _id,
        name: `R37 cursor ${i}`,
        email: `${RUN}_cursor_${i}@test.com`,
        password: 'password123',
        createdAt: new Date(Date.now() + i * 60_000),
      });
    }

    const filter = { email: { $regex: `${RUN}_cursor_` } };
    const seen = [];
    let cursor = null;
    for (let page = 0; page < 10; page += 1) {
      const result = await paginate(User, { filter, sort: { createdAt: -1 }, limit: 2, cursor });
      seen.push(...result.docs.map((doc) => String(doc._id)));
      cursor = result.nextCursor;
      if (!result.pagination.hasMore) break;
    }

    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    // createdAt descending == creation order reversed.
    expect(seen).toEqual([...ids].reverse().map(String));
  });
});

describe('R37.8 asNumber contract', () => {
  test('blank values fall back instead of becoming 0', () => {
    expect(asNumber('', 20)).toBe(20);
    expect(asNumber('   ', 20)).toBe(20);
    expect(asNumber(null, 20)).toBe(20);
    expect(asNumber(undefined, 20)).toBe(20);
    expect(asNumber([], 20)).toBe(20);
  });

  test('real values and explicit zeros still work', () => {
    expect(asNumber('0', 20)).toBe(0);
    expect(asNumber(0, 20)).toBe(0);
    expect(asNumber('15', 20)).toBe(15);
    expect(asNumber('abc', 20)).toBe(20);
    expect(asNumber({}, 20)).toBe(20);
  });
});

describe('R37.9 client crash reports reach a real endpoint', () => {
  test('accepts a boundaried crash report without a session', async () => {
    const res = await request(app)
      .post('/api/reports/client-error')
      .send({
        message: 'Cannot read properties of undefined',
        stack: 'TypeError: ...',
        componentStack: '\n in ListingCard',
        url: 'https://trend-drop.onrender.com/listing/1',
        timestamp: new Date().toISOString(),
      });
    expect(res.status).toBe(204);
  });

  test('rejects an oversized report instead of logging unbounded text', async () => {
    const res = await request(app)
      .post('/api/reports/client-error')
      .send({ message: 'x'.repeat(4000) });
    expect(res.status).toBe(400);
  });
});
