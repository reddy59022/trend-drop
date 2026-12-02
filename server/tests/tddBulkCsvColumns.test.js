/**
 * TDD — the bulk CSV must carry every field a listing needs, in every market.
 *
 * The file only ever described title/description/price/currency/category/
 * condition/size/weight/images. Quantity, origin country and status were
 * dropped on export and forced to 1 / US / active on import, so a seller
 * exporting and re-importing their catalogue silently lost stock counts,
 * re-shipped every item from the US regardless of their country, and
 * published drafts they had deliberately kept hidden.
 *
 * RED before the fix: the export header has no quantity/shipsFrom/status
 * columns, and a row naming them is imported as qty 1, shipsFrom US,
 * status active (or rejected only because the columns are unknown).
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `bulkcols_${Date.now()}`;
const ids = { users: [], listings: [] };

let seller;
let token;

const makeUser = async (label, country, currency) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name: `Bulk cols ${label}`,
    email: `bulk_cols_${label}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country,
    currency,
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  ids.users.push(user._id);
  return user;
};

const makeListing = async (fields = {}) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `Columns ${Math.random().toString(36).slice(2, 8)} ${RUN}`,
    description: 'bulk column fixture',
    price: 900,
    currency: 'JPY',
    category: 'Women',
    condition: 'Good',
    images: ['https://example.com/a.jpg'],
    status: 'active',
    available: true,
    sold: false,
    quantity: 1,
    shipsFrom: 'JP',
    ...fields,
  });
  ids.listings.push(listing._id);
  return listing;
};

const exportCsv = () => request(app)
  .get('/api/listings/bulk-export')
  .set('Authorization', `Bearer ${token}`);

const importCsv = (csv) => request(app)
  .post('/api/listings/bulk-import')
  .set('Authorization', `Bearer ${token}`)
  .attach('csv', Buffer.from(csv), 'listings.csv');

const bodyText = (res) => (Buffer.isBuffer(res.text) ? res.text.toString('utf8') : String(res.text));

const rowsByTitle = (csv) => {
  const lines = csv.trim().split('\n');
  const header = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    return Object.fromEntries(header.map((key, i) => [key, cells[i]]));
  });
};

const LEGACY_HEADER = 'title,description,price,currency,category,condition,size,weight,images';
const legacyCsv = (title, price = 900, currency = 'JPY') =>
  `${LEGACY_HEADER}\n"${title}","legacy row",${price},${currency},"Women","Good","M","1.2","https://example.com/a.jpg"\n`;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  await Listing.deleteMany({ seller: { $in: ids.users } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('bulk CSV columns', () => {
  beforeEach(async () => {
    seller = await makeUser(`jp_${Math.random().toString(36).slice(2, 7)}`, 'JP', 'JPY');
    token = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '1d' });
  });

  test('export carries quantity, shipsFrom and status for every row', async () => {
    const draft = await makeListing({ quantity: 4, shipsFrom: 'JP', status: 'draft', available: false });
    const sold = await makeListing({ quantity: 0, shipsFrom: 'JP', status: 'sold', available: false, sold: true });

    const res = await exportCsv();
    expect(res.status).toBe(200);
    const header = bodyText(res).trim().split('\n')[0].split(',');
    expect(header).toEqual(expect.arrayContaining(['quantity', 'shipsFrom', 'status']));

    const rows = rowsByTitle(bodyText(res));
    const draftRow = rows.find((r) => r.title === draft.title);
    expect(draftRow.quantity).toBe('4');
    expect(draftRow.shipsFrom).toBe('JP');
    expect(draftRow.status).toBe('draft');
    expect(draftRow.currency).toBe('JPY');

    const soldRow = rows.find((r) => r.title === sold.title);
    expect(soldRow.quantity).toBe('0');
    expect(soldRow.status).toBe('sold');
  });

  test('an exported file re-imports with quantity, origin country, status and currency intact', async () => {
    const draft = await makeListing({ quantity: 7, shipsFrom: 'JP', status: 'draft', available: false, currency: 'JPY' });
    const active = await makeListing({ quantity: 2, shipsFrom: 'JP', status: 'active', currency: 'EUR', price: 12 });

    const exported = bodyText(await exportCsv());
    const res = await importCsv(exported);
    expect(res.status).toBe(200);
    expect(res.body.errors).toBe(0);

    const importedDraft = await Listing.findOne({ seller: seller._id, title: draft.title, _id: { $ne: draft._id } });
    expect(importedDraft.quantity).toBe(7);
    expect(importedDraft.shipsFrom).toBe('JP');
    expect(importedDraft.status).toBe('draft');
    expect(importedDraft.available).toBe(false);
    expect(importedDraft.sold).toBe(false);
    expect(importedDraft.currency).toBe('JPY');

    const importedActive = await Listing.findOne({ seller: seller._id, title: active.title, _id: { $ne: active._id } });
    expect(importedActive.quantity).toBe(2);
    expect(importedActive.status).toBe('active');
    expect(importedActive.available).toBe(true);
    expect(importedActive.currency).toBe('EUR');
    expect(importedActive.price).toBe(12);
  });

  test('a legacy file without the new columns defaults to one unit, active, from the seller country', async () => {
    const title = `Legacy ${RUN}`;
    const res = await importCsv(legacyCsv(title));
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(1);

    const created = await Listing.findOne({ seller: seller._id, title });
    expect(created.quantity).toBe(1);
    expect(created.status).toBe('active');
    expect(created.available).toBe(true);
    // The seller is in Japan: a file that cannot name an origin must not make
    // the item ship from the US.
    expect(created.shipsFrom).toBe('JP');
    expect(created.currency).toBe('JPY');
  });

  test('invalid quantities are rejected instead of being coerced to one unit', async () => {
    const base = (qty) => `title,description,price,currency,quantity,shipsFrom,status,category,condition,size,weight,images
"Qty ${qty} ${RUN}","row",900,JPY,${qty},JP,active,"Women","Good","M","1.2","https://example.com/a.jpg"
`;
    for (const qty of ['0', '-2', '1.5', 'many']) {
      const res = await importCsv(base(qty));
      expect(res.status).toBe(200);
      expect(res.body.imported).toBe(0);
      expect(res.body.errors).toBe(1);
    }
    expect(await Listing.countDocuments({ seller: seller._id })).toBe(0);
  });

  test('an unknown status or origin country is rejected', async () => {
    const row = (status, shipsFrom) => `title,description,price,currency,quantity,shipsFrom,status,category,condition,size,weight,images
"Bad ${status}${shipsFrom} ${RUN}","row",900,JPY,1,${shipsFrom},${status},"Women","Good","M","1.2","https://example.com/a.jpg"
`;
    const badStatus = await importCsv(row('archived', 'JP'));
    expect(badStatus.body.imported).toBe(0);
    expect(badStatus.body.errors).toBe(1);

    const badCountry = await importCsv(row('active', 'ZZ'));
    expect(badCountry.body.imported).toBe(0);
    expect(badCountry.body.errors).toBe(1);

    // A lowercase origin is the same market, not an error.
    const lower = await importCsv(row('active', 'jp'));
    expect(lower.body.imported).toBe(1);
    expect((await Listing.findOne({ seller: seller._id })).shipsFrom).toBe('JP');
  });

  test('a sold row imports as sold and never as purchasable stock', async () => {
    const title = `Sold row ${RUN}`;
    const csv = `title,description,price,currency,quantity,shipsFrom,status,category,condition,size,weight,images
"${title}","row",900,JPY,0,JP,sold,"Women","Good","M","1.2","https://example.com/a.jpg"
`;
    const res = await importCsv(csv);
    expect(res.body.imported).toBe(1);

    const created = await Listing.findOne({ seller: seller._id, title });
    expect(created.status).toBe('sold');
    expect(created.sold).toBe(true);
    expect(created.available).toBe(false);
    expect(created.quantity).toBe(0);
  });
});
