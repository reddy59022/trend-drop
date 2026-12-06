/**
 * Defect batch 13 — mobile API, KYC verification, virtual try-on, price history.
 *
 * Each test below failed against the code as it stood before the fix it
 * documents: a push-token registration that wiped the device's version, a
 * padded token that "unregistered" while the device kept receiving pushes, a
 * preference typo silently discarded, duplicate price rows for an unchanged
 * price, internal counters served on a public history, try-on sessions opened
 * on sold or out-of-market items (and surviving a listing's deletion), a
 * data-payload thumbnail stored in every history row, an unsupported KYC
 * country, and a signed reviewer URL whose lifetime could be negative.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

jest.mock('../config/cloudinary', () => ({
  cloudinary: {
    url: jest.fn((publicId, options) => (
      `https://res.cloudinary.test/${publicId}?expires_at=${options.expires_at}`
    )),
  },
}));

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const PushDevice = require('../models/PushDevice');
const PriceHistory = require('../models/PriceHistory');
const VirtualTryOn = require('../models/VirtualTryOn');
const SellerVerification = require('../models/SellerVerification');
const { sellerReadyFields } = require('./support/sellerReady');
const { signedVerificationDocumentUrl } = require('../services/verificationDocuments');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b13m${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
const api = request(app);
let seq = 0;

const mkUser = async (name, overrides = {}) => {
  seq += 1;
  return User.create({
    name,
    email: `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}_${RUN}_${seq}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    ...overrides,
  });
};
const tokenFor = (user) => jwt.sign({ id: user._id }, SECRET, { expiresIn: '1h' });
const authed = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });

const mkListing = (sellerId, overrides = {}) => Listing.create({
  title: `B13 item ${RUN} ${++seq}`,
  description: 'Batch 13 listing',
  price: 50,
  category: 'Women',
  condition: 'Good',
  images: ['https://example.com/b13.jpg'],
  seller: sellerId,
  quantity: 2,
  currency: 'USD',
  status: 'active',
  shipsFrom: 'US',
  available: true,
  sold: false,
  ...overrides,
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const submitVerification = (token, overrides = {}) => {
  const req = request(app)
    .post('/api/verification')
    .set('Authorization', `Bearer ${token}`)
    .field('legalName', 'Jordan Ellis')
    .field('dateOfBirth', '1990-04-12')
    .field('documentType', 'passport')
    .field('country', overrides.country || 'US')
    .field('street1', '120 Market Street')
    .field('city', 'Austin')
    .field('state', 'TX')
    .field('postalCode', '78701')
    .field('addressCountry', overrides.addressCountry || overrides.country || 'US');
  req.attach('government_id', PNG, { filename: 'passport.png', contentType: 'image/png' });
  req.attach('selfie', PNG, { filename: 'selfie.png', contentType: 'image/png' });
  return req;
};

let seller;
let buyer;
const userIds = [];
const listingIds = [];

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
  seller = await mkUser('B13 Seller');
  buyer = await mkUser('B13 Buyer');
  userIds.push(seller._id, buyer._id);
});

afterAll(async () => {
  await VirtualTryOn.deleteMany({ userId: { $in: userIds } });
  await PriceHistory.deleteMany({ listing: { $in: listingIds } });
  await PushDevice.deleteMany({ userId: { $in: userIds } });
  await SellerVerification.deleteMany({ seller: { $in: userIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('mobile preferences and push registration', () => {
  it('B13.1 keeps the device version a push-token registration does not own', async () => {
    const user = await mkUser('B13 Mobile Prefs');
    userIds.push(user._id);

    await api.put('/api/mobile/preferences')
      .set(authed(user))
      .send({ deviceInfo: { platform: 'iOS', version: '9.9.9' } })
      .expect(200);

    await api.post('/api/mobile/push-token')
      .set(authed(user))
      .send({ token: `tok-prefs-${RUN}`, platform: 'iOS', appVersion: '2.0.0' })
      .expect(200);

    const prefs = await api.get('/api/mobile/preferences').set(authed(user));
    expect(prefs.status).toBe(200);
    // The OS/device version belongs to the preferences screen. Registering a
    // push token used to replace the whole deviceInfo subdocument, dropping it.
    expect(prefs.body.deviceInfo.version).toBe('9.9.9');
    expect(prefs.body.deviceInfo.appVersion).toBe('2.0.0');
    expect(prefs.body.deviceInfo.platform).toBe('iOS');
  });

  it('B13.2 unregisters a token pasted with surrounding whitespace', async () => {
    const user = await mkUser('B13 Mobile Unregister');
    userIds.push(user._id);
    const token = `tok-del-${RUN}`;

    await api.post('/api/mobile/push-token')
      .set(authed(user))
      .send({ token, platform: 'Android' })
      .expect(200);
    expect(await PushDevice.countDocuments({ token })).toBe(1);

    const res = await api.delete('/api/mobile/push-token')
      .set(authed(user))
      .send({ token: `  ${token}  ` });
    expect(res.status).toBe(200);
    // The old lookup matched the padded string exactly, deleted nothing and
    // still answered "unregistered" — the device kept receiving pushes.
    expect(await PushDevice.countDocuments({ token })).toBe(0);
  });

  it('B13.3 rejects a misspelled preference instead of silently dropping it', async () => {
    const user = await mkUser('B13 Mobile Typo');
    userIds.push(user._id);

    const res = await api.put('/api/mobile/preferences')
      .set(authed(user))
      .send({ pushNotifications: { priceDrops: false } });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/priceDrops/);
  });
});

describe('price history', () => {
  it('B13.4 does not record the same price twice but still records a change', async () => {
    const listing = await mkListing(seller._id, { price: 50 });
    listingIds.push(listing._id);

    const first = await api.post('/api/pricehistory')
      .set(authed(seller))
      .send({ listingId: listing._id, price: 50 });
    expect(first.status).toBe(201);

    const duplicate = await api.post('/api/pricehistory')
      .set(authed(seller))
      .send({ listingId: listing._id, price: 50 });
    expect([200, 201]).toContain(duplicate.status);

    // One row for one price: duplicates pushed genuine earlier changes out of
    // the fixed 20-row window the listing page renders.
    expect(await PriceHistory.countDocuments({ listing: listing._id })).toBe(1);

    const change = await api.post('/api/pricehistory')
      .set(authed(seller))
      .send({ listingId: listing._id, price: 40 });
    expect(change.status).toBe(201);
    expect(await PriceHistory.countDocuments({ listing: listing._id })).toBe(2);
  });

  it('B13.5 serves the price points without internal review counters', async () => {
    const listing = await mkListing(seller._id, { price: 45 });
    listingIds.push(listing._id);
    await PriceHistory.create({
      listing: listing._id,
      price: 45,
      notifiedLikers: 7,
      changedBy: buyer._id,
    });

    const res = await api.get(`/api/pricehistory/${listing._id}`);
    expect(res.status).toBe(200);
    expect(res.body[0].price).toBe(45);
    // Public payload: who recorded the change and how many shoppers were
    // notified are internal facts, not buyer-facing price evidence.
    expect(res.body[0].notifiedLikers).toBeUndefined();
    expect(res.body[0].changedBy).toBeUndefined();
  });
});

describe('virtual try-on', () => {
  it('B13.6 refuses a try-on session for a sold item', async () => {
    const sold = await mkListing(seller._id, { sold: true, available: false, quantity: 0 });
    listingIds.push(sold._id);

    const res = await api.post('/api/virtual-try-on/session')
      .set(authed(buyer))
      .send({ listingId: sold._id });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/active listings|no longer available/i);
  });

  it('B13.7 refuses a try-on session for an out-of-stock item', async () => {
    const empty = await mkListing(seller._id, { quantity: 0 });
    listingIds.push(empty._id);

    const res = await api.post('/api/virtual-try-on/session')
      .set(authed(buyer))
      .send({ listingId: empty._id });

    expect(res.status).toBe(400);
  });

  it('B13.8 refuses a try-on session for an item outside the shopper market', async () => {
    const abroad = await mkListing(seller._id, { shipsFrom: 'GB' });
    listingIds.push(abroad._id);

    const res = await api.post('/api/virtual-try-on/session')
      .set(authed(buyer))
      .send({ listingId: abroad._id });

    // The catalog and listing detail hide a cross-border item while
    // international shopping is off; try-on must not reveal its photos.
    expect(res.status).toBe(400);
  });

  it('B13.9 hides history entries whose listing was removed, and 404s a direct read', async () => {
    const listing = await mkListing(seller._id);
    listingIds.push(listing._id);

    const created = await api.post('/api/virtual-try-on/session')
      .set(authed(buyer))
      .send({ listingId: listing._id });
    expect(created.status).toBe(200);

    await Listing.updateOne({ _id: listing._id }, { $set: { status: 'deleted' } });

    const history = await api.get('/api/virtual-try-on').set(authed(buyer));
    expect(history.status).toBe(200);
    const ids = history.body.map((entry) => String(entry.listingId?._id || entry.listingId));
    expect(ids).not.toContain(String(listing._id));

    const direct = await api.get(`/api/virtual-try-on/${listing._id}`).set(authed(buyer));
    expect(direct.status).toBe(404);
  });

  it('B13.10 accepts a captured photo but not a data payload as the thumbnail', async () => {
    const listing = await mkListing(seller._id);
    listingIds.push(listing._id);

    const created = await api.post('/api/virtual-try-on/session')
      .set(authed(buyer))
      .send({ listingId: listing._id });
    expect(created.status).toBe(200);
    const id = created.body._id;

    // The captured frame may be inline; the thumbnail is rendered for every
    // row of the history list, so a base64 blob there is stored 50 times over.
    const inline = await api.put(`/api/virtual-try-on/${id}`)
      .set(authed(buyer))
      .send({ imageUrl: 'data:image/png;base64,iVBORw0KGgo=' });
    expect(inline.status).toBe(200);

    const blob = await api.put(`/api/virtual-try-on/${id}`)
      .set(authed(buyer))
      .send({ thumbnailUrl: 'data:image/png;base64,iVBORw0KGgo=' });
    expect(blob.status).toBe(400);
    expect(blob.body.message).toMatch(/thumbnailUrl/i);
  });
});

describe('KYC verification', () => {
  it('B13.11 rejects a country code that is not a supported market', async () => {
    const applicant = await mkUser('B13 Kyc Country', sellerReadyFields());
    userIds.push(applicant._id);

    const res = await submitVerification(tokenFor(applicant), { country: 'ZZ', addressCountry: 'ZZ' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/country/i);
    expect(await SellerVerification.countDocuments({ seller: applicant._id })).toBe(0);
  });
});

describe('identity document links', () => {
  it('B13.12 never signs a reviewer link with a lifetime in the past', async () => {
    process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud';
    process.env.CLOUDINARY_API_KEY = 'test-key';
    process.env.CLOUDINARY_API_SECRET = 'test-secret';
    try {
      const document = { publicId: 'trend-drop/kyc/abc123', resourceType: 'image', format: 'jpg' };
      const nowSeconds = Math.floor(Date.now() / 1000);

      for (const ttl of [-30, 0, 2, Number.NaN]) {
        const url = signedVerificationDocumentUrl(document, ttl);
        expect(url).toMatch(/expires_at=/);
        const expiry = Number(url.split('expires_at=')[1]);
        expect(Number.isFinite(expiry)).toBe(true);
        // A negative or zero lifetime handed the reviewer a link that was
        // already expired; a sub-minute one expired while the page loaded.
        expect(expiry).toBeGreaterThan(nowSeconds + 30);
      }
    } finally {
      delete process.env.CLOUDINARY_CLOUD_NAME;
      delete process.env.CLOUDINARY_API_KEY;
      delete process.env.CLOUDINARY_API_SECRET;
    }
  });
});
