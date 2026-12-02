/**
 * Hostile input sweep for the newest routes.
 *
 * The existing sweeps cover the older public/id routes. Everything added for
 * jurisdiction policy packs, identity verification and the marketplace status
 * gate arrived later and is not in any sweep — so a hostile query shape or a
 * malformed id there would surface as a 500 in production instead of a 400.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const { getJwtSecret } = require('../config/security');

const RUN = `hostile_${Date.now()}`;
let seller;
let admin;
let sellerToken;
let adminToken;

const tokenFor = (id) => jwt.sign({ id }, getJwtSecret(), { expiresIn: '1d' });

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
  [seller, admin] = await Promise.all([
    User.create({ name: 'Hostile Seller', email: `hs_${RUN}@example.test`, password: 'StrongPass123!', emailVerified: true, role: 'user', country: 'US' }),
    User.create({ name: 'Hostile Admin', email: `ha_${RUN}@example.test`, password: 'StrongPass123!', emailVerified: true, role: 'admin', country: 'US' }),
  ]);
  sellerToken = tokenFor(seller._id);
  adminToken = tokenFor(admin._id);
});

afterAll(async () => {
  await User.deleteMany({ _id: { $in: [seller._id, admin._id] } });
});

const hostileQueries = [
  '?country[$gt]=x',
  '?country[]=US',
  '?country[$ne]=null',
  '?language[$gt]=x',
  '?type[$gt]=x',
  '?page[$gt]=1&limit[$gt]=1',
  '?status[$gt]=x',
];

const publicRoutes = [
  '/api/legal/documents',
  '/api/legal/documents/terms',
  '/api/marketplace/status',
  '/api/marketplace/countries',
  '/api/well-known/assetlinks.json',
];

describe('newest public routes survive hostile query shapes', () => {
  for (const route of publicRoutes) {
    test(`${route} fails closed, not with a 500`, async () => {
      for (const query of hostileQueries) {
        const res = await request(app).get(`${route}${query}`);
        expect([200, 400, 404]).toContain(res.status);
        expect(res.status).toBeLessThan(500);
        // A hostile value must never be reflected as a live filter object.
        expect(JSON.stringify(res.body)).not.toMatch(/\[object Object\]/);
      }
    });
  }
});

describe('newest authenticated routes survive hostile query shapes', () => {
  test('seller status and verification me never turn a hostile query into a 500', async () => {
    for (const route of ['/api/seller/status', '/api/verification/me']) {
      for (const query of hostileQueries) {
        const res = await request(app).get(`${route}${query}`).set('Authorization', `Bearer ${sellerToken}`);
        expect(res.status).toBeLessThan(500);
        expect([200, 400]).toContain(res.status);
      }
    }
  });

  test('admin legal and verification queues never turn a hostile query into a 500', async () => {
    const routes = [
      '/api/admin/legal/policy-packs',
      '/api/admin/legal/policy-targets',
      '/api/admin/legal/readiness',
      '/api/admin/verifications',
      '/api/admin/verifications/reinstatements',
    ];
    for (const route of routes) {
      for (const query of hostileQueries) {
        const res = await request(app).get(`${route}${query}`).set('Authorization', `Bearer ${adminToken}`);
        expect(res.status).toBeLessThan(500);
        expect([200, 400]).toContain(res.status);
      }
    }
  });
});

describe('newest id routes reject malformed ids with 400', () => {
  const idRoutes = [
    ['get', '/api/admin/verifications/not-an-id'],
    ['get', '/api/admin/legal/policy-packs/not-an-id/events'],
    ['post', '/api/admin/verifications/not-an-id/review'],
    ['post', '/api/admin/verifications/reinstatements/not-an-id/review'],
    ['put', '/api/admin/legal/policy-packs/not-an-id/translations'],
    ['post', '/api/admin/legal/policy-packs/not-an-id/submit'],
    ['post', '/api/admin/legal/policy-packs/not-an-id/publish'],
    ['post', '/api/admin/legal/policy-packs/not-an-id/approve'],
    ['post', '/api/admin/legal/policy-packs/not-an-id/reject'],
    ['post', '/api/admin/legal/policy-packs/not-an-id/rollback'],
    ['post', '/api/admin/legal/policy-packs/not-an-id/signoffs'],
    ['post', '/api/verification/reinstate/cancel'],
  ];

  test('every newest id route answers 400 (or 409) for a malformed id', async () => {
    const results = [];
    for (const [method, route] of idRoutes) {
      const req = request(app)[method](route).set('Authorization', `Bearer ${adminToken}`);
      if (method !== 'get') req.send({ decision: 'approve', reason: 'x', version: 'v1', documents: [] });
      const res = await req;
      results.push([method, route, res.status]);
      expect(res.status).toBeLessThan(500);
    }
    const bad = results.filter(([method, route, status]) => ![400, 404, 409, 428].includes(status));
    expect(bad).toEqual([]);
  });
});

describe('hostile bodies on the newest POST routes fail closed', () => {
  test('verification and legal submissions reject wrong-typed bodies without a 500', async () => {
    const probes = [
      ['post', '/api/legal/accept', { termsVersion: { $gt: '' }, privacyVersion: [], ageConfirmed: 'yes' }],
      ['post', '/api/verification/reinstate', { message: { $gt: '' } }],
      ['post', '/api/admin/legal/policy-packs', { country: { $gt: '' }, version: [], documents: 'x' }],
    ];
    for (const [method, route, body] of probes) {
      const res = await request(app)[method](route)
        .set('Authorization', `Bearer ${adminToken}`)
        .send(body);
      expect(res.status).toBeLessThan(500);
    }
  });
});
