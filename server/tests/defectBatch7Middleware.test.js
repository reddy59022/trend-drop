/**
 * Defect batch 7 — request pipeline: auth, uploads, throttles, region gate,
 * error handling and pagination helpers.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents.
 */
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const app = require('../server');
const User = require('../models/User');
const { getJwtSecret } = require('../config/security');
const { createLoginThrottle } = require('../middleware/loginThrottle');
const { clientKey } = require('../middleware/guestIntentRateLimit');
const { errorHandler } = require('../middleware/errorHandler');
const upload = require('../middleware/upload');
const { resolveRequestCountry } = require('../middleware/marketAccess');
const { paginate } = require('../utils/pagination');

const JWT_SECRET = getJwtSecret();
const RUN = `b7mw_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

let user;
let token;

/** Minimal EventEmitter-ish response used to drive throttle middleware. */
const makeRes = (statusCode) => {
  const listeners = {};
  return {
    statusCode,
    headers: {},
    set(key, value) { this.headers[key] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); },
    emit(event) { (listeners[event] || []).forEach((fn) => fn()); },
  };
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  user = await User.create({
    name: 'B7 Middleware',
    email: `b7mw_${RUN}_${Math.random().toString(36).slice(2, 6)}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
});

afterAll(async () => {
  if (user) await User.deleteOne({ _id: user._id });
});

