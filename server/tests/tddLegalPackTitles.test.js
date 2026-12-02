/**
 * Public presentation of a published country policy pack.
 *
 * The admin UI's own pack template stores documents as `{ type, version,
 * content: { sections } }` — no human title — while bootstrap drafts store
 * `content.title`. The public reader must never title a document with its raw
 * slug ("terms"), and every country response must carry the same mandatory
 * rights summary the list endpoint already returns.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const User = require('../models/User');
const JurisdictionPolicyPack = require('../models/JurisdictionPolicyPack');
const { getDocument } = require('../config/legal');

const COUNTRY = 'ZZ';
const VERSION = 'ZZ-2026.1';

let counsel;

const packDocument = (type, content, translations = []) => ({
  type,
  version: VERSION,
  content,
  checksum: 'checksum',
  translations: translations.map((translation) => ({
    ...translation,
    checksum: 'checksum',
    updatedAt: new Date(),
  })),
});

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
  await JurisdictionPolicyPack.deleteMany({ country: COUNTRY });
  counsel = await User.create({
    name: 'Legal Pack Counsel',
    email: `legalpack_${Date.now()}@example.com`,
    password: 'StrongPass123!',
    role: 'legal_counsel',
    emailVerified: true,
    country: 'US',
  });
  await JurisdictionPolicyPack.create({
    country: COUNTRY,
    version: VERSION,
    status: 'published',
    language: 'de',
    requiredLanguages: ['en', 'de'],
    changeSummary: 'Counsel-authored pack without document titles',
    mandatoryRightsSummary: 'Statutory consumer rights cannot be waived.',
    governingLaw: 'Local law',
    disputeResolution: 'Local courts',
    createdBy: counsel._id,
    publishedBy: counsel._id,
    publishedAt: new Date(),
    documents: [
      // The admin UI template shape: no title in the content.
      packDocument('terms', { sections: [['Acceptance', 'English terms body.']] }, [
        { language: 'de', content: { sections: [['Vertragsschluss', 'Deutscher Vertragstext.']] }, updatedBy: counsel._id },
      ]),
      // A counsel-authored translation title must win over the baseline.
      packDocument('privacy', { sections: [['Controller', 'English privacy body.']] }, [
        { language: 'de', content: { title: 'Datenschutzhinweis', sections: [['Verantwortlicher', 'Deutscher Datenschutztext.']] }, updatedBy: counsel._id },
      ]),
      // A baseline-content title must win over the registry default.
      packDocument('buyer', { title: 'Custom Buyer Rules', sections: [['Returns', 'Custom body.']] }),
    ],
  });
});

afterAll(async () => {
  await JurisdictionPolicyPack.deleteMany({ country: COUNTRY });
  if (counsel) await User.deleteMany({ _id: counsel._id });
});

describe('published policy packs keep human document titles', () => {
  test('the document list never exposes raw slugs as titles', async () => {
    const res = await request(app).get(`/api/legal/documents?country=${COUNTRY}&language=de`);

    expect(res.status).toBe(200);
    const byType = Object.fromEntries(res.body.documents.map((doc) => [doc.type, doc]));

    // No title anywhere in the pack for terms: the reviewed registry title wins.
    expect(byType.terms.title).toBe(getDocument('terms').title);
    expect(byType.terms.title).not.toBe('terms');
    // An authored translation title is what a German reader must see.
    expect(byType.privacy.title).toBe('Datenschutzhinweis');
    // Content that does carry a title keeps it.
    expect(byType.buyer.title).toBe('Custom Buyer Rules');

    expect(byType.terms.localized).toBe(true);
    expect(byType.buyer.localized).toBe(false);
  });

  test('a single pack document keeps its human title and language', async () => {
    const res = await request(app).get(`/api/legal/documents/terms?country=${COUNTRY}&language=de`);

    expect(res.status).toBe(200);
    expect(res.body.document.title).toBe(getDocument('terms').title);
    expect(res.body.document.language).toBe('de');
    expect(res.body.document.localized).toBe(true);
    expect(res.body.document.content.sections[0][1]).toBe('Deutscher Vertragstext.');
  });

  test('the authored translation title wins on the single-document route', async () => {
    const res = await request(app).get(`/api/legal/documents/privacy?country=${COUNTRY}&language=de`);

    expect(res.status).toBe(200);
    expect(res.body.document.title).toBe('Datenschutzhinweis');
  });

  test('a language with no translation falls back to the baseline content and title', async () => {
    const res = await request(app).get(`/api/legal/documents/buyer?country=${COUNTRY}&language=en`);

    expect(res.status).toBe(200);
    expect(res.body.document.localized).toBe(false);
    expect(res.body.document.title).toBe('Custom Buyer Rules');
    expect(res.body.document.content.sections[0][1]).toBe('Custom body.');
  });
});

describe('country policy detail matches the list contract', () => {
  test('the single-document country policy carries the mandatory rights summary', async () => {
    const res = await request(app).get(`/api/legal/documents/terms?country=${COUNTRY}&language=de`);

    expect(res.status).toBe(200);
    expect(res.body.countryPolicy.status).toBe('approved');
    expect(res.body.countryPolicy.version).toBe(VERSION);
    expect(res.body.countryPolicy.governingLaw).toBe('Local law');
    expect(res.body.countryPolicy.mandatoryRightsSummary).toBe('Statutory consumer rights cannot be waived.');
    expect(res.body.countryPolicy.requiredLanguages).toEqual(['en', 'de']);

    // Both public shapes must describe the same country policy.
    const list = await request(app).get(`/api/legal/documents?country=${COUNTRY}&language=de`);
    expect(list.body.countryPolicy.mandatoryRightsSummary).toBe(res.body.countryPolicy.mandatoryRightsSummary);
  });

  test('unknown document types still 404 under a published pack', async () => {
    const res = await request(app).get(`/api/legal/documents/not-a-document?country=${COUNTRY}`);

    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/not found/i);
  });
});
