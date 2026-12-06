/**
 * Defect batch 5 — auth, accounts, notifications, saved searches, legal.
 *
 * Every test below failed on the code as it stood before the fix it documents.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const SavedSearch = require('../models/SavedSearch');
const RecentlyViewed = require('../models/RecentlyViewed');
const Wishlist = require('../models/Wishlist');
const Cart = require('../models/Cart');

const RUN = `d5acc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const password = 'StrongPass123!';
const JWT_SECRET = process.env.JWT_SECRET;

const createUser = (overrides = {}) => User.create({
  name: 'Batch5 Account',
  email: `u${Math.random().toString(36).slice(2, 9)}_${RUN}@example.com`,
  password,
  country: 'US',
  emailVerified: true,
  authProvider: 'email',
  ...overrides,
});

const tokenFor = (user) => jwt.sign(
  { id: user._id, tv: user.tokenVersion || 0 },
  JWT_SECRET,
  { expiresIn: '1h' },
);

const auth = (res, user) => res.set('Authorization', `Bearer ${tokenFor(user)}`);

const makeListing = (sellerId, overrides = {}) => Listing.create({
  title: 'Batch5 item',
  description: 'Test',
  price: 25,
  category: 'Men',
  condition: 'Good',
  seller: sellerId,
  available: true,
  sold: false,
  status: 'active',
  ...overrides,
});

describe('batch 5 — account, auth and notification defects', () => {
  test('B5.1 the public profile does not list suspended or deleted accounts as followers', async () => {
    const holder = await createUser();
    const active = await createUser({ name: 'Active Follower' });
    const suspended = await createUser({ name: 'Suspended Follower', role: 'suspended' });
    const deleted = await createUser({ name: 'Deleted Follower', deletedAt: new Date() });
    await User.updateOne(
      { _id: holder._id },
      { $set: { followers: [active._id, suspended._id, deleted._id] } },
    );

    const res = await request(app).get(`/api/users/${holder._id}`);

    expect(res.status).toBe(200);
    const ids = (res.body.user.followers || []).map((f) => String(f._id || f));
    expect(ids).toContain(String(active._id));
    // GET /api/users/:id/followers already hides these people; the profile
    // above the list must not advertise a suspended or anonymized account.
    expect(ids).not.toContain(String(suspended._id));
    expect(ids).not.toContain(String(deleted._id));
  });

  test('B5.2 GET /api/users/:id/notifications pages newest first', async () => {
    const user = await createUser({
      notifications: [
        { type: 'follow', message: 'oldest', createdAt: new Date(Date.now() - 30_000) },
        { type: 'follow', message: 'middle', createdAt: new Date(Date.now() - 20_000) },
        { type: 'follow', message: 'newest', createdAt: new Date(Date.now() - 10_000) },
      ],
    });

    const res = await auth(request(app).get(`/api/users/${user._id}/notifications?page=1&limit=2`), user);

    expect(res.status).toBe(200);
    // GET /api/notifications sorts newest-first; this sibling endpoint served
    // the raw array, so page 1 was the oldest notifications.
    expect(res.body.notifications.map((n) => n.message)).toEqual(['newest', 'middle']);
    expect(res.body.pagination.total).toBe(3);
  });

  test('B5.3 an account cannot follow itself by writing its own id in upper case', async () => {
    const user = await createUser();

    const res = await auth(
      request(app).post(`/api/users/${String(user._id).toUpperCase()}/follow`),
      user,
    );

    expect(res.status).toBe(400);
    const fresh = await User.findById(user._id).select('following followers');
    expect(fresh.following.map(String)).not.toContain(String(user._id));
    expect(fresh.followers.map(String)).not.toContain(String(user._id));
  });

  test('B5.4 a saved-search update with null fields keeps the stored values', async () => {
    const user = await createUser();
    const saved = await SavedSearch.create({
      user: user._id,
      name: 'Keep me',
      query: 'shoes',
      filters: { brand: 'Nike' },
    });

    const res = await auth(
      request(app).put(`/api/saved-searches/${saved._id}`).send({ name: null, query: null, filters: null }),
      user,
    );

    expect(res.status).toBe(200);
    const fresh = await SavedSearch.findById(saved._id);
    // The request guard documents null as "not provided"; it used to be
    // written through and blanked the saved search.
    expect(fresh.name).toBe('Keep me');
    expect(fresh.query).toBe('shoes');
    expect(fresh.filters.brand).toBe('Nike');
  });

  test('B5.5 deleting an account removes its personal data records', async () => {
    const user = await createUser();
    const listing = await makeListing((await createUser())._id);
    await SavedSearch.create({ user: user._id, name: 'Personal search', query: 'bags' });
    await RecentlyViewed.create({ userId: user._id, listingId: listing._id });
    await Wishlist.create({ user: user._id, items: [{ listing: listing._id }] });
    await Cart.create({ user: user._id, items: [{ listing: listing._id, quantity: 1 }] });

    const res = await auth(request(app).delete('/api/auth/account'), user);

    expect(res.status).toBe(200);
    expect(await SavedSearch.countDocuments({ user: user._id })).toBe(0);
    expect(await RecentlyViewed.countDocuments({ userId: user._id })).toBe(0);
    expect(await Wishlist.countDocuments({ user: user._id })).toBe(0);
    expect(await Cart.countDocuments({ user: user._id })).toBe(0);
  });

  test('B5.6 changing country moves the account into the new market’s currency', async () => {
    const user = await createUser({ currency: 'USD', balance: { available: 0, pending: 0, currency: 'USD' } });

    const res = await auth(request(app).put('/api/auth/profile').send({ country: 'GB' }), user);

    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('GBP');
    const fresh = await User.findById(user._id).select('currency balance legalConsent');
    expect(fresh.currency).toBe('GBP');
    // Money and the legal boundary follow the account's market: registration
    // derives both from the country, and a later move must not leave the
    // balance labelled in the old currency or consent recorded elsewhere.
    expect(fresh.balance.currency).toBe('GBP');
    expect(fresh.legalConsent.country).toBe('GB');
  });

  test('B5.7 consent status reports the seller agreement sellers must accept', async () => {
    const { CURRENT_VERSIONS } = require('../config/legal');
    const user = await createUser({
      legalConsent: {
        termsVersion: CURRENT_VERSIONS.terms,
        privacyVersion: CURRENT_VERSIONS.privacy,
        attendedAt: undefined,
        acceptedAt: new Date(),
      },
      ageConfirmed: true,
    });

    const res = await auth(request(app).get('/api/legal/consent-status'), user);

    expect(res.status).toBe(200);
    expect(res.body.current.terms).toBe(true);
    expect(res.body.current.privacy).toBe(true);
    // Seller onboarding refuses with 428 until the seller agreement is
    // accepted; the status endpoint must say so instead of reporting a
    // fully up-to-date account.
    expect(res.body.current.seller).toBe(false);
    expect(res.body.needsSellerConsent).toBe(true);
    // Buyers are not blocked on the seller agreement.
    expect(res.body.needsReconsent).toBe(false);
  });

  test('B5.8 Facebook sign-in needs only the access token the client already holds', async () => {
    const email = `fb_only_${RUN}@example.com`;
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ id: `fb_${RUN}`, name: 'FB Only Token', email }),
    }));
    try {
      const res = await request(app).post('/api/auth/facebook').send({ accessToken: 'valid-fb-token' });
      expect(res.status).toBe(200);
      expect(res.body.token).toBeDefined();
      expect(res.body.user.email).toBe(email);
    } finally {
      global.fetch = originalFetch;
    }
  });

  test('B5.9 registration reports emailSent as a boolean, not the transport object', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .field('name', 'Batch5 Registrant')
      .field('email', `reg_${RUN}@example.com`)
      .field('password', password)
      .field('country', 'US')
      .field('termsVersion', '2026-09-18.1')
      .field('privacyVersion', '2026-09-18.1')
      .field('termsAccepted', 'true')
      .field('privacyAccepted', 'true')
      .field('ageConfirmed', 'true');

    expect(res.status).toBe(201);
    // sendVerificationEmail resolves { emailSent: false, skipped: true } when
    // no transport is configured; forwarding that object made every client
    // truthiness check believe the email had been delivered.
    expect(typeof res.body.emailSent).toBe('boolean');
    expect(res.body.emailSent).toBe(false);
  });

  test('B5.10 a seller’s own listing list excludes deleted tombstones', async () => {
    const seller = await createUser();
    const active = await makeListing(seller._id, { title: 'Still for sale' });
    await makeListing(seller._id, { title: 'Removed item', status: 'deleted', available: false });

    const res = await auth(request(app).get('/api/users/me/listings'), seller);

    expect(res.status).toBe(200);
    const titles = res.body.listings.map((l) => l.title);
    expect(titles).toContain('Still for sale');
    // Deleting a listing only tombstones it for order history; it must not
    // keep showing up in the seller's own closet forever.
    expect(titles).not.toContain('Removed item');
    expect(res.body.listings.map((l) => String(l._id))).toContain(String(active._id));
  });
});

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.close().catch(() => {});
  }
});
