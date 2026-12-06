/**
 * Defect batch 13 — collections, recently viewed, ratings, onboarding, size
 * guides, legal documents and deep-link verification.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents (see each test's comment for the defect).
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Collection = require('../models/Collection');
const RecentlyViewed = require('../models/RecentlyViewed');
const Transaction = require('../models/Transaction');
const LegalAcceptance = require('../models/LegalAcceptance');
const JurisdictionPolicyPack = require('../models/JurisdictionPolicyPack');
const { getJwtSecret } = require('../config/security');
const { CURRENT_VERSIONS } = require('../config/legal');

const RUN = `b13c_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const users = [];
const listings = [];
const collections = [];

const tokenFor = (user) => jwt.sign({ id: user._id }, getJwtSecret(), { expiresIn: '1d' });

const makeUser = async (label, extra = {}) => {
  const user = await User.create({
    name: `B13 ${label}`,
    email: `b13_${label}_${RUN}@example.test`,
    password: 'StrongPass123!',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    role: 'user',
    ...extra,
  });
  users.push(user._id);
  return user;
};

const makeListing = async (sellerId, overrides = {}) => {
  const listing = await Listing.create({
    seller: sellerId,
    title: `B13 listing ${Math.random().toString(36).slice(2, 8)}`,
    description: 'Defect batch 13 fixture',
    price: 40,
    category: 'Women',
    condition: 'Good',
    quantity: 1,
    status: 'active',
    available: true,
    sold: false,
    shipsFrom: 'US',
    ...overrides,
  });
  listings.push(listing._id);
  return listing;
};

const makeCollection = async (sellerId, listingIds = []) => {
  const collection = await Collection.create({
    seller: sellerId,
    name: `B13 collection ${Math.random().toString(36).slice(2, 8)}`,
    listings: listingIds,
  });
  collections.push(collection._id);
  return collection;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

afterAll(async () => {
  await Promise.all([
    Collection.deleteMany({ _id: { $in: collections } }),
    Listing.deleteMany({ _id: { $in: listings } }),
    RecentlyViewed.deleteMany({ userId: { $in: users } }),
    Transaction.deleteMany({ buyer: { $in: users } }),
    LegalAcceptance.deleteMany({ user: { $in: users } }),
    JurisdictionPolicyPack.deleteMany({ country: 'AX' }),
  ]);
  await User.deleteMany({ _id: { $in: users } });
});

describe('Defect batch 13 — collections', () => {
  test('B13C.1 a whitespace-only collection name is a client error, not a 500', async () => {
    // Defect: '   ' passed the truthiness and length checks, then the schema's
    // required+trim rules rejected it as a ValidationError -> 500.
    const seller = await makeUser('coll_blank');
    const res = await request(app)
      .post('/api/collections')
      .set('Authorization', `Bearer ${tokenFor(seller)}`)
      .send({ name: '   ' });
    expect(res.status).toBe(400);
  });

  test('B13C.2 an unbounded collection image is rejected', async () => {
    // Defect: `image` had no length limit anywhere (route or schema), so a
    // single request could store a multi-megabyte data URL in the collection
    // document that every public read then serves.
    const seller = await makeUser('coll_image');
    const res = await request(app)
      .post('/api/collections')
      .set('Authorization', `Bearer ${tokenFor(seller)}`)
      .send({ name: 'Huge image', image: `data:image/png;base64,${'A'.repeat(5000)}` });
    expect(res.status).toBe(400);
  });

  test('B13C.3 clearing a collection description stores an empty string, not null', async () => {
    // Defect: the update route assigned `null` straight to a String path while
    // create stores ''. Readers that do `collection.description.length` (or
    // render it directly) then blow up on a null for the same field.
    const seller = await makeUser('coll_desc');
    const collection = await makeCollection(seller._id);
    const res = await request(app)
      .put(`/api/collections/${collection._id}`)
      .set('Authorization', `Bearer ${tokenFor(seller)}`)
      .send({ description: null });
    expect(res.status).toBe(200);
    expect(res.body.description).toBe('');
  });

  test('B13C.4 a soft-deleted listing cannot be added to a collection', async () => {
    // Defect: only ownership was checked, so a listing the seller had deleted
    // was accepted into the collection. The public read filters it out, so the
    // collection silently claimed an item nobody can ever see or buy.
    const seller = await makeUser('coll_deleted');
    const collection = await makeCollection(seller._id);
    const gone = await makeListing(seller._id, { status: 'deleted', available: false });

    const res = await request(app)
      .post(`/api/collections/${collection._id}/listings`)
      .set('Authorization', `Bearer ${tokenFor(seller)}`)
      .send({ listingId: String(gone._id) });
    expect(res.status).toBe(400);
  });

  test('B13C.10 replacing the whole listing set rejects deleted listings too', async () => {
    // Defect: the PUT path validated ids and ownership only, so the same
    // deleted listing the single-add route would refuse (after its fix) could
    // still be written through a full replacement.
    const seller = await makeUser('coll_put_deleted');
    const collection = await makeCollection(seller._id);
    const active = await makeListing(seller._id);
    const gone = await makeListing(seller._id, { status: 'deleted', available: false });

    const res = await request(app)
      .put(`/api/collections/${collection._id}`)
      .set('Authorization', `Bearer ${tokenFor(seller)}`)
      .send({ listings: [String(active._id), String(gone._id)] });
    expect(res.status).toBe(400);
  });
});

describe('Defect batch 13 — recently viewed', () => {
  test('B13C.5 deleted listings do not starve a page of recently viewed items', async () => {
    // Defect: `limit` was applied in the query BEFORE the deleted-listing rows
    // were filtered out of the response. Three recent rows pointing at removed
    // listings consumed the whole page, so a shopper with a longer history saw
    // an empty "Recently Viewed" list even though valid items were older.
    const buyer = await makeUser('rv_starve');
    const active = [];
    for (let i = 0; i < 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      active.push(await makeListing(buyer._id));
    }
    const removed = [];
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      removed.push(await makeListing(buyer._id, { status: 'deleted', available: false }));
    }

    const old = new Date(Date.now() - 60 * 60 * 1000);
    await RecentlyViewed.insertMany([
      ...active.map((listing, index) => ({
        userId: buyer._id, listingId: listing._id, viewedAt: new Date(old.getTime() + index * 1000),
      })),
      ...removed.map((listing, index) => ({
        userId: buyer._id, listingId: listing._id, viewedAt: new Date(),
      })),
    ]);

    const res = await request(app)
      .get('/api/recently-viewed')
      .query({ limit: 2 })
      .set('Authorization', `Bearer ${tokenFor(buyer)}`);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items.map((entry) => String(entry._id)).sort())
      .toEqual(active.map((listing) => String(listing._id)).sort());
  });
});

describe('Defect batch 13 — ratings', () => {
  const makeDeliveredTransaction = async (buyer, seller, listing, status = 'delivered') => Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: seller._id,
    quantity: 1,
    itemPrice: listing.price,
    currency: 'USD',
    paymentBreakdown: {
      subtotal: listing.price,
      shippingCost: 5,
      buyerProtectionFee: 2,
      totalPaid: listing.price + 7,
      platformFee: 4,
      sellerEarnings: listing.price - 4,
    },
    shippingAddress: {
      fullName: 'B13 Buyer', street1: '1 St', city: 'C', state: 'S', postalCode: '0', country: 'US',
    },
    status,
  });

  test('B13C.6 a fractional star rating is rejected', async () => {
    // Defect: any finite number in [1,5] was accepted, so a client could submit
    // 4.5 (or 2.999) and drag a seller's average to a value no buyer can pick.
    const seller = await makeUser('rate_frac_seller');
    const buyer = await makeUser('rate_frac_buyer');
    const listing = await makeListing(seller._id);
    await makeDeliveredTransaction(buyer, seller, listing);

    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ listingId: String(listing._id), rating: 4.5, review: 'Half a star' });
    expect(res.status).toBe(400);
  });

  test('B13C.7 a whitespace-only review is stored as no review', async () => {
    // Defect: the length check let '   ' through, so a rating with no words was
    // stored with a non-empty review that renders as a blank comment block.
    const seller = await makeUser('rate_ws_seller');
    const buyer = await makeUser('rate_ws_buyer');
    const listing = await makeListing(seller._id);
    await makeDeliveredTransaction(buyer, seller, listing);

    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ listingId: String(listing._id), rating: 5, review: '    ' });
    expect(res.status).toBe(201);
    expect(res.body.review).toBe('');
  });
});

describe('Defect batch 13 — onboarding', () => {
  test('B13C.9 replaying a completed step keeps its original completion time', async () => {
    // Defect: every replay overwrote completedAt with "now", so the recorded
    // date the seller finished a step was lost the second time the step was
    // (re)sent — which mobile clients do on resume.
    const seller = await makeUser('onb_replay');
    const token = tokenFor(seller);

    const first = await request(app)
      .post('/api/users/me/onboarding/complete-step')
      .set('Authorization', `Bearer ${token}`)
      .send({ step: 'profileSetup' });
    expect(first.status).toBe(200);
    const original = first.body.onboarding.steps.profileSetup.completedAt;
    expect(original).toBeTruthy();

    await new Promise((resolve) => setTimeout(resolve, 25));

    const second = await request(app)
      .post('/api/users/me/onboarding/complete-step')
      .set('Authorization', `Bearer ${token}`)
      .send({ step: 'profileSetup' });
    expect(second.status).toBe(200);
    expect(new Date(second.body.onboarding.steps.profileSetup.completedAt).getTime())
      .toBe(new Date(original).getTime());
  });

});

describe('Defect batch 13 — size guides', () => {
  test('B13C.11 a padded category still resolves its size guide', async () => {
    // Defect: the lookup lower-cased the path segment but never trimmed it, so
    // a link built with a stray space answered 404 for a guide that exists.
    const res = await request(app).get(`/api/size-guides/${encodeURIComponent(' Women ')}`);
    expect(res.status).toBe(200);
    expect(res.body.measurements).toBeDefined();
    expect(Object.keys(res.body.sizing)).toContain('M');
  });

  test('B13C.12 a measurement-free recommendation request is refused', async () => {
    // Defect: with no measurements at all the route still answered
    // `recommendedSize: 'M', confidenceScore: 85` — a confident size invented
    // from nothing, which the client then presented as a fit prediction.
    const seller = await makeUser('size_empty');
    const res = await request(app)
      .post('/api/size-guides/recommendations')
      .set('Authorization', `Bearer ${tokenFor(seller)}`)
      .send({});
    expect(res.status).toBe(400);
  });
});

describe('Defect batch 13 — legal documents', () => {
  test('B13C.13 a failed evidence write does not contradict a recorded consent', async () => {
    // Defect: the user's consent was written first, then the audit row. If the
    // audit insert failed the route answered 500, telling the buyer nothing was
    // recorded while their account said otherwise — so they retried and stacked
    // duplicate acceptances.
    const buyer = await makeUser('legal_evidence');
    const spy = jest.spyOn(LegalAcceptance, 'create').mockRejectedValueOnce(new Error('audit write failed'));
    try {
      const res = await request(app)
        .post('/api/legal/accept')
        .set('Authorization', `Bearer ${tokenFor(buyer)}`)
        .send({
          termsVersion: CURRENT_VERSIONS.terms,
          privacyVersion: CURRENT_VERSIONS.privacy,
          ageConfirmed: true,
        });
      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(true);
    } finally {
      spy.mockRestore();
    }

    const stored = await User.findById(buyer._id).select('legalConsent ageConfirmed');
    expect(stored.ageConfirmed).toBe(true);
    expect(stored.legalConsent.termsVersion).toBe(CURRENT_VERSIONS.terms);
  });

  test('B13C.14 a published pack still reports the versions of documents it omits', async () => {
    // Defect: `versions` was built from the pack's own documents only, so a
    // pack that published terms (and left privacy to the platform baseline)
    // made the client believe no privacy version existed at all.
    await JurisdictionPolicyPack.create({
      country: 'AX',
      version: `${RUN}-1`,
      status: 'published',
      language: 'en',
      requiredLanguages: ['en'],
      changeSummary: 'Batch 13 fixture pack',
      mandatoryRightsSummary: 'Consumer rights unchanged.',
      documents: [{
        type: 'terms',
        version: `${RUN}-terms`,
        content: { sections: [] },
        checksum: 'a'.repeat(64),
      }],
      createdBy: (await makeUser('legal_pack'))._id,
      publishedAt: new Date(),
    });

    const res = await request(app).get('/api/legal/documents').query({ country: 'AX' });
    expect(res.status).toBe(200);
    expect(res.body.versions.terms).toBe(`${RUN}-terms`);
    expect(res.body.versions.privacy).toBe(CURRENT_VERSIONS.privacy);
  });
});

describe('Defect batch 13 — deep link verification', () => {
  test('B13C.15 a truncated certificate fingerprint is not published as configured', async () => {
    // Defect: any even-length hex run of 6+ characters was published as an
    // Android signing fingerprint. 'AA:BB:CC' is three bytes — Android can
    // never verify it, so the endpoint reported "configured" while every App
    // Link stayed broken.
    const saved = process.env.ANDROID_SHA256_FINGERPRINTS;
    process.env.ANDROID_SHA256_FINGERPRINTS = 'AA:BB:CC';
    try {
      const res = await request(app).get('/.well-known/assetlinks.json');
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('not_configured');

      const real = '14:6D:E9:83:C5:73:06:50:D8:EE:B9:95:2F:34:FC:64:AD:A3:7E:DD:6C:3F:5A:FA:19:2C:41:93:1E:6A:54:38';
      process.env.ANDROID_SHA256_FINGERPRINTS = `${real},AA:BB:CC`;
      const mixed = await request(app).get('/.well-known/assetlinks.json');
      expect(mixed.status).toBe(200);
      expect(mixed.body[0].target.sha256_cert_fingerprints).toEqual([
        '146DE983C5730650D8EEB9952F34FC64ADA37EDD6C3F5AFA192C41931E6A5438',
      ]);
    } finally {
      if (saved === undefined) delete process.env.ANDROID_SHA256_FINGERPRINTS;
      else process.env.ANDROID_SHA256_FINGERPRINTS = saved;
    }
  });
});
