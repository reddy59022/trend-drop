/**
 * Defect batch 8 — B2B API, cross-border settings, mobile preferences and
 * well-known verification files.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const app = require('../server');
const User = require('../models/User');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b8b_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

let user;
let token;

const mkUser = async (name) => User.create({
  name,
  email: `${name.toLowerCase().replace(/\s+/g, '')}_${RUN}@test.com`,
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
});

const putPrefs = (body) => request(app)
  .put('/api/mobile/preferences')
  .set('Authorization', `Bearer ${token}`)
  .send(body);

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  user = await mkUser('B8 B2B User');
  token = jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' });
});

afterAll(async () => {
  if (user) await User.deleteOne({ _id: user._id });
});

describe('Defect batch 8 — B2B, mobile and well-known endpoints', () => {
  test('B8B.1 a partial push-notification update keeps the other flags', async () => {
    // Defect: PUT /api/mobile/preferences assigned the whole subdocument, so a
    // client that sent only the switch it toggled silently reset every other
    // switch (priceDrop/messages/offers/orderUpdates) to the schema default.
    await putPrefs({ pushNotifications: { priceDrop: false, messages: false } });
    const res = await putPrefs({ pushNotifications: { offers: false } });
    expect(res.status).toBe(200);
    expect(res.body.pushNotifications.priceDrop).toBe(false);
    expect(res.body.pushNotifications.messages).toBe(false);
    expect(res.body.pushNotifications.offers).toBe(false);
  });

  test('B8B.2 a partial location update keeps useForShipping', async () => {
    // Defect: the same whole-subdocument assignment reset `useForShipping` to
    // its default true whenever the client saved only the country field.
    await putPrefs({ location: { country: 'US', useForShipping: false } });
    const res = await putPrefs({ location: { region: 'CA' } });
    expect(res.status).toBe(200);
    expect(res.body.location.useForShipping).toBe(false);
  });

  test('B8B.3 an unsupported mobile location country is rejected', async () => {
    // Defect: only the type was checked, so "ZZ" was stored and every shipping
    // estimate for the device then failed as an unknown destination.
    const res = await putPrefs({ location: { country: 'ZZ' } });
    expect(res.status).toBe(400);
  });

  test('B8B.4 oversized mobile preference strings are rejected', async () => {
    // Defect: location.region and the device version strings had no length
    // bound, so a client could store arbitrarily large values in a document
    // that is read on every settings screen.
    const res = await putPrefs({ location: { country: 'US', region: 'x'.repeat(300) } });
    expect(res.status).toBe(400);
  });

  test('B8B.5 an unbounded shipping-partner list is rejected', async () => {
    // Defect: PUT /api/cross-border stored any number of shipping partners,
    // and every checkout quote fans out over the whole array.
    const partners = Array.from({ length: 30 }, (_, i) => ({ name: `Carrier ${i}`, enabled: true, rateMultiplier: 1 }));
    const res = await request(app)
      .put('/api/cross-border')
      .set('Authorization', `Bearer ${token}`)
      .send({ shippingPartners: partners });
    expect(res.status).toBe(400);
  });

  test('B8B.6 an oversized shipping-partner name is rejected', async () => {
    // Defect: partner.name was type-checked but never length-checked, so a
    // megabyte string was accepted into the seller's settings document.
    const res = await request(app)
      .put('/api/cross-border')
      .set('Authorization', `Bearer ${token}`)
      .send({ shippingPartners: [{ name: 'n'.repeat(300), enabled: true, rateMultiplier: 1 }] });
    expect(res.status).toBe(400);
  });

  test('B8B.7 duplicate shipping partners are rejected', async () => {
    // Defect: the same carrier could be listed twice, doubling its multiplier
    // in every quotation built from the settings.
    const res = await request(app)
      .put('/api/cross-border')
      .set('Authorization', `Bearer ${token}`)
      .send({
        shippingPartners: [
          { name: 'DHL', enabled: true, rateMultiplier: 1 },
          { name: 'dhl', enabled: true, rateMultiplier: 1 },
        ],
      });
    expect(res.status).toBe(400);
  });

  test('B8B.8 a trailing-dot loopback webhook is rejected', async () => {
    // Defect: isInternalHost compared the hostname literally, so the fully
    // qualified form "localhost." (which resolves to loopback) was accepted as
    // a public target and the platform's own egress then called itself.
    const res = await request(app)
      .post('/api/enterprise/webhook')
      .set('Authorization', `Bearer ${token}`)
      .send({ url: 'https://localhost./hook', events: ['order.created'] });
    expect(res.status).toBe(400);
  });

  test('B8B.9 android fingerprints that are not SHA-256 are not published', async () => {
    // Defect: ANDROID_SHA256_FINGERPRINTS was split on commas and published
    // verbatim, so a placeholder value shipped an assetlinks file Android can
    // never verify (and app links silently stayed broken).
    const previous = process.env.ANDROID_SHA256_FINGERPRINTS;
    process.env.ANDROID_SHA256_FINGERPRINTS = 'not-a-fingerprint';
    try {
      const res = await request(app).get('/.well-known/assetlinks.json');
      expect(res.status).toBe(404);
      expect(String(res.body.status)).toBe('not_configured');
    } finally {
      if (previous === undefined) delete process.env.ANDROID_SHA256_FINGERPRINTS;
      else process.env.ANDROID_SHA256_FINGERPRINTS = previous;
    }
  });
});
