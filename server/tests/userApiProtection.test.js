/**
 * USER API PROTECTION + ACCESS
 *
 * Two properties, checked for every route that the app declares:
 *
 *   1. A route behind `auth` must answer 401 without a token, and a real
 *      signed-in account must get past that gate rather than being locked out.
 *   2. A route that is NOT behind auth must not read `req.user` unguarded —
 *      an anonymous request has no user, so dereferencing it is a 500 (or
 *      worse, an authorization check that silently passes).
 *
 * The route list is parsed from server.js mounts and the routers themselves,
 * so a new endpoint is covered the moment it is added.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const SERVER_FILE = path.join(__dirname, '..', 'server.js');
const ROUTES_DIR = path.join(__dirname, '..', 'routes');

// Routes whose handler is long-lived (SSE) or whose call would delete the
// fixture the rest of the matrix depends on. Both are excluded deliberately,
// not silently skipped.
const SKIP = new Set(['DELETE /api/auth/account']);
const isStreaming = (routePath) => /stream|sse|webhook|socket/i.test(routePath);

const parseMounts = () => {
  const source = fs.readFileSync(SERVER_FILE, 'utf8');
  const re = /app\.use\(\s*'([^']+)'\s*,\s*require\('\.\/routes\/([^']+)'\)\s*\)/g;
  const mounts = [];
  let m;
  while ((m = re.exec(source)) !== null) mounts.push({ mount: m[1], file: m[2] });
  return mounts;
};

const parseRouter = ({ mount, file }) => {
  const source = fs.readFileSync(path.join(ROUTES_DIR, `${file}.js`), 'utf8');
  // A router-level `router.use(auth, …)` protects only the routes declared
  // after it — several routers keep public routes above the gate.
  const gateMatch = /router\.use\(\s*[^)]*\bauth\b[^)]*\)/.exec(source);
  const gateIndex = gateMatch ? gateMatch.index : -1;

  const re = /router\.(get|post|put|patch|delete)\(\s*'([^']+)'\s*,([\s\S]*?)\)\s*=>/g;
  const routes = [];
  let m;
  while ((m = re.exec(source)) !== null) {
    const [full, method, routePath, chain] = m;
    const gated = /(^|[^A-Za-z])auth\b(?!\w)/.test(chain) || (gateIndex !== -1 && m.index > gateIndex);
    const optionalOnly = /optionalAuth/.test(chain) && !/(^|[^A-Za-z])auth\s*[,)]/.test(chain);
    routes.push({
      method,
      key: `${method.toUpperCase()} ${mount}${routePath}`,
      url: `${mount}${routePath}`.replace(/:([A-Za-z0-9_]+)/g, () => String(new mongoose.Types.ObjectId())),
      protected: gated && !optionalOnly,
      source: `${file}.js ${method.toUpperCase()} ${routePath}`,
    });
  }
  return routes;
};

const ROUTES = parseMounts()
  .flatMap(parseRouter)
  .filter((r) => !isStreaming(r.url) && !SKIP.has(r.key));

const PROTECTED = ROUTES.filter((r) => r.protected);
const PUBLIC = ROUTES.filter((r) => !r.protected);

let user, userToken;

const call = (route) => request(app)[route.method](route.url);

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  user = await User.create({
    name: 'User API QA', email: `user_api_${stamp}@test.com`, password: 'password123',
    role: 'user', country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    ageConfirmed: true,
    shippingAddress: { fullName: 'User API QA', street1: '1 User Way', city: 'NYC', state: 'NY', postalCode: '10001', country: 'US' },
  });
  userToken = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '1h' });
});

afterAll(async () => {
  if (user) await User.findByIdAndDelete(user._id);
});

describe('the matrix is not vacuous', () => {
  test('both protected and public routes were discovered', () => {
    expect(PROTECTED.length).toBeGreaterThan(80);
    expect(PUBLIC.length).toBeGreaterThan(20);
  });
});

describe('every auth-protected route requires a token', () => {
  test.each(PROTECTED.map((r) => [r.source, r]))('%s answers 401 without a token', async (_label, route) => {
    const res = await call(route);
    if (res.status !== 401) {
      throw new Error(`${route.key} returned ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
    }
  });
});

describe('every auth-protected route lets a real account past the gate', () => {
  test.each(PROTECTED.map((r) => [r.source, r]))('%s is reachable for a signed-in user', async (_label, route) => {
    const res = await call(route).set('Authorization', `Bearer ${userToken}`);
    const message = String(res.body?.message || res.body?.error || '');
    // Only TOKEN failures are a defect here. A 403 on a foreign id (`/:id`
    // notifications, another host's stats, someone else's video) is the
    // correct answer and proves the guard ran with the caller's identity.
    if (res.status === 401 || /no token|token is not valid|invalid token|jwt (malformed|expired)|not authorized, no token/i.test(message)) {
      throw new Error(`${route.key} rejected a valid user token: ${res.status} ${message.slice(0, 200)}`);
    }
  });
});

describe('public routes never dereference an absent user', () => {
  test.each(PUBLIC.map((r) => [r.source, r]))('%s does not 500 anonymously', async (_label, route) => {
    const res = await call(route);
    if (res.status === 500) {
      throw new Error(`${route.key} returned 500 anonymously: ${JSON.stringify(res.body).slice(0, 300)}`);
    }
  });
});

describe('the core account surfaces work for a signed-in user', () => {
  const mountOf = (file) => (parseMounts().find((m) => m.file === file) || {}).mount;
  const CORE = [
    '/api/auth/me',
    '/api/users/me',
    '/api/cart',
    '/api/wishlist',
    '/api/saved-searches',
    '/api/orders',
    '/api/transactions',
    '/api/messages/conversations',
    `${mountOf('notifications')}/`,
  ].map((url) => url.replace(/\/$/, ''));

  test.each(CORE)('%s answers 200 for the account it belongs to', async (url) => {
    const res = await request(app).get(url).set('Authorization', `Bearer ${userToken}`);
    if (res.status !== 200) {
      throw new Error(`${url} returned ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
    }
  });

  test('the same surfaces are 401 without a token', async () => {
    for (const url of CORE) {
      const res = await request(app).get(url);
      expect([url, res.status]).toEqual([url, 401]);
    }
  });
});

describe('user data is scoped to the caller', () => {
  test('a user cannot read another users cart or wishlist through the API', async () => {
    // Both are documented as self-scoped: no id parameter exists, so the only
    // identity is the token. This pins that contract.
    for (const url of ['/api/cart', '/api/wishlist', '/api/users/me']) {
      const anonymous = await request(app).get(url);
      expect(anonymous.status).toBe(401);
      const mine = await request(app).get(url).set('Authorization', `Bearer ${userToken}`);
      expect([401, 403]).not.toContain(mine.status);
    }
  });

  test('the profile endpoint never returns another account for a valid token', async () => {
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${userToken}`);
    expect(res.status).toBe(200);
    const id = res.body?.user?._id || res.body?._id || res.body?.user?.id;
    expect(String(id)).toBe(String(user._id));
  });
});
