/**
 * Defect batch 5 — catalog, listings, search, wishlist and collections.
 *
 * Every test here failed against the code as it stood before the fix it
 * documents. Fixtures are created through the models so the tests exercise
 * routing and validation only, never the upload/readiness pipeline.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Wishlist = require('../models/Wishlist');
const Collection = require('../models/Collection');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const RUN = `b5_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const emailFor = (name) => `${name}_${RUN}@example.com`;

const address = {
  fullName: 'Batch Five',
  street1: '123 Main Street',
  city: 'Los Angeles',
  state: 'CA',
  postalCode: '90001',
  country: 'US',
  phone: '+13105550100',
};

const ONBOARDING = {
  steps: {
    profileSetup: { completed: true },
    shippingSetup: { completed: true },
    paymentSetup: { completed: true },
    tipsReview: { completed: true },
  },
};

const makeUser = async (name, extra = {}) => {
  const user = await User.create({
    name: `B5 ${name}`,
    email: emailFor(name.toLowerCase().replace(/[^a-z0-9]/g, '')),
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    shippingAddress: address,
    onboarding: ONBOARDING,
    ...extra,
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '1h' }) };
};

const makeListing = async (seller, overrides = {}) => Listing.create({
  title: `B5 item ${Math.random().toString(36).slice(2, 8)}`,
  description: 'batch five fixture',
  price: 100,
  currency: 'USD',
  category: 'Women',
  condition: 'New with tags',
  images: ['https://example.com/item.jpg'],
  seller,
  quantity: 1,
  status: 'active',
  ...overrides,
});

const auth = (token) => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

afterAll(async () => {
  const users = await User.find({ email: new RegExp(`_${RUN}@example\\.com$`) }).select('_id');
  const ids = users.map((u) => u._id);
  await Listing.deleteMany({ seller: { $in: ids } });
  await Wishlist.deleteMany({ user: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
  await mongoose.disconnect();
});

describe('listing edit validation', () => {
  test('a whitespace-only title is refused instead of blanking the listing', async () => {
    const { user, token } = await makeUser('titleseller');
    const listing = await makeListing(user._id);
    const res = await request(app)
      .put(`/api/listings/${listing._id}`)
      .set(auth(token))
      .send({ title: '   ' });
    expect(res.status).toBe(400);
    const fresh = await Listing.findById(listing._id);
    expect(fresh.title).toBe(listing.title);
  });

  test('a non-string title/description/brand/size is a 400, not a CastError 500', async () => {
    const { user, token } = await makeUser('typeseller');
    const listing = await makeListing(user._id);
    const cases = [
      { title: { $gt: '' } },
      { description: { nested: true } },
      { brand: { $ne: null } },
      { size: ['M'] },
    ];
    for (const body of cases) {
      const res = await request(app).put(`/api/listings/${listing._id}`).set(auth(token)).send(body);
      expect(res.status).toBe(400);
    }
    const fresh = await Listing.findById(listing._id);
    expect(fresh.title).toBe(listing.title);
  });

  test('an unsupported weight unit cannot be stored on an edit', async () => {
    const { user, token } = await makeUser('unitseller');
    const listing = await makeListing(user._id);
    const res = await request(app)
      .put(`/api/listings/${listing._id}`)
      .set(auth(token))
      .send({ weightUnit: 'stone' });
    expect(res.status).toBe(400);
    const fresh = await Listing.findById(listing._id);
    expect(fresh.weightUnit).toBe('kg');
  });

  test('a collection stops accepting listings at its cap instead of bloating one document', async () => {
    const { user, token } = await makeUser('colcapseller');
    const listing = await makeListing(user._id);
    const created = await request(app)
      .post('/api/collections')
      .set(auth(token))
      .send({ name: `B5 cap ${RUN}` });
    expect(created.status).toBe(201);
    const filler = Array.from({ length: 500 }, () => new mongoose.Types.ObjectId());
    await Collection.updateOne({ _id: created.body._id }, { $set: { listings: filler } });

    const res = await request(app)
      .post(`/api/collections/${created.body._id}/listings`)
      .set(auth(token))
      .send({ listingId: listing._id });
    expect(res.status).toBe(400);
    const fresh = await Collection.findById(created.body._id);
    expect(fresh.listings.length).toBe(500);
  });
});

describe('public listing reads', () => {
  test('the similar-items strip never links to an out-of-stock listing', async () => {
    const { user } = await makeUser('simseller');
    const shown = await makeListing(user._id, { category: 'Home' });
    const outOfStock = await makeListing(user._id, { category: 'Home', quantity: 0 });

    const res = await request(app).get(`/api/listings/${shown._id}`);
    expect(res.status).toBe(200);
    const ids = res.body.similar.map((l) => String(l._id));
    expect(ids).not.toContain(String(outOfStock._id));
  });

  test('a hidden draft cannot be shared by someone else', async () => {
    const { user, token: sellerToken } = await makeUser('draftseller');
    const { token: otherToken } = await makeUser('draftother');
    const draft = await makeListing(user._id, { status: 'draft', available: false });

    const res = await request(app).post(`/api/listings/${draft._id}/share`).set(auth(otherToken));
    expect(res.status).toBe(404);
    const fresh = await Listing.findById(draft._id);
    expect(fresh.shares.length).toBe(0);
    // The owner may still share their own draft.
    const own = await request(app).post(`/api/listings/${draft._id}/share`).set(auth(sellerToken));
    expect(own.status).toBe(200);
  });
});

describe('relist input integrity', () => {
  test('a relist with non-string images is a 400, not a 500', async () => {
    const { user, token } = await makeUser('relistseller');
    const sold = await makeListing(user._id, { sold: true, status: 'active', quantity: 1 });
    const res = await request(app)
      .post(`/api/listings/${sold._id}/relist`)
      .set(auth(token))
      .send({ images: [{ url: 'https://example.com/x.jpg' }] });
    expect(res.status).toBe(400);
  });

  test('a relist with an over-long title or unknown category is a 400, not a 500', async () => {
    const { user, token } = await makeUser('relistseller2');
    const sold = await makeListing(user._id, { sold: true, status: 'active', quantity: 1 });
    const longTitle = await request(app)
      .post(`/api/listings/${sold._id}/relist`)
      .set(auth(token))
      .send({ title: 'x'.repeat(200) });
    expect(longTitle.status).toBe(400);
    const badCategory = await request(app)
      .post(`/api/listings/${sold._id}/relist`)
      .set(auth(token))
      .send({ category: 'Spaceships' });
    expect(badCategory.status).toBe(400);
  });
});

describe('unbounded collections on a single document', () => {
  test('a listing stops accepting comments once its per-listing cap is reached', async () => {
    const { user } = await makeUser('commentseller');
    const { token: commenterToken } = await makeUser('commenter');
    const listing = await makeListing(user._id);
    const comments = Array.from({ length: 500 }, (_, i) => ({ user, text: `seed ${i}` }));
    await Listing.updateOne({ _id: listing._id }, { $push: { comments: { $each: comments } } });

    const res = await request(app)
      .post(`/api/listings/${listing._id}/comment`)
      .set(auth(commenterToken))
      .send({ text: 'one more' });
    expect(res.status).toBe(400);
    const fresh = await Listing.findById(listing._id).select('comments');
    expect(fresh.comments.length).toBe(500);
  });

  test('a wishlist stops growing at its cap instead of filling the document', async () => {
    const { user, token } = await makeUser('wishseller');
    const listing = await makeListing(user._id);
    const buyer = await makeUser('wishbuyer');
    const filler = Array.from({ length: 500 }, () => ({ listing: new mongoose.Types.ObjectId() }));
    await Wishlist.create({ user: buyer.user._id, items: filler });

    const res = await request(app)
      .post('/api/wishlist')
      .set(auth(buyer.token))
      .send({ listingId: listing._id });
    expect(res.status).toBe(400);
    const stored = await Wishlist.findOne({ user: buyer.user._id });
    expect(stored.items.length).toBe(500);
  });

  test('a saved search refuses an absurdly long query instead of storing it', async () => {
    const { token } = await makeUser('searchsaver');
    const res = await request(app)
      .post('/api/search/save')
      .set(auth(token))
      .send({ query: 'x'.repeat(5000) });
    expect(res.status).toBe(400);
  });
});

describe('collections', () => {
  test('removing a listing the collection does not contain is a 404', async () => {
    const { user, token } = await makeUser('colmisseller');
    const listing = await makeListing(user._id);
    const created = await request(app)
      .post('/api/collections')
      .set(auth(token))
      .send({ name: `B5 missing ${RUN}` });
    const res = await request(app)
      .delete(`/api/collections/${created.body._id}/listings/${listing._id}`)
      .set(auth(token));
    expect(res.status).toBe(404);
  });
});
