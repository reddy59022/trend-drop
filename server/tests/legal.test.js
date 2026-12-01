const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const User = require('../models/User');
const LegalAcceptance = require('../models/LegalAcceptance');
const { CURRENT_VERSIONS } = require('../config/legal');
const JurisdictionPolicyPack = require('../models/JurisdictionPolicyPack');
const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const email = `legal_${Date.now()}@example.com`;
const consent = {
  termsVersion: CURRENT_VERSIONS.terms,
  privacyVersion: CURRENT_VERSIONS.privacy,
  termsAccepted: true,
  privacyAccepted: true,
  ageConfirmed: true,
};

beforeAll(async () => { if (mongoose.connection.readyState !== 1) await mongoose.connect(process.env.MONGO_URI); });
afterAll(async () => { await User.deleteMany({ email }); });

describe('legal release contract', () => {
  test('exposes versioned public legal documents without authentication', async () => {
    const res = await request(app).get('/api/legal/documents?country=US');
    expect(res.status).toBe(200);
    expect(res.body.versions.terms).toBe(CURRENT_VERSIONS.terms);
    expect(res.body.documents.map((doc) => doc.type)).toEqual(expect.arrayContaining(['terms', 'privacy', 'buyer', 'seller', 'prohibited']));
    expect(res.body.countryPolicy.status).toBeDefined();
  });

  test('rejects registration without current terms, privacy, and age confirmation', async () => {
    const res = await request(app).post('/api/auth/register').send({ name: 'No Consent', email: `missing_${email}`, password: 'StrongPass123!', country: 'US' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('LEGAL_CONSENT_REQUIRED');
    expect(res.body.required.termsVersion).toBe(CURRENT_VERSIONS.terms);
  });

  test('records consent at registration and carries it through verification', async () => {
    const pending = await request(app).post('/api/auth/register').send({ name: 'Consent User', email, password: 'StrongPass123!', country: 'US', ...consent });
    expect(pending.status).toBe(201);
    const PendingUser = require('../models/PendingUser');
    const row = await PendingUser.findById(pending.body.userId);
    const verified = await request(app).post('/api/auth/verify-email').send({ token: row.verificationToken });
    expect(verified.status).toBe(200);
    const user = await User.findOne({ email });
    expect(user.legalConsent.termsVersion).toBe(CURRENT_VERSIONS.terms);
    expect(await LegalAcceptance.exists({ user: user._id, purpose: 'account' })).toBeTruthy();
  });

  test('answers 500 instead of hanging when the policy lookup fails', async () => {
    // Express 4 does not catch a rejected promise from an async handler: the
    // request was left open until the client timed out.
    const lookup = jest.spyOn(JurisdictionPolicyPack, 'findOne').mockImplementationOnce(() => {
      throw new Error('db unavailable');
    });
    try {
      const res = await request(app).get('/api/legal/documents?country=US');
      expect(res.status).toBe(500);
      expect(res.body.message).toBeTruthy();
    } finally {
      lookup.mockRestore();
    }
  }, 10000);

  test('two tabs accepting consent at once both succeed', async () => {
    const user = await User.findOne({ email });
    const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
    const body = {
      termsVersion: CURRENT_VERSIONS.terms,
      privacyVersion: CURRENT_VERSIONS.privacy,
      ageConfirmed: true,
    };

    // Re-consenting from two tabs fires two writes for the same user; neither
    // may fail, and the stored consent must end up on the current versions.
    const responses = await Promise.all([
      request(app).post('/api/legal/accept').set('Authorization', `Bearer ${token}`).send(body),
      request(app).post('/api/legal/accept').set('Authorization', `Bearer ${token}`).send(body),
    ]);

    responses.forEach((response) => expect(response.status).toBe(200));

    const stored = await User.findById(user._id).select('legalConsent ageConfirmed');
    expect(stored.legalConsent.termsVersion).toBe(CURRENT_VERSIONS.terms);
    expect(stored.legalConsent.privacyVersion).toBe(CURRENT_VERSIONS.privacy);
    expect(stored.ageConfirmed).toBe(true);
  });

  test('rejects a non-ObjectId legal document type without a 500', async () => {
    const res = await request(app).get('/api/legal/documents/not-a-document');
    expect(res.status).toBe(404);
  });
});
