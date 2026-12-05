/**
 * Defect batch 3 — CATALOG / SEARCH / CART area.
 *
 * Every test below fails on the pre-fix code for the reason named in its
 * comment and passes once the defect is fixed. Nothing here weakens an
 * existing test; this file only adds coverage for behaviour the API already
 * advertises elsewhere (catalog visibility, USD price filtering, pagination,
 * ownership, ObjectId validation).
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const api = request(app);
const User = require('../models/User');
const Listing = require('../models/Listing');
const SavedSearch = require('../models/SavedSearch');
const AdvancedSearch = require('../models/AdvancedSearch');
const PriceHistory = require('../models/PriceHistory');
const Collection = require('../models/Collection');
const Inventory = require('../models/Inventory');

const secret = process.env.JWT_SECRET || 'fallback_secret_change_me';
const seed = `db3_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

let seller, sellerToken;
let buyer, buyerToken;

const makeListing = (overrides = {}) => Listing.create({
  seller: seller._id,
  title: `${seed} listing`,
  description: 'defect batch fixture',
  price: 20,
  currency: 'USD',
  category: 'Women',
  condition: 'Good',
  images: ['https://example.test/a.jpg'],
  shipsFrom: 'US',
  status: 'active',
  available: true,
  sold: false,
  quantity: 3,
  ...overrides,
});

beforeAll(async () => {
  seller = await User.create({
    _id: new mongoose.Types.ObjectId(),
    name: 'DB3 Seller',
    email: `${seed}s@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  sellerToken = jwt.sign({ id: seller._id }, secret, { expiresIn: '1h' });

  buyer = await User.create({
    _id: new mongoose.Types.ObjectId(),
    name: 'DB3 Buyer',
    email: `${seed}b@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  buyerToken = jwt.sign({ id: buyer._id }, secret, { expiresIn: '1h' });
});

afterAll(async () => {
  await Promise.all([
    Listing.deleteMany({ seller: seller._id }),
    SavedSearch.deleteMany({ user: { $in: [seller._id, buyer._id] } }),
    AdvancedSearch.deleteMany({ userId: { $in: [seller._id, buyer._id] } }),
    Collection.deleteMany({ seller: seller._id }),
    Inventory.deleteMany({ seller: seller._id }),
  ]);
  await PriceHistory.deleteMany({ listing: { $in: await Listing.find({ seller: seller._id }).distinct('_id') } });
});

// ---------------------------------------------------------------------------
// D1 — Filter facets advertise stock the catalog hides.
// /api/search/brands|colors|sizes match on available/sold/status but NOT
// quantity, while GET /api/listings requires quantity > 0. An out-of-stock
// item therefore inflates a brand/colour/size count and clicking the facet
// returns an empty list.
// ---------------------------------------------------------------------------
test('D1 facets ignore out-of-stock listings, exactly like the catalog', async () => {
  const brand = `${seed}-GhostBrand`;
  const color = `${seed}-GhostColor`;
  const size = `${seed}-GhostSize`;
  await makeListing({ quantity: 0, brand, color, size });

  const inStock = await makeListing({ quantity: 2, brand, color, size });

  const [brands, colors, sizes] = await Promise.all([
    api.get('/api/search/brands'),
    api.get('/api/search/colors'),
    api.get('/api/search/sizes'),
  ]);
  expect([brands.status, colors.status, sizes.status]).toEqual([200, 200, 200]);

  const brandRow = brands.body.find((b) => b.brand === brand);
  const colorRow = colors.body.find((c) => c.color === color);
  const sizeRow = sizes.body.find((s) => s.size === size);

  // Only the in-stock listing may be counted.
  expect(brandRow && brandRow.count).toBe(1);
  expect(colorRow && colorRow.count).toBe(1);
  expect(sizeRow && sizeRow.count).toBe(1);

  // And the count must agree with what the catalog actually returns.
  const catalog = await api.get(`/api/listings?brand=${encodeURIComponent(brand)}`);
  expect(catalog.body.listings.map((l) => String(l._id))).toEqual([String(inStock._id)]);
});

// ---------------------------------------------------------------------------
// D2 — Saved-search price filters compare raw numbers across currencies.
// GET /api/listings converts the shopper's budget to USD per currency; the
// saved-search results route still does `price >= min` / `price <= max`, so a
// 10,000 JPY item (≈ USD 67) is dropped by a USD 100 cap.
// ---------------------------------------------------------------------------
test('D2 saved-search results filter prices in USD, not raw currency units', async () => {
  const brand = `${seed}-YenBrand`;
  const yenListing = await makeListing({ brand, price: 10000, currency: 'JPY' });

  const saved = await SavedSearch.create({
    user: buyer._id,
    name: 'under 100',
    query: '',
    filters: { brand, maxPrice: 100 },
  });

  const res = await api
    .get(`/api/saved-searches/${saved._id}/results`)
    .set('Authorization', `Bearer ${buyerToken}`);

  expect(res.status).toBe(200);
  expect(res.body.listings.map((l) => String(l._id))).toContain(String(yenListing._id));
});

// ---------------------------------------------------------------------------
// D3 — Saved-search results lie about the total and cannot be paged.
// The route hard-limits to 50 rows and returns `total: listings.length`, so a
// search with 55 matches reports 50 and there is no way to reach the rest.
// ---------------------------------------------------------------------------
test('D3 saved-search results report the real total and paginate', async () => {
  const brand = `${seed}-VolumeBrand`;
  const rows = Array.from({ length: 55 }, (_, i) => ({
    seller: seller._id,
    title: `${seed} volume ${i}`,
    description: 'volume fixture',
    price: 10 + i,
    currency: 'USD',
    category: 'Women',
    condition: 'Good',
    images: [],
    shipsFrom: 'US',
    status: 'active',
    available: true,
    sold: false,
    quantity: 1,
    brand,
  }));
  await Listing.insertMany(rows);

  const saved = await SavedSearch.create({
    user: buyer._id,
    name: 'volume',
    query: '',
    filters: { brand },
  });

  const first = await api
    .get(`/api/saved-searches/${saved._id}/results?limit=20`)
    .set('Authorization', `Bearer ${buyerToken}`);

  expect(first.status).toBe(200);
  expect(first.body.total).toBe(55);
  expect(first.body.listings).toHaveLength(20);
  expect(first.body).toMatchObject({ total: 55, limit: 20, currentPage: 1, totalPages: 3 });

  const last = await api
    .get(`/api/saved-searches/${saved._id}/results?limit=20&page=3`)
    .set('Authorization', `Bearer ${buyerToken}`);
  expect(last.body.listings).toHaveLength(15);
  expect(last.body.currentPage).toBe(3);
});

// ---------------------------------------------------------------------------
// D4 — Price history of a hidden listing is public.
// GET /api/pricehistory/:listingId serves rows for drafts and soft-deleted
// listings, which the catalog and the listing endpoint both refuse to expose.
// ---------------------------------------------------------------------------
test('D4 price history is not readable for a draft listing', async () => {
  const draft = await makeListing({ status: 'draft', available: false, title: `${seed} secret draft` });
  await PriceHistory.create({ listing: draft._id, price: 42 });

  const res = await api.get(`/api/pricehistory/${draft._id}`);
  expect(res.status).toBe(404);
});

// ---------------------------------------------------------------------------
// D5 — Malformed listingId in a price-history body 500s.
// `Listing.findById('not-an-id')` throws a CastError that the route turns into
// a 500; it is a client error and the global ObjectId rule only covers params.
// ---------------------------------------------------------------------------
test('D5 recording price history with a malformed listingId is a 400', async () => {
  const res = await api
    .post('/api/pricehistory')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ listingId: 'not-an-object-id', price: 12 });

  expect(res.status).toBe(400);
});

// ---------------------------------------------------------------------------
// D6 — Inventory sync accepts a numeric listing id and 500s.
// mongoose.Types.ObjectId.isValid(123456789012) is true, but Mongoose cannot
// cast a number, so Listing.find({_id: {$in: [123456789012]}}) throws.
// ---------------------------------------------------------------------------
test('D6 inventory sync rejects a numeric listingId with a 400', async () => {
  const res = await api
    .post('/api/inventory/sync')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ warehouse: 'WH-1', items: [{ listingId: 123456789012, quantity: 4 }] });

  expect(res.status).toBe(400);
});

// ---------------------------------------------------------------------------
// D7 — The closet's price sort compares raw numbers across currencies.
// GET /api/listings (the catalog) converts to USD before ordering, but
// /api/listings/user/:userId sorted on `price`, so a ¥100 item (≈ $0.67)
// sorted below a $1 item.
// ---------------------------------------------------------------------------
test('D7 closet price sort honours currency, not raw numbers', async () => {
  const usd = await makeListing({ price: 1, currency: 'USD', title: `${seed} dollar` });
  const yen = await makeListing({ price: 100, currency: 'JPY', title: `${seed} yen` });

  const res = await api
    .get(`/api/listings/user/${seller._id}`)
    .query({ sort: 'price_low' })
    .set('Authorization', `Bearer ${sellerToken}`);

  expect(res.status).toBe(200);
  const ids = res.body.listings.map((l) => String(l._id));
  expect(ids).toContain(String(yen._id));
  expect(ids).toContain(String(usd._id));
  expect(ids.indexOf(String(yen._id))).toBeLessThan(ids.indexOf(String(usd._id)));
});

// ---------------------------------------------------------------------------
// D8 — Collection update accepts a numeric listing id and 500s.
// Same `mongoose.Types.ObjectId.isValid` trap as D6, in the `listings` array.
// ---------------------------------------------------------------------------
test('D8 collection update rejects a numeric listing id with a 400', async () => {
  const collection = await Collection.create({ seller: seller._id, name: `${seed} coll2`, listings: [] });

  const res = await api
    .put(`/api/collections/${collection._id}`)
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ listings: [123456789012] });

  expect(res.status).toBe(400);
});

// ---------------------------------------------------------------------------
// D9 — Listing update bypasses schema validation.
// findByIdAndUpdate without runValidators stores an out-of-enum category (the
// item then disappears from every category page) and a description beyond the
// schema's 2000-char maximum.
// ---------------------------------------------------------------------------
test('D9 listing update rejects an unknown category and an over-long description', async () => {
  const listing = await makeListing({ title: `${seed} editable` });

  const badCategory = await api
    .put(`/api/listings/${listing._id}`)
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ category: 'Bogus Category' });
  expect(badCategory.status).toBe(400);

  const badDescription = await api
    .put(`/api/listings/${listing._id}`)
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ description: 'x'.repeat(2500) });
  expect(badDescription.status).toBe(400);

  const stored = await Listing.findById(listing._id);
  expect(stored.category).toBe('Women');
  expect(stored.description.length).toBeLessThanOrEqual(2000);
});

// ---------------------------------------------------------------------------
// D10 — Recently-viewed stored ids that are not retrievable listings.
// The route wrote the row without checking the listing at all, so a missing,
// draft or deleted id became a dangling entry the list endpoint had to filter
// out. (A sold listing is still a legitimate view: a shopper opens the item
// they just bought, and the card renders with its sold badge.)
// ---------------------------------------------------------------------------
test('D10 recently-viewed refuses a listing that is not retrievable', async () => {
  const draft = await makeListing({ status: 'draft', title: `${seed} draft view` });
  const draftRes = await api
    .post(`/api/recently-viewed/${draft._id}`)
    .set('Authorization', `Bearer ${buyerToken}`);
  expect(draftRes.status).toBe(404);

  const missing = new mongoose.Types.ObjectId();
  const missingRes = await api
    .post(`/api/recently-viewed/${missing}`)
    .set('Authorization', `Bearer ${buyerToken}`);
  expect(missingRes.status).toBe(404);

  const sold = await makeListing({ sold: true, available: false, quantity: 0, title: `${seed} sold` });
  const soldRes = await api
    .post(`/api/recently-viewed/${sold._id}`)
    .set('Authorization', `Bearer ${buyerToken}`);
  expect([200, 201]).toContain(soldRes.status);
});

// ---------------------------------------------------------------------------
// D11 — Auto-reorder accepts an impossible quantity.
// isValidAutoReorderPatch only checks that the number is finite, so a negative
// or fractional reorder quantity is persisted and would order nonsense.
// ---------------------------------------------------------------------------
test('D11 auto-reorder rejects a negative or fractional quantity', async () => {
  const listing = await makeListing({ title: `${seed} restock` });
  const item = await Inventory.create({ seller: seller._id, listing: listing._id, quantity: 1 });

  const negative = await api
    .put(`/api/inventory/${item._id}/auto-reorder`)
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ enabled: true, quantity: -5 });
  expect(negative.status).toBe(400);

  const fractional = await api
    .put(`/api/inventory/${item._id}/auto-reorder`)
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ quantity: 1.5 });
  expect(fractional.status).toBe(400);

  const stored = await Inventory.findById(item._id);
  expect(stored.autoReorder.quantity).toBe(0);
});

// ---------------------------------------------------------------------------
// D12 — Inventory listing ignores limit and returns the whole table.
// A seller with thousands of SKUs downloads every row on every page view.
// ---------------------------------------------------------------------------
test('D12 inventory listing honours limit and pagination', async () => {
  await Inventory.deleteMany({ seller: seller._id });
  const rows = [];
  for (let i = 0; i < 6; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const l = await makeListing({ title: `${seed} inv ${i}` });
    rows.push({ seller: seller._id, listing: l._id, quantity: i });
  }
  await Inventory.insertMany(rows);

  const res = await api
    .get('/api/inventory?limit=2')
    .set('Authorization', `Bearer ${sellerToken}`);

  expect(res.status).toBe(200);
  const body = Array.isArray(res.body) ? res.body : res.body.items;
  expect(body).toHaveLength(2);

  // A nonsense page/limit must fall back to the defaults instead of producing
  // a NaN skip (which Mongoose rejects as a 500).
  const garbage = await api
    .get('/api/inventory?page=abc&limit=abc')
    .set('Authorization', `Bearer ${sellerToken}`);
  expect(garbage.status).toBe(200);
  const garbageBody = Array.isArray(garbage.body) ? garbage.body : garbage.body.items;
  expect(garbageBody).toHaveLength(6);
});

// ---------------------------------------------------------------------------
// D13 — Saved searches created through /api/search/save are unbounded.
// The dedicated saved-search endpoint caps a user at 50; this older alias has
// no cap at all, so one client can grow the table without limit.
// ---------------------------------------------------------------------------
test('D13 /api/search/save enforces the same 50-search cap', async () => {
  await AdvancedSearch.deleteMany({ userId: seller._id });
  const rows = Array.from({ length: 50 }, (_, i) => ({
    userId: seller._id,
    query: `${seed} q${i}`,
    filters: {},
    saved: true,
    name: `saved ${i}`,
  }));
  await AdvancedSearch.insertMany(rows);

  const res = await api
    .post('/api/search/save')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ query: `${seed} overflow` });

  expect(res.status).toBe(400);
});
