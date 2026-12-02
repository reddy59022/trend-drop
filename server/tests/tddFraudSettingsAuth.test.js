/**
 * The fraud console's configuration was world-readable: GET /api/fraud/settings
 * answered anonymous callers with the platform's velocity, manual-review and
 * decline thresholds plus the high-risk country list. Those numbers are the
 * fraud model's trigger points — publishing them tells an attacker exactly how
 * to stay under every automated check, and the only consumer is the admin
 * Fraud Protection page.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `fraudcfg_${Date.now()}`;
const ids = [];

const makeUser = async (role = 'user') => {
  const user = await User.create({
    name: `Fraud ${role}`,
    email: `${role}_${RUN}@test.com`,
    password: 'password123',
    role,
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
  });
  ids.push(user._id);
  return { user, token: jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' }) };
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  await User.deleteMany({ _id: { $in: ids } });
  await mongoose.connection.close();
});

describe('fraud risk settings exposure', () => {
  test('anonymous callers cannot read the risk thresholds', async () => {
    const res = await request(app).get('/api/fraud/settings');
    expect(res.status).toBe(401);
  });

  test('a signed-in shopper cannot read the risk thresholds', async () => {
    const buyer = await makeUser('user');
    const res = await request(app)
      .get('/api/fraud/settings')
      .set('Authorization', `Bearer ${buyer.token}`);
    expect(res.status).toBe(403);
  });

  test('an admin still gets the settings', async () => {
    const admin = await makeUser('admin');
    const res = await request(app)
      .get('/api/fraud/settings')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(res.status).toBe(200);
    expect(res.body.highValueThreshold).toBe(500);
    expect(res.body.declineThreshold).toBe(75);
  });
});
