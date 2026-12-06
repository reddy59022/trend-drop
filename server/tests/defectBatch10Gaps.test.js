/**
 * Defect batch 10 — remaining known gaps.
 *
 * Every test below fails against the code as it stood before its fix.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const TrendForecast = require('../models/TrendForecast');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b10g_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const userIds = [];

const mkUser = async (name, extra = {}) => {
  const user = await User.create({
    name,
    email: `${name.replace(/\s+/g, '').toLowerCase()}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    shippingAddress: { fullName: name, street1: '1 St', city: 'C', state: 'CA', postalCode: '90210', country: 'US' },
    ...extra,
  });
  userIds.push(user._id);
  return user;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

afterAll(async () => {
  await TrendForecast.deleteMany({ category: { $in: ['B10Men', 'B10Women'] } });
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('Defect batch 10 — remaining gaps', () => {
  test('B10.1 generating a forecast requires an administrator', async () => {
    // Defect: the route's own comment says only an administrator may
    // regenerate a forecast, but it used `auth` alone, so any signed-in
    // shopper could overwrite every category's published forecast.
    const shopper = await mkUser('B10 Shopper');
    const token = jwt.sign({ id: shopper._id }, SECRET, { expiresIn: '30d' });

    const res = await request(app)
      .post('/api/trend-forecast/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ category: 'B10Men', timeframe: 'weekly' });

    expect(res.status).toBe(403);
    expect(await TrendForecast.countDocuments({ category: 'B10Men' })).toBe(0);
  });

  test('B10.2 an administrator can still generate a forecast', async () => {
    const admin = await mkUser('B10 Admin', { role: 'admin' });
    const token = jwt.sign({ id: admin._id }, SECRET, { expiresIn: '30d' });

    const res = await request(app)
      .post('/api/trend-forecast/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ category: 'B10Women', timeframe: 'weekly' });

    expect(res.status).toBe(200);
    expect(res.body.category).toBe('B10Women');
  });

  test('B10.3 every route module is mounted (no orphan route files)', () => {
    // Defect: routes/boostToken.js was an unmounted fragment referencing
    // undefined helpers (getBoostRules/hasTokensOwned/hasBalance). Nothing
    // required it, so it was dead code that looked like a live endpoint.
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const routesDir = path.join(__dirname, '..', 'routes');
    const orphans = fs.readdirSync(routesDir)
      .filter((file) => file.endsWith('.js'))
      .map((file) => file.slice(0, -3))
      .filter((name) => !serverSource.includes(`routes/${name}'`)
        && !serverSource.includes(`routes/${name}"`));

    expect(orphans).toEqual([]);
  });
});