describe('Defect batch 7 — middleware and request pipeline', () => {
  test('B7M.1 a token signed with a different HMAC algorithm is rejected', async () => {
    // Defect: jwt.verify ran without an `algorithms` allow-list, so any HMAC
    // variant (HS384/HS512) signed with the same secret was accepted as a
    // valid session — algorithm confusion on the single auth boundary.
    const forged = jwt.sign({ id: user._id }, JWT_SECRET, { algorithm: 'HS384', expiresIn: '30d' });
    const res = await request(app)
      .get('/api/users/me')
      .set('Authorization', `Bearer ${forged}`);
    expect(res.status).toBe(401);
  });

  test('B7M.2 the Bearer auth scheme is matched case-insensitively', async () => {
    // Defect: `header.replace('Bearer ', '')` only recognised the exact
    // capitalisation, so RFC 7235 clients sending `bearer <token>` (or
    // `BEARER`) were told their valid token was invalid.
    const lower = await request(app)
      .get('/api/users/me')
      .set('Authorization', `bearer ${token}`);
    expect(lower.status).toBe(200);

    const upper = await request(app)
      .get('/api/users/me')
      .set('Authorization', `BEARER ${token}`);
    expect(upper.status).toBe(200);
  });

  test('B7M.3 a non-image upload is a 400, not a 500', async () => {
    // Defect: the multer fileFilter rejected non-images with a plain Error
    // carrying no status, so the final handler reported a server fault (500)
    // for a client mistake.
    const mini = express();
    mini.post('/upload', upload.single('avatar'), (req, res) => res.json({ ok: true }));
    mini.use(errorHandler);

    const res = await request(mini)
      .post('/upload')
      .attach('avatar', Buffer.from('just some text'), { filename: 'note.txt', contentType: 'text/plain' });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/image/i);
  });

  test('B7M.4 per-account login throttle cannot be dodged with an array email', async () => {
    // Defect: keyFor only read a string email, so `{"email":["victim@x.com"]}`
    // produced an empty key and skipped the throttle entirely — while the login
    // route itself still resolved the address, leaving credential stuffing
    // unlimited per account.
    const throttle = createLoginThrottle({ max: 3, windowMs: 60000, blockMs: 60000 });
    const email = 'victim@example.com';

    for (let i = 0; i < 3; i += 1) {
      const res = makeRes(401);
      const next = jest.fn();
      throttle({ body: { email: [email] } }, res, next);
      res.emit('finish');
      expect(next).toHaveBeenCalled();
    }

    const blockedRes = makeRes(200);
    const blockedNext = jest.fn();
    throttle({ body: { email } }, blockedRes, blockedNext);
    expect(blockedNext).not.toHaveBeenCalled();
    expect(blockedRes.statusCode).toBe(429);
  });

  test('B7M.5 a non-credential 403 (unverified email) does not lock the account', async () => {
    // Defect: every 403 response counted as a failed credential. A user whose
    // password was correct but whose email was unverified could therefore lock
    // their own account for five minutes simply by retrying, and an attacker
    // could lock any known unverified address without knowing the password.
    const throttle = createLoginThrottle({ max: 3, windowMs: 60000, blockMs: 60000 });
    const email = 'unverified@example.com';

    for (let i = 0; i < 5; i += 1) {
      const res = makeRes(403);
      const next = jest.fn();
      throttle({ body: { email } }, res, next);
      res.emit('finish');
    }

    const res = makeRes(200);
    const next = jest.fn();
    throttle({ body: { email } }, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  test('B7M.6 a non-IP CF-Connecting-IP value cannot mint a fresh guest budget', async () => {
    // Defect: clientKey returned any non-empty cf-connecting-ip header, so a
    // caller reaching the origin directly (no Cloudflare) could rotate an
    // arbitrary string per request and never hit the 5-per-10-minutes guest
    // checkout budget.
    expect(clientKey({ headers: { 'cf-connecting-ip': 'not-an-ip' }, ip: '203.0.113.9' }))
      .toBe('203.0.113.9');
    expect(clientKey({ headers: { 'cf-connecting-ip': '203.0.113.7, 70.41.3.18' }, ip: '10.0.0.1' }))
      .toBe('10.0.0.1');
    expect(clientKey({ headers: { 'cf-connecting-ip': '203.0.113.7' }, ip: '10.0.0.1' }))
      .toBe('203.0.113.7');
  });

  test('B7M.7 the error handler delegates when the response is already sent', async () => {
    // Defect: with headers already flushed, the handler still called
    // res.status().json(), which throws ERR_HTTP_HEADERS_SENT and crashes the
    // process instead of letting Express close the failed request.
    const err = new Error('late failure');
    const req = { method: 'GET', originalUrl: '/api/late' };
    const res = {
      headersSent: true,
      status() { throw new Error('ERR_HTTP_HEADERS_SENT'); },
      json() { throw new Error('ERR_HTTP_HEADERS_SENT'); },
    };
    const next = jest.fn();

    expect(() => errorHandler(err, req, res, next)).not.toThrow();
    expect(next).toHaveBeenCalledWith(err);
  });

  test('B7M.8 a malformed X-Country-Code hint is ignored instead of blocking the request', async () => {
    // Defect: any non-empty header was uppercased and treated as a country, so
    // a junk hint (`zz-top`, or a stray `en-US`) resolved to an unpublished
    // market and the global gate answered 403 for a perfectly valid user.
    const req = {
      headers: { 'x-country-code': 'zz-top' },
      ip: '127.0.0.1',
      socket: { remoteAddress: '127.0.0.1' },
      query: {},
    };
    expect(await resolveRequestCountry(req)).toBeNull();

    const valid = { ...req, headers: { 'x-country-code': 'gb' } };
    expect(await resolveRequestCountry(valid)).toBe('GB');
  });

  test('B7M.9 cursor pagination does not claim a next page it cannot serve', async () => {
    // Defect: in cursor mode currentPage is always 1, so hasNextPage was
    // `1 < totalPages` — true forever on the last window. An infinite-scroll
    // client kept requesting the final cursor and got empty pages in a loop.
    const docs = [
      { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', createdAt: new Date('2024-01-02') },
      { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', createdAt: new Date('2024-01-01') },
    ];
    let capturedLimit = 0;
    const chain = {
      sort() { return chain; },
      limit(n) { capturedLimit = n; return chain; },
      populate() { return chain; },
      select() { return chain; },
      async lean() { return docs.slice(0, capturedLimit); },
    };
    const Model = {
      countDocuments: async () => 5,
      findById: async () => docs[0],
      find: () => chain,
    };

    const result = await paginate(Model, { cursor: docs[0]._id, limit: 2, sort: { createdAt: -1 } });
    expect(result.pagination.hasMore).toBe(false);
    expect(result.pagination.hasNextPage).toBe(false);
    expect(result.pagination.nextPage).toBeNull();
  });

  test('B7M.10 only a Bearer credential with a token is extracted from the header', () => {
    // Defect: `replace('Bearer ', '')` returned the whole header for anything
    // else, and an empty credential still counted as a token.
    const { bearerToken } = require('../middleware/auth');
    expect(bearerToken('Bearer abc')).toBe('abc');
    expect(bearerToken('bearer abc')).toBe('abc');
    expect(bearerToken('BEARER   abc')).toBe('abc');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken('Bearer   ')).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });
});
