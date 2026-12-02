/**
 * CV — domestic-only catalog visibility (Feature 2).
 *
 * When INTERNATIONAL_SHOPPING_ENABLED is false (the default), a market is
 * domestic-only. That has to be true of DISCOVERY, not just checkout: a US
 * visitor must see every listing that ships from the US and nothing that
 * ships from another country — on the catalog, search, facets, closets, the
 * following feed, saved searches and by direct listing link. Otherwise the
 * buyer can favourite and attempt to buy an item the payment gate refuses.
 *
 * The scope follows `resolveRequestCountry` (the same resolver the region gate
 * uses): IP/CDN evidence first, then the signed-in user's profile country,
 * then the X-Country-Code client hint. A client hint can never widen the
 * catalog when IP evidence exists. With no country evidence at all the
 * catalog fails open (documented region-gate policy), which is safe because
 * checkout still refuses cross-border purchases.
 *
 * These tests also pin the origin-country invariant: `shipsFrom` is the one
 * authority for "which market is this item in", used by visibility AND by the
 * checkout gate, so a listing that is visible is always purchasable.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const SavedSearch = require('../models/SavedSearch');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `cv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const mkEmail = (p) => `${p}_${RUN}@test.com`;
const BRAND_US = `CVUS-${RUN}`;
const BRAND_GB = `CVGB-${RUN}`;
const BRAND_DE = `CVDE-${RUN}`;

const US_ADDRESS = {
  fullName: 'CV Buyer', street1: '1 Main St', city: 'Austin', state: 'TX',
  postalCode: '78701', country: 'US', phone: '555-0101',
};

const saveFlag = process.env.INTERNATIONAL_SHOPPING_ENABLED;

let sellerUS;
let sellerGB;
let sellerDE;
let buyerUS;
let buyerGB;
let admin;
let sellerUSToken;
let sellerGBToken;
let buyerUSToken;
let buyerGBToken;
let adminToken;

const userIds = [];
const listingIds = [];

const mkUser = async (name, slot, country, role = 'user') => {
  const user = await User.create({
    name,
    email: mkEmail(slot),
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    role,
    country,
    currency: country === 'GB' ? 'GBP' : 'USD',
    shippingAddress: {
      fullName: name, street1: '1 St', city: 'C', state: 'S',
      postalCode: '00000', country,
    },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    stats: { totalSales: 5, totalPurchases: 0, strikes: 0 },
    createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
  });
  userIds.push(user._id);
  return user;
};

const mkListing = async (seller, shipsFrom, overrides = {}) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `CV ${shipsFrom} ${overrides.tag || ''} ${RUN} ${Math.random().toString(36).slice(2, 6)}`,
    description: 'Country visibility fixture',
    price: overrides.price || 50,
    originalPrice: overrides.price ? Math.round(overrides.price * 1.3) : 70,
    category: overrides.category || 'Men',
    condition: 'New with tags',
    size: 'M',
    brand: overrides.brand || `CV-${RUN}`,
    color: 'Black',
    quantity: overrides.quantity === undefined ? 5 : overrides.quantity,
    available: overrides.available !== undefined ? overrides.available : true,
    sold: overrides.sold === true,
    status: overrides.status || 'active',
    shipsFrom,
    currency: shipsFrom === 'GB' ? 'GBP' : 'USD',
    shipping: { domestic: true, international: false, freeShipping: false, shippingCost: 0 },
    weight: 0.5,
    weightUnit: 'kg',
  });
  listingIds.push(listing._id);
  return listing;
};

const token = (user) => jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' });

// `hint` reproduces what a native client sends; `ip` reproduces CDN/IP evidence
// (supertest connects over loopback, so the edge header is trusted exactly as
// it is behind the real edge).
const asCountry = (req, country) => req.set('X-Country-Code', country);
const asIp = (req, ipCountry) => req.set('CF-IPCountry', ipCountry);

const idsOf = (body) => (body.listings || []).map((l) => String(l._id)).sort();
const domesticTotal = (country) => Listing.countDocuments({
  shipsFrom: country, status: 'active', available: true, sold: false, quantity: { $gt: 0 },
});
const allActiveTotal = () => Listing.countDocuments({
  status: 'active', available: true, sold: false, quantity: { $gt: 0 },
});

let usListings;
let gbListings;
let gbListing;
let usListing;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  sellerUS = await mkUser('CV Seller US', 'seller_us', 'US');
  sellerGB = await mkUser('CV Seller GB', 'seller_gb', 'GB');
  sellerDE = await mkUser('CV Seller DE', 'seller_de', 'DE');
  buyerUS = await mkUser('CV Buyer US', 'buyer_us', 'US');
  buyerGB = await mkUser('CV Buyer GB', 'buyer_gb', 'GB');
  admin = await mkUser('CV Admin', 'admin', 'US', 'admin');

  sellerUSToken = token(sellerUS);
  sellerGBToken = token(sellerGB);
  buyerUSToken = token(buyerUS);
  buyerGBToken = token(buyerGB);
  adminToken = token(admin);

  await User.updateOne(
    { _id: buyerUS._id },
    { $set: { following: [sellerUS._id, sellerGB._id, sellerDE._id] } },
  );

  usListings = [
    await mkListing(sellerUS, 'US', { brand: BRAND_US, tag: 'us1' }),
    await mkListing(sellerUS, 'US', { brand: BRAND_US, tag: 'us2', price: 80 }),
    // Written lowercase on purpose: the schema normalises it, so a US seller
    // cannot vanish from the US market through a formatting difference.
    await mkListing(sellerUS, 'us', { brand: BRAND_US, tag: 'us-lower' }),
    await mkListing(sellerUS, 'US', { brand: BRAND_US, tag: 'us-cheap', price: 10 }),
  ];
  usListing = usListings[0];

  gbListings = [
    await mkListing(sellerGB, 'GB', { brand: BRAND_GB, tag: 'gb1' }),
    await mkListing(sellerGB, 'GB', { brand: BRAND_GB, tag: 'gb2' }),
  ];
  gbListing = gbListings[0];

  await mkListing(sellerDE, 'DE', { brand: BRAND_DE, tag: 'de1' });

  // Non-catalog rows that must stay hidden in every market.
  await mkListing(sellerUS, 'US', { tag: 'draft', status: 'draft', available: false });
  await mkListing(sellerUS, 'US', { tag: 'sold', sold: true, quantity: 0 });
  await mkListing(sellerUS, 'US', { tag: 'out-of-stock', quantity: 0 });
});

afterAll(async () => {
  if (saveFlag === undefined) delete process.env.INTERNATIONAL_SHOPPING_ENABLED;
  else process.env.INTERNATIONAL_SHOPPING_ENABLED = saveFlag;
  await Transaction.deleteMany({ $or: [{ seller: { $in: userIds } }, { buyer: { $in: userIds } }] });
  await Order.deleteMany({ buyer: { $in: userIds } });
  await SavedSearch.deleteMany({ user: { $in: userIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

beforeEach(() => {
  process.env.INTERNATIONAL_SHOPPING_ENABLED = '';
});

describe('CV · domestic-only catalog (flag off)', () => {
  test('CV.1 a US visitor sees every US listing and no foreign listing', async () => {
    const res = await asCountry(request(app).get('/api/listings?limit=50'), 'US');
    expect(res.status).toBe(200);

    const expectedTotal = await domesticTotal('US');
    expect(res.body.total).toBe(expectedTotal);
    expect(expectedTotal).toBe(usListings.length); // completeness of the fixture
    expect(new Set(idsOf(res.body))).toEqual(new Set(usListings.map((l) => String(l._id))));
    expect(res.body.listings.every((l) => l.shipsFrom === 'US')).toBe(true);
    const foreign = [...gbListings, ...(await Listing.find({ brand: BRAND_DE, status: 'active' }))]
      .map((l) => String(l._id));
    foreign.forEach((id) => expect(idsOf(res.body)).not.toContain(id));
    expect(res.body.marketScope).toEqual({ countryScoped: true, country: 'US' });
  });

  test('CV.2 pagination is complete and never leaks another market', async () => {
    const seen = [];
    let total = null;
    let page = 1;
    let hasNextPage = true;
    while (hasNextPage && page <= 10) {
      // eslint-disable-next-line no-await-in-loop
      const res = await asCountry(request(app).get(`/api/listings?limit=2&page=${page}`), 'US');
      expect(res.status).toBe(200);
      total = res.body.total;
      seen.push(...idsOf(res.body));
      expect(res.body.listings.every((l) => l.shipsFrom === 'US')).toBe(true);
      hasNextPage = res.body.hasNextPage === true;
      page += 1;
    }
    expect(total).toBe(usListings.length);
    expect(new Set(seen)).toEqual(new Set(usListings.map((l) => String(l._id))));
    expect(seen).toHaveLength(usListings.length);
  });

  test('CV.3 a GB visitor gets exactly the GB market', async () => {
    const res = await asCountry(request(app).get('/api/listings?limit=50'), 'GB');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(await domesticTotal('GB'));
    expect(new Set(idsOf(res.body))).toEqual(new Set(gbListings.map((l) => String(l._id))));
    expect(res.body.marketScope).toEqual({ countryScoped: true, country: 'GB' });
  });

  test('CV.4 a DE visitor gets exactly the DE market', async () => {
    const res = await asCountry(request(app).get('/api/listings?limit=50'), 'DE');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.listings[0].shipsFrom).toBe('DE');
    expect(res.body.listings[0].brand).toBe(BRAND_DE);
  });

  test('CV.5 drafts, sold and out-of-stock items never appear in their own market', async () => {
    const res = await asCountry(request(app).get('/api/listings?limit=50'), 'US');
    const titles = res.body.listings.map((l) => l.title);
    expect(titles.some((t) => t.includes('draft'))).toBe(false);
    expect(titles.some((t) => t.includes('sold'))).toBe(false);
    expect(titles.some((t) => t.includes('out-of-stock'))).toBe(false);
  });

  test('CV.6 catalog search is scoped to the viewer market', async () => {
    const us = await asCountry(request(app).get(`/api/listings/search?q=${RUN}&limit=50`), 'US');
    expect(us.status).toBe(200);
    expect(us.body.total).toBe(usListings.length);
    expect(us.body.listings.every((l) => l.shipsFrom === 'US')).toBe(true);

    const gb = await asCountry(request(app).get(`/api/listings/search?q=${RUN}&limit=50`), 'GB');
    expect(gb.body.total).toBe(gbListings.length);
    expect(new Set(idsOf(gb.body))).toEqual(new Set(gbListings.map((l) => String(l._id))));
  });

  test('CV.7 filter facets only count the visible market', async () => {
    const gb = await asCountry(request(app).get('/api/search/brands'), 'GB');
    expect(gb.status).toBe(200);
    const gbBrands = gb.body.map((b) => b.brand);
    expect(gbBrands).toContain(BRAND_GB);
    expect(gbBrands).not.toContain(BRAND_US);
    expect(gbBrands).not.toContain(BRAND_DE);

    const us = await asCountry(request(app).get('/api/search/brands'), 'US');
    const usBrands = us.body.map((b) => b.brand);
    expect(usBrands).toContain(BRAND_US);
    expect(usBrands).not.toContain(BRAND_GB);
  });

  test('CV.8 a foreign public closet is empty; the domestic closet is complete', async () => {
    const foreign = await asCountry(
      request(app).get(`/api/listings/user/${sellerGB._id}?limit=50`), 'US',
    );
    expect(foreign.status).toBe(200);
    expect(foreign.body.total).toBe(0);
    expect(foreign.body.listings).toEqual([]);

    const domestic = await asCountry(
      request(app).get(`/api/listings/user/${sellerUS._id}?limit=50`), 'US',
    );
    expect(domestic.body.total).toBe(usListings.length);

    // The profile-page closet endpoint is the same market.
    const closet = await asCountry(
      request(app).get(`/api/users/${sellerGB._id}/closet?limit=50`), 'US',
    );
    expect(closet.status).toBe(200);
    expect(closet.body.total).toBe(0);

    // The profile header count must answer for the same market: a seller whose
    // closet is empty for this shopper cannot advertise "12 items" above it.
    const foreignProfile = await asCountry(request(app).get(`/api/users/${sellerGB._id}`), 'US');
    expect(foreignProfile.status).toBe(200);
    expect(foreignProfile.body.listingsCount).toBe(0);

    const domesticProfile = await asCountry(request(app).get(`/api/users/${sellerUS._id}`), 'US');
    expect(domesticProfile.body.listingsCount).toBe(usListings.length);
  });

  test('CV.9 the following feed is scoped to the viewer market', async () => {
    const res = await asCountry(
      request(app).get('/api/users/feed?limit=50').set('Authorization', `Bearer ${buyerUSToken}`),
      'US',
    );
    expect(res.status).toBe(200);
    expect(res.body.listings.every((l) => l.shipsFrom === 'US')).toBe(true);
    expect(res.body.total).toBe(usListings.length);
  });

  test('CV.10 a foreign listing is not viewable by direct link', async () => {
    const foreign = await asCountry(request(app).get(`/api/listings/${gbListing._id}`), 'US');
    expect(foreign.status).toBe(404);
    expect(foreign.body.message).toBe('Listing not found');

    const domestic = await asCountry(request(app).get(`/api/listings/${usListing._id}`), 'US');
    expect(domestic.status).toBe(200);
    expect(domestic.body.listing.shipsFrom).toBe('US');
    expect(domestic.body.similar.every((l) => l.shipsFrom === 'US')).toBe(true);
    expect(domestic.body.marketScope).toEqual({ countryScoped: true, country: 'US' });
  });

  test('CV.11 the owner and an admin still reach a foreign-origin listing', async () => {
    const owner = await asCountry(
      request(app).get(`/api/listings/${gbListing._id}`).set('Authorization', `Bearer ${sellerGBToken}`),
      'US',
    );
    expect(owner.status).toBe(200);

    const staff = await asCountry(
      request(app).get(`/api/listings/${gbListing._id}`).set('Authorization', `Bearer ${adminToken}`),
      'US',
    );
    expect(staff.status).toBe(200);
  });

  test('CV.12 saved-search results obey the same market', async () => {
    const created = await request(app)
      .post('/api/saved-searches')
      .set('Authorization', `Bearer ${buyerGBToken}`)
      .send({ query: RUN, filters: {}, name: `CV ${RUN}` });
    expect(created.status).toBe(201);

    const res = await asCountry(
      request(app)
        .get(`/api/saved-searches/${created.body._id}/results`)
        .set('Authorization', `Bearer ${buyerGBToken}`),
      'GB',
    );
    expect(res.status).toBe(200);
    expect(res.body.listings.every((l) => l.shipsFrom === 'GB')).toBe(true);
    expect(res.body.total).toBe(gbListings.length);
  });

  test('CV.13 the signed-in profile country scopes the catalog without a hint', async () => {
    const res = await request(app)
      .get('/api/listings?limit=50')
      .set('Authorization', `Bearer ${buyerGBToken}`);
    expect(res.status).toBe(200);
    expect(res.body.marketScope).toEqual({ countryScoped: true, country: 'GB' });
    expect(res.body.listings.every((l) => l.shipsFrom === 'GB')).toBe(true);
  });

  test('CV.14 IP evidence outranks a client country hint (no widening)', async () => {
    const res = await asIp(
      asCountry(request(app).get('/api/listings?limit=50'), 'GB'),
      'US',
    );
    expect(res.status).toBe(200);
    expect(res.body.marketScope).toEqual({ countryScoped: true, country: 'US' });
    expect(res.body.listings.every((l) => l.shipsFrom === 'US')).toBe(true);
  });

  test('CV.15 with no country evidence the catalog fails open and says so', async () => {
    const res = await request(app).get('/api/listings?limit=50');
    expect(res.status).toBe(200);
    expect(res.body.marketScope).toEqual({ countryScoped: false, country: null });
    expect(res.body.total).toBe(await allActiveTotal());
  });

  test('CV.16 a visible listing is purchasable and a foreign one is not', async () => {
    // Origin country (shipsFrom) is authoritative for BOTH visibility and the
    // checkout gate: the seller profile below says GB while the item ships
    // from the US, exactly the mismatch that used to make a visible item
    // unbuyable (and a hidden one buyable).
    const mismatched = await mkListing(sellerGB, 'US', { brand: `CVMIX-${RUN}`, tag: 'mixed' });
    const domestic = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyerUSToken}`)
      .send({ items: [{ listingId: mismatched._id }], shippingAddress: US_ADDRESS });
    expect(domestic.status).toBe(200);
    expect(domestic.body.paymentIntentId).toBeTruthy();

    // ...and the US seller offering a GB-origin item is refused for a US buyer.
    const gbOrigin = await mkListing(sellerUS, 'GB', { brand: `CVMIX-${RUN}`, tag: 'gb-origin' });
    const cross = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyerUSToken}`)
      .send({ items: [{ listingId: gbOrigin._id }], shippingAddress: US_ADDRESS });
    expect(cross.status).toBe(400);
    expect(String(cross.body.message).toLowerCase()).toContain('international');
  });
});

describe('CV · international shopping enabled', () => {
  beforeEach(() => {
    process.env.INTERNATIONAL_SHOPPING_ENABLED = 'true';
  });

  test('CV.17 the global catalog reopens, including foreign listings', async () => {
    const res = await asCountry(request(app).get('/api/listings?limit=50'), 'US');
    expect(res.status).toBe(200);
    expect(res.body.marketScope).toEqual({ countryScoped: false, country: null });
    expect(res.body.total).toBe(await allActiveTotal());
    expect(idsOf(res.body)).toContain(String(gbListing._id));
  });

  test('CV.18 a foreign listing is viewable by direct link again', async () => {
    const res = await asCountry(request(app).get(`/api/listings/${gbListing._id}`), 'US');
    expect(res.status).toBe(200);
    expect(res.body.marketScope).toEqual({ countryScoped: false, country: null });
  });
});
