/**
 * GUEST INTENT RATE LIMIT
 *
 * The public guest authorization endpoint must refuse a burst from one IP
 * before it can mint a pile of card holds, and must not punish a different
 * visitor behind the same platform.
 */
process.env.FORCE_GUEST_INTENT_LIMIT = '1';

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const app = require('../server');
const {
  GUEST_INTENT_MAX,
  GUEST_INTENT_WINDOW_MS,
  clientKey,
} = require('../middleware/guestIntentRateLimit');

const BURST_IP = '198.51.100.7';
const OTHER_IP = '198.51.100.8';

const post = (ip) => request(app)
  .post('/api/payments/guest-intent')
  .set('X-Forwarded-For', ip)
  .send({});

describe('guest intent rate limit', () => {
  test('the burst budget is tight enough to matter', () => {
    expect(GUEST_INTENT_MAX).toBeLessThanOrEqual(5);
    expect(GUEST_INTENT_WINDOW_MS).toBeLessThanOrEqual(15 * 60 * 1000);
  });

  test('the limiter is mounted on the public guest endpoint', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const limiterAt = source.indexOf("app.use('/api/payments/guest-intent'");
    const routerAt = source.indexOf("app.use('/api/payments', require('./routes/payments'))");
    expect(limiterAt).toBeGreaterThan(-1);
    expect(routerAt).toBeGreaterThan(limiterAt);
  });

  test('a burst from one IP is refused once the budget is spent', async () => {
    for (let attempt = 1; attempt <= GUEST_INTENT_MAX; attempt += 1) {
      // Each request reaches the handler (and fails validation) before the
      // budget runs out: the limiter counts attempts, not successes, so a
      // script cannot probe for free.
      const res = await post(BURST_IP);
      expect([attempt, res.status]).toEqual([attempt, 400]);
    }

    const refused = await post(BURST_IP);
    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe('GUEST_CHECKOUT_RATE_LIMITED');
    expect(String(refused.body.message)).toMatch(/too many guest checkout attempts/i);
    expect(Number(refused.headers['retry-after'])).toBe(Math.ceil(GUEST_INTENT_WINDOW_MS / 1000));
    // Standard rate-limit headers stay available for clients that read them.
    expect(refused.headers['ratelimit-limit']).toBeDefined();
  });

  test('another visitor is not affected by that burst', async () => {
    const res = await post(OTHER_IP);
    expect(res.status).toBe(400);
  });

  test('the budget follows the Cloudflare client address, not the rotating edge IP', () => {
    // Production sits behind Cloudflare in front of Render: req.ip resolves to
    // an edge address that changes per node, which made every request look like
    // a new visitor. CF-Connecting-IP is written by the edge and is the client.
    expect(clientKey({ headers: { 'cf-connecting-ip': '203.0.113.44' }, ip: '10.0.0.1' })).toBe('203.0.113.44');
    expect(clientKey({ headers: {}, ip: '10.0.0.1' })).toBe('10.0.0.1');
    expect(clientKey({ headers: { 'cf-connecting-ip': '   ' }, ip: '10.0.0.2' })).toBe('10.0.0.2');
  });

  test('a burst carrying one Cloudflare client address is refused on the sixth call', async () => {
    const cfIp = '203.0.113.90';
    const burst = (ip) => request(app)
      .post('/api/payments/guest-intent')
      .set('CF-Connecting-IP', ip)
      .send({});

    for (let attempt = 1; attempt <= GUEST_INTENT_MAX; attempt += 1) {
      expect((await burst(cfIp)).status).toBe(400);
    }
    expect((await burst(cfIp)).status).toBe(429);
    // A different real client behind the same edge is still served.
    expect((await burst('203.0.113.91')).status).toBe(400);
  });
});
