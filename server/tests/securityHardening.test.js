/**
 * Security hardening contracts.
 *
 * These pin the controls that make the API resistant to the common attack
 * classes an automated scanner or LLM-driven attacker tries first:
 *   - NoSQL operator injection and prototype pollution in request bodies
 *   - credential stuffing against a single account from rotating IPs
 *   - stored XSS via an uploaded "image" that is really SVG/HTML
 *   - internal error details leaking through a 500
 *   - missing browser security headers (CSP, nosniff, frame-ancestors, …)
 */
const request = require('supertest');
const app = require('../server');
const { sanitizeRequestValue } = require('../middleware/requestSanitizer');
const { createLoginThrottle } = require('../middleware/loginThrottle');
const { isSupportedImageBuffer } = require('../middleware/upload');
const { errorHandler } = require('../middleware/errorHandler');

const fakeRes = () => {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    set(key, value) { this.headers[key] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    finishHandler: null,
    on(event, handler) {
      if (event === 'finish') this.finishHandler = handler;
      return this;
    },
    finish() { if (this.finishHandler) this.finishHandler(); },
  };
  return res;
};

describe('security hardening', () => {
  describe('request sanitizer', () => {
    it('removes MongoDB operator keys at every nesting level', () => {
      const body = {
        email: { $ne: null },
        password: 'x',
        filter: { price: { $gt: 0 }, $where: 'true' },
        list: [{ $or: [{ a: 1 }] }, { safe: 'yes' }],
      };

      sanitizeRequestValue(body);

      expect(body.email).toEqual({});
      expect(body.filter).toEqual({ price: {} });
      expect(body.filter.$where).toBeUndefined();
      expect(body.filter.price.$gt).toBeUndefined();
      expect(body.list[0]).toEqual({});
      expect(body.list[1]).toEqual({ safe: 'yes' });
    });

    it('removes prototype-pollution keys', () => {
      const body = JSON.parse('{"__proto__":{"admin":true},"constructor":{"prototype":{"admin":true}},"name":"ok"}');

      sanitizeRequestValue(body);

      expect(Object.prototype.admin).toBeUndefined();
      expect(body.name).toBe('ok');
      expect(Object.prototype.hasOwnProperty.call(body, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(body, 'constructor')).toBe(false);
    });

    it('rejects an absurdly deep payload instead of walking it', () => {
      let deep = {};
      let cursor = deep;
      for (let i = 0; i < 40; i += 1) {
        cursor.next = {};
        cursor = cursor.next;
      }
      expect(() => sanitizeRequestValue(deep)).toThrow(/too complex/);
    });

    it('strips operators before the login handler sees them', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: { $ne: null }, password: 'anything' });

      // Without the sanitizer this is a 400 too (the route type-checks), so the
      // meaningful assertion is that it never authenticates and never 500s.
      expect(res.status).toBe(400);
      expect(res.body.token).toBeUndefined();
      expect(res.type).toMatch(/json/);
    });
  });

  describe('per-account login throttle', () => {
    let clock;
    let throttle;

    beforeEach(() => {
      clock = 1_000_000;
      throttle = createLoginThrottle({ max: 3, windowMs: 60_000, blockMs: 30_000, now: () => clock });
    });

    const attempt = (email, statusCode) => {
      const req = { body: { email } };
      const res = fakeRes();
      let nextCalled = false;
      throttle(req, res, () => { nextCalled = true; });
      expect(nextCalled).toBe(true);
      res.statusCode = statusCode;
      res.finish();
      return res;
    };

    it('blocks the account after the configured number of failures', () => {
      attempt('victim@example.test', 400);
      attempt('victim@example.test', 400);
      attempt('victim@example.test', 400);

      const req = { body: { email: 'victim@example.test' } };
      const res = fakeRes();
      throttle(req, res, () => {});
      expect(res.statusCode).toBe(429);
      expect(res.headers['Retry-After']).toBe('30');
    });

    it('is per account, not global', () => {
      attempt('a@example.test', 400);
      attempt('a@example.test', 400);
      attempt('a@example.test', 400);

      const req = { body: { email: 'b@example.test' } };
      const res = fakeRes();
      throttle(req, res, () => {});
      expect(res.statusCode).toBe(200);
    });

    it('clears failures after a successful login', () => {
      attempt('user@example.test', 400);
      attempt('user@example.test', 400);
      expect(throttle.failureCount('user@example.test')).toBe(2);

      attempt('user@example.test', 200);
      expect(throttle.failureCount('user@example.test')).toBe(0);

      attempt('user@example.test', 400);
      attempt('user@example.test', 400);
      const req = { body: { email: 'user@example.test' } };
      const res = fakeRes();
      throttle(req, res, () => {});
      expect(res.statusCode).toBe(200);
    });

    it('does not count server errors or 429s as credential failures', () => {
      attempt('boom@example.test', 500);
      attempt('boom@example.test', 429);
      expect(throttle.failureCount('boom@example.test')).toBe(0);
    });
  });

  describe('uploaded image content validation', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]);
    const heic = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypheic'), Buffer.alloc(8)]);
    // Defect batch 14 fixture update: `'BM' + 20 zero bytes` was what the old
    // two-byte prefix check accepted, and it is not a BMP — the contract under
    // test (a real BMP is accepted) is unchanged, so the sample is now a real
    // 54-byte BMP with a BITMAPINFOHEADER.
    const bmp = Buffer.alloc(54);
    bmp.write('BM', 0, 'ascii');
    bmp.writeUInt32LE(54, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const html = Buffer.from('<html><script>alert(1)</script></html>');

    it('accepts real raster image signatures', () => {
      for (const buffer of [png, jpeg, webp, heic, bmp]) {
        expect(isSupportedImageBuffer(buffer)).toBe(true);
      }
    });

    it('rejects SVG, HTML and empty buffers even when the MIME type says image', () => {
      for (const buffer of [svg, html, Buffer.alloc(0), Buffer.from('not an image')]) {
        expect(isSupportedImageBuffer(buffer)).toBe(false);
      }
    });
  });

  describe('error handling', () => {
    const originalEnv = process.env.NODE_ENV;
    afterEach(() => { process.env.NODE_ENV = originalEnv; });

    it('hides internal error messages in production', () => {
      process.env.NODE_ENV = 'production';
      const res = fakeRes();
      errorHandler(new Error('mongodb://user:secret@host failed at /app/server.js:12'), {}, res, () => {});
      expect(res.statusCode).toBe(500);
      expect(res.body).toEqual({ message: 'Internal Server Error' });
      expect(JSON.stringify(res.body)).not.toContain('mongodb://');
    });

    it('keeps the diagnostic message outside production for local debugging', () => {
      process.env.NODE_ENV = 'test';
      const res = fakeRes();
      errorHandler(new Error('boom'), {}, res, () => {});
      expect(res.body.message).toBe('boom');
    });
  });

  describe('security headers', () => {
    it('sets a strict CSP, nosniff, frame-ancestors none and a permissions policy', async () => {
      const res = await request(app).get('/health');

      const csp = res.headers['content-security-policy'];
      expect(csp).toBeTruthy();
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'self'");
      // Inline script must never be allowed: that is the whole point of CSP.
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-eval'/);

      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
      expect(res.headers['permissions-policy']).toContain('camera=(self)');
      expect(res.headers['permissions-policy']).toContain('usb=()');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });
  });
});
