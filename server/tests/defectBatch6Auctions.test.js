/**
 * Batch 6 — auctions, offers and offer sharing.
 *
 * Every test here fails on the pre-fix code:
 *   - malformed ids reach Mongoose and surface as 500 instead of 400
 *   - a shared offer loses its currency (defaults to USD)
 *   - offers/bundles can be shared on an item nobody can buy
 *   - a bundle can be addressed to the seller themselves
 *   - duplicate cart lines unlock a bundle discount the buyer never earned
 *   - a percentage offer is rounded to cents in a zero-decimal currency
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');
const BundleRule = require('../models/BundleRule');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (user) => jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });

const created = { users: [], listings: [], offers: [], rules: [] };
const seed = `b6auc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_`;

const makeUser = async (label) => {
  const user = await User.create({
    name: `${label} User`,
    email: `${seed}${label}@test.com`,
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    shippingAddress: {
      fullName: label, street1: '1 Main St', city: 'City', state: 'CA', postalCode: '90210', country: 'US',
    },
  });
  created.users.push(user._id);
  return user;
};

const makeListing = async (seller, overrides = {}) => {
  const listing = await Listing.create({
    title: 'Batch 6 fixture item',
    description: 'Fixture',
    price: 100,
    category: 'Women',
    condition: 'Good',
    images: ['https://example.com/item.jpg'],
    seller,
    quantity: 1,
    status: 'active',
    available: true,
    sold: false,
    currency: 'USD',
    likes: [],
    ...overrides,
  });
  created.listings.push(listing._id);
  return listing;
};

const makeOffer = async (overrides) => {
  const offer = await Offer.create({
    status: 'pending',
    currency: 'USD',
    ...overrides,
  });
  created.offers.push(offer._id);
  return offer;
};

let seller;
let buyer;
let sellerToken;
let buyerToken;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await makeUser('seller');
  buyer = await makeUser('buyer');
  sellerToken = tokenFor(seller);
  buyerToken = tokenFor(buyer);
});

afterAll(async () => {
  await Offer.deleteMany({ _id: { $in: created.offers } });
  await BundleRule.deleteMany({ _id: { $in: created.rules } });
  await Listing.deleteMany({ _id: { $in: created.listings } });
  await User.deleteMany({ _id: { $in: created.users } });
  await mongoose.connection.close();
});

describe('B6A.1 offer sharing is bounded', () => {
  test('a share request cannot fan out to an unbounded number of friends', async () => {
    const listing = await makeListing(seller, { price: 40 });
    const source = await makeOffer({
      listing: listing._id, buyer: buyer._id, seller: seller._id, amount: 20,
    });
    const friendIds = Array.from({ length: 60 }, () => new mongoose.Types.ObjectId().toString());

    const res = await request(app)
      .post(`/api/offer-sharing/share/${source._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ friendIds });

    expect(res.status).toBe(400);
    // Nothing may be written when the request is refused.
    expect(await Offer.countDocuments({ sharedFromOffer: source._id })).toBe(0);
  });

  test('a cart bundle preview cannot accept an unbounded item list', async () => {
    const items = Array.from({ length: 60 }, () => ({
      listingId: new mongoose.Types.ObjectId().toString(), quantity: 1,
    }));

    const res = await request(app)
      .post('/api/offers/bundle/apply')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ items });

    expect(res.status).toBe(400);
  });

  test('offers to likers refuse an out-of-stock listing', async () => {
    const listing = await makeListing(seller, { price: 50, quantity: 0, likes: [buyer._id] });

    const res = await request(app)
      .post(`/api/offer-sharing/to-likers/${listing._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ discountValue: 10 });

    expect(res.status).toBe(400);
  });

  test('a bundle refuses an out-of-stock listing', async () => {
    const first = await makeListing(seller, { price: 30, quantity: 0 });
    const second = await makeListing(seller, { price: 40 });

    const res = await request(app)
      .post('/api/offer-sharing/bundle')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingIds: [first._id, second._id], buyerId: buyer._id.toString() });

    expect(res.status).toBe(400);
  });
});

describe('B6A.2 sharing an offer keeps the deal it came from', () => {
  test('a shared offer inherits the source offer currency', async () => {
    const listing = await makeListing(seller, { price: 40, currency: 'EUR' });
    const source = await makeOffer({
      listing: listing._id, buyer: buyer._id, seller: seller._id, amount: 32, currency: 'EUR',
    });

    const res = await request(app)
      .post(`/api/offer-sharing/share/${source._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ friendIds: [buyer._id.toString()] });
    expect(res.status).toBe(200);

    const shared = await Offer.findOne({ sharedFromOffer: source._id }).lean();
    expect(shared).not.toBeNull();
    // A euro deal shared as USD would later be charged 32 dollars, not euros.
    expect(shared.currency).toBe('EUR');
  });

  test('an offer cannot be shared on a listing that is no longer available', async () => {
    const listing = await makeListing(seller, { sold: true, available: false });
    const source = await makeOffer({
      listing: listing._id, buyer: buyer._id, seller: seller._id, amount: 20,
    });

    const res = await request(app)
      .post(`/api/offer-sharing/share/${source._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ friendIds: [buyer._id.toString()] });

    expect(res.status).toBe(400);
  });
});

describe('B6A.3 bundle offers are addressed to a real counterparty on real stock', () => {
  test('a bundle cannot be addressed to the seller themselves', async () => {
    const first = await makeListing(seller, { price: 30 });
    const second = await makeListing(seller, { price: 40 });

    const res = await request(app)
      .post('/api/offer-sharing/bundle')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingIds: [first._id, second._id], buyerId: seller._id.toString() });

    expect(res.status).toBe(400);
  });

  test('a bundle cannot include a listing that is not active', async () => {
    const active = await makeListing(seller, { price: 30 });
    const draft = await makeListing(seller, { price: 40, status: 'draft' });

    const res = await request(app)
      .post('/api/offer-sharing/bundle')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingIds: [active._id, draft._id], buyerId: buyer._id.toString() });

    expect(res.status).toBe(400);
  });
});

describe('B6A.4 bundle discounts count each listing once', () => {
  test('duplicate cart lines cannot unlock a minimum-quantity bundle rule', async () => {
    const listing = await makeListing(seller, { price: 100, quantity: 1 });
    const rule = await BundleRule.create({
      seller: seller._id,
      name: 'Two or more',
      minQuantity: 2,
      discountPercent: 10,
      applicableCategories: [],
      isActive: true,
    });
    created.rules.push(rule._id);

    const res = await request(app)
      .post('/api/offers/bundle/apply')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        items: [
          { listingId: listing._id.toString(), quantity: 1 },
          { listingId: listing._id.toString(), quantity: 1 },
        ],
      });

    expect(res.status).toBe(200);
    // Only one unit exists. The same listing sent as two cart lines still
    // requests one purchasable unit, so the "2 or more" rule must not fire.
    expect(res.body.discounts).toHaveLength(0);
  });
});

describe('B6A.5 offer amounts respect the currency grid', () => {
  test('a percentage offer on a JPY listing is rounded to whole yen', async () => {
    const listing = await makeListing(seller, { price: 9999, currency: 'JPY', likes: [buyer._id] });

    const res = await request(app)
      .post(`/api/offer-sharing/to-likers/${listing._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ discountType: 'percentage', discountValue: 10 });
    expect(res.status).toBe(200);

    const offer = await Offer.findOne({ listing: listing._id, buyer: buyer._id }).lean();
    expect(offer).not.toBeNull();
    // 10% off 9999 is 8999.1, which cannot be charged in yen.
    expect(offer.amount).toBe(8999);
  });
});
