/**
 * TDD — the bulk CSV carries each listing's currency, in both directions.
 *
 * The export header was `title,description,price,category,...`: the price went
 * out with no unit at all, and the import forced every row into the seller's
 * account currency. A seller listing in EUR and JPY lost that information on
 * export, and re-importing their own file silently re-priced every item as
 * their account currency — the exact "one currency assumed for everyone"
 * failure this app is not allowed to have.
 *
 * RED before the fix: the export has no `currency` column, per-row currencies
 * are ignored on import, and a bogus currency is accepted as if it were USD.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const { currencies } = require('../config/currencies');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `bulkcsv_${Date.now()}`;
const ids = { users: [], listings: [] };

let seller;
let token;

const makeUser = async (label, country, currency) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name: `Bulk CSV ${label}`,
    email: `bulk_csv_${label}_${RUN}@test.com`,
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

const makeListing = async (title, price, currency) => {
  const listing = await Listing.create({
    seller: seller._id, title: `${title} ${RUN}`, description: 'bulk csv', price,
    currency, category: 'Women', condition: 'Good', images: ['https://example.com/a.jpg'],
    status: 'active', available: true, sold: false, quantity: 1, shipsFrom: 'DE',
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

/** Minimal reader for the exported file: no quoted commas in these rows. */
const rowsByTitle = (csv) => {
  const lines = csv.trim().split('\n');
  const header = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    return Object.fromEntries(header.map((key, i) => [key, cells[i]]));
  });
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await makeUser('Seller', 'DE', 'EUR');
  token = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '1d' });
});

afterAll(async () => {
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('bulk CSV export names the currency', () => {
  test('the header carries a currency column and every row reports its own', async () => {
    await makeListing('Export euro', 92, 'EUR');
    await makeListing('Export yen', 700, 'JPY');
    await makeListing('Export dollar', 25, 'USD');

    const res = await exportCsv();
    expect(res.status).toBe(200);

    const lines = bodyText(res).trim().split('\n');
    expect(lines[0]).toBe('title,description,price,currency,quantity,shipsFrom,status,category,condition,size,weight,images');

    const rows = rowsByTitle(bodyText(res));
    const currencyOf = (prefix) => rows.find((r) => r.title.startsWith(prefix))?.currency;
    expect(currencyOf('Export euro')).toBe('EUR');
    expect(currencyOf('Export yen')).toBe('JPY');
    expect(currencyOf('Export dollar')).toBe('USD');
  });
});

describe('bulk CSV import honours the per-row currency', () => {
  test('mixed currencies import at their own price and the USD floor uses each row\'s value', async () => {
    const csv = [
      'title,description,price,currency,category,condition',
      `Import euro ${RUN},x,92,EUR,Women,Good`,
      `Import yen ok ${RUN},x,800,JPY,Women,Good`,
      `Import yen cheap ${RUN},x,600,JPY,Women,Good`,
      `Import dollar ${RUN},x,6,USD,Women,Good`,
    ].join('\n');

    const res = await importCsv(csv);
    expect(res.status).toBe(200);
    // ¥600 is about $4.01, below the USD 5 floor even though 600 > 5.
    expect(res.body.imported).toBe(3);
    expect(res.body.errors).toBe(1);

    const imported = await Listing.find({ seller: seller._id, title: { $regex: `^Import .* ${RUN}$` } });
    imported.forEach((l) => ids.listings.push(l._id));
    const byTitle = Object.fromEntries(imported.map((l) => [l.title, l]));
    expect(byTitle[`Import euro ${RUN}`].currency).toBe('EUR');
    expect(byTitle[`Import euro ${RUN}`].price).toBe(92);
    expect(byTitle[`Import yen ok ${RUN}`].currency).toBe('JPY');
    expect(byTitle[`Import yen ok ${RUN}`].price).toBe(800);
    expect(byTitle[`Import dollar ${RUN}`].currency).toBe('USD');
    expect(byTitle[`Import yen cheap ${RUN}`]).toBeUndefined();
  });

  test('an unsupported currency is rejected instead of becoming the account currency', async () => {
    const csv = [
      'title,description,price,currency,category,condition',
      `Import bogus ${RUN},x,50,XYZ,Women,Good`,
    ].join('\n');

    const res = await importCsv(csv);
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(0);
    expect(res.body.errors).toBe(1);
    expect(res.body.errorDetails.join(' ')).toMatch(/XYZ/);
    expect(await Listing.findOne({ title: `Import bogus ${RUN}` })).toBeNull();
  });

  test('a row without a currency column still uses the account currency', async () => {
    const csv = [
      'title,description,price,category,condition',
      `Import legacy ${RUN},x,92,Women,Good`,
    ].join('\n');

    const res = await importCsv(csv);
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(1);

    const listing = await Listing.findOne({ title: `Import legacy ${RUN}` });
    ids.listings.push(listing._id);
    expect(listing.currency).toBe('EUR'); // the seller's account currency
    expect(Object.keys(currencies)).toContain(listing.currency);
  });
});

describe('an exported file can be re-imported without losing currency', () => {
  test('round trip keeps EUR and JPY prices in their own units', async () => {
    await Listing.deleteMany({ seller: seller._id });
    await makeListing('Round trip euro', 92, 'EUR');
    await makeListing('Round trip yen', 800, 'JPY');

    const exported = bodyText(await exportCsv());
    // Delete the originals so the re-imported copies are unambiguous.
    await Listing.deleteMany({ seller: seller._id });
    const res = await importCsv(exported);
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(2);
    expect(res.body.errors).toBe(0);

    const copies = await Listing.find({ seller: seller._id, title: { $regex: `^Round trip .* ${RUN}$` } })
      .sort({ title: 1 });
    copies.forEach((l) => ids.listings.push(l._id));
    expect(copies.map((l) => [l.title.split(' ').slice(-2)[0], l.price, l.currency])).toEqual([
      ['euro', 92, 'EUR'],
      ['yen', 800, 'JPY'],
    ]);
  });
});
