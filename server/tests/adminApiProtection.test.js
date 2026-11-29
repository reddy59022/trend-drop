/**
 * ADMIN API PROTECTION + ACCESS
 *
 * Every admin-specific endpoint must reject an anonymous request (401), reject
 * a signed-in non-admin (403), and actually work for an admin account. The
 * route list is PARSED from the routers, so a new admin endpoint is covered the
 * moment it is added — it cannot ship unguarded or unreachable.
 *
 * Why both directions matter:
 *   - unguarded: an admin endpoint without auth is a privilege escalation
 *     (anyone can read users, refund money, reconcile settlements);
 *   - unreachable: a guard that is too strict (double role check, wrong
 *     middleware shape) locks the operator out of the console they need during
 *     an incident. A destructured-vs-bare middleware import produced exactly
 *     that class of bug.
 *
 * A fourth check pins the router-level guard: admin.js and legalAdmin.js must
 * apply `router.use(auth, …)` BEFORE the first route definition, so no handler
 * can exist outside the gate.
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
const ROUTES_DIR = path.join(__dirname, '..', 'routes');
const US = { fullName: 'Admin QA', street1: '1 Admin Way', city: 'NYC', state: 'NY', postalCode: '10001', country: 'US' };

// Router mount points. `only`, when present, restricts the parsed routes to the
// admin-specific ones on a router that also serves normal users.
const ADMIN_ROUTERS = [
  { file: 'admin.js', mount: '/api/admin' },
  { file: 'legalAdmin.js', mount: '/api/admin/legal' },
  // POST /api/reports is the buyer-facing report form, not an admin route.
  { file: 'reports.js', mount: '/api/reports', only: ['get /', 'patch /:id/status'] },
  { file: 'shippingInsurance.js', mount: '/api/shipping-insurance', only: ['get /admin/claims', 'put /:id/claim/review'] },
];

const parseRoutes = ({ file, mount, only }) => {
  const source = fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8');
  const re = /router\.(get|post|put|patch|delete)\(\s*'([^']+)'/g;
  const routes = [];
  let m;
  while ((m = re.exec(source)) !== null) {
    const [, method, routePath] = m;
    if (only && !only.includes(`${method} ${routePath}`)) continue;
    const url = `${mount}${routePath}`.replace(/:([A-Za-z0-9_]+)/g, () => String(new mongoose.Types.ObjectId()));
    routes.push({ method, url, source: `${file} ${method.toUpperCase()} ${routePath}` });
  }
  return routes;
};

const ENDPOINTS = ADMIN_ROUTERS.flatMap(parseRoutes);

let adminUser, adminToken, memberUser, memberToken;

const call = ({ method, url }) => request(app)[method](url);

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  adminUser = await User.create({
    name: 'Admin QA', email: `admin_api_${stamp}@test.com`, password: 'password123',
    role: 'admin', country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    ageConfirmed: true, shippingAddress: { ...US },
  });
  memberUser = await User.create({
    name: 'Member QA', email: `member_api_${stamp}@test.com`, password: 'password123',
    role: 'user', country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    ageConfirmed: true, shippingAddress: { ...US },
  });
  adminToken = jwt.sign({ id: adminUser._id }, JWT_SECRET, { expiresIn: '1h' });
  memberToken = jwt.sign({ id: memberUser._id }, JWT_SECRET, { expiresIn: '1h' });
});

afterAll(async () => {
  if (adminUser) await User.findByIdAndDelete(adminUser._id);
  if (memberUser) await User.findByIdAndDelete(memberUser._id);
});

describe('admin routers keep their guard in front of every route', () => {
  test.each(ADMIN_ROUTERS.filter((r) => !r.only))('$file starts with a token + role gate', ({ file }) => {
    const source = fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8');
    const guardIndex = source.search(/router\.use\(\s*auth/);
    const firstRouteIndex = source.search(/router\.(get|post|put|patch|delete)\(/);
    expect(guardIndex).toBeGreaterThanOrEqual(0);
    expect(firstRouteIndex).toBeGreaterThan(guardIndex);
    expect(source.slice(guardIndex, guardIndex + 120)).toMatch(/adminAuth|legalCounselAuth/);
  });

  test('the parsed endpoint list is non-empty (the guard cannot pass vacuously)', () => {
    expect(ENDPOINTS.length).toBeGreaterThanOrEqual(25);
  });
});

describe('every admin endpoint requires a token', () => {
  test.each(ENDPOINTS)('$source rejects anonymous requests with 401', async (endpoint) => {
    const res = await call(endpoint);
    expect(res.status).toBe(401);
  });
});

describe('every admin endpoint rejects a signed-in non-admin', () => {
  test.each(ENDPOINTS)('$source rejects a member with 403', async (endpoint) => {
    const res = await call(endpoint).set('Authorization', `Bearer ${memberToken}`);
    expect(res.status).toBe(403);
    expect(String(res.body.message || '')).toMatch(/admin|legal counsel/i);
  });
});

describe('every admin endpoint is reachable by an admin account', () => {
  test.each(ENDPOINTS)('$source lets an admin past the gate', async (endpoint) => {
    const res = await call(endpoint).set('Authorization', `Bearer ${adminToken}`);
    // Reachable means the request reached the handler: validation, missing
    // records or business rules may answer 4xx, but never the auth gate.
    expect([401, 403]).not.toContain(res.status);
    expect(res.status).toBeLessThan(500);
    expect(String(res.body?.message || '')).not.toMatch(/admin access required|legal counsel access required/i);
  });
});

describe('an admin whose session is suspended or forged is still refused', () => {
  test('a suspended admin loses console access immediately', async () => {
    const suspended = await User.create({
      name: 'Suspended Admin', email: `susp_admin_${Date.now()}@test.com`, password: 'password123',
      role: 'suspended', country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
      ageConfirmed: true, shippingAddress: { ...US },
    });
    const res = await request(app)
      .get('/api/admin/dashboard')
      .set('Authorization', `Bearer ${jwt.sign({ id: suspended._id }, JWT_SECRET, { expiresIn: '1h' })}`);
    expect(res.status).toBe(403);
    await User.findByIdAndDelete(suspended._id);
  });

  test('a forged token cannot reach the console', async () => {
    const res = await request(app)
      .get('/api/admin/dashboard')
      .set('Authorization', 'Bearer not-a-real-token');
    expect(res.status).toBe(401);
  });

  test('the console stays reachable from an unsupported region and before legal re-consent', async () => {
    // Operationally, an admin must be able to fix a market incident from
    // anywhere and may not have re-accepted updated terms yet. The request is
    // still gated by a valid admin token, which the call below carries.
    // Prove the region gate is actually active for this header first, then
    // that the admin path is exempt from it.
    const publicBlocked = await request(app).get('/api/listings').set('X-Country-Code', 'KP');
    expect(publicBlocked.status).toBe(403);
    const regionBlocked = await request(app)
      .get('/api/admin/dashboard')
      .set('X-Country-Code', 'KP')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(regionBlocked.status).toBe(200);

    const { requireCurrentLegal } = require('../middleware/legalConsent');
    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const next = jest.fn();
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await requireCurrentLegal({ path: '/admin/users', headers: {}, method: 'GET' }, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = previousEnv;
    }
  });

  test('a token whose session generation was revoked cannot reach the console', async () => {
    const rotated = await User.create({
      name: 'Rotated Admin', email: `rot_admin_${Date.now()}@test.com`, password: 'password123',
      role: 'admin', country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
      ageConfirmed: true, tokenVersion: 2, shippingAddress: { ...US },
    });
    const stale = jwt.sign({ id: rotated._id, tv: 1 }, JWT_SECRET, { expiresIn: '1h' });
    const res = await request(app).get('/api/admin/dashboard').set('Authorization', `Bearer ${stale}`);
    expect(res.status).toBe(401);
    // The current generation still works.
    const fresh = jwt.sign({ id: rotated._id, tv: 2 }, JWT_SECRET, { expiresIn: '1h' });
    const ok = await request(app).get('/api/admin/dashboard').set('Authorization', `Bearer ${fresh}`);
    expect(ok.status).toBe(200);
    await User.findByIdAndDelete(rotated._id);
  });
});
