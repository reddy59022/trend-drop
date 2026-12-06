/**
 * Defect batch 14 — shared server utilities and core middleware.
 *
 * One test per defect. Every case here fails against the code as it stood
 * before the fix in the same commit; the comment above each test states the
 * user-visible (or money-visible) wrong behaviour, not the implementation
 * detail.
 */
const mongoose = require('mongoose');
const User = require('../models/User');
const { roundToCurrency, hasValidPrecision } = require('../utils/money');
const { round2, creditAvailable, withdrawAvailable } = require('../utils/balances');
const metrics = require('../utils/metrics');
const { isSupportedImageBuffer } = require('../middleware/upload');
const { validateShipFrom, mergeShipFrom } = require('../utils/shipFromAddress');
const { asText } = require('../utils/validators');
const { priceRangeClauses } = require('../utils/priceFilter');
const { visibilityCountry, withCountryVisibility, normalizeCountry } = require('../utils/listingVisibility');
const { errorHandler } = require('../middleware/errorHandler');
const { sellerReadyFields } = require('./support/sellerReady');

const mockRes = () => ({
  statusCode: null,
  body: null,
  headersSent: false,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});

const silent = () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
};

afterEach(() => {
  jest.restoreAllMocks();
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('batch 14 · money helpers', () => {
  test('B14.1 rounding a sub-cent negative amount never returns -0', () => {
    // `-0` is not the same number as `0` to Object.is, survives JSON round
    // trips differently, and `1 / -0` is -Infinity: a rounded-to-nothing
    // refund or fee wrote a negative zero into the ledger and message text.
    expect(Object.is(roundToCurrency(-0.001, 'USD'), -0)).toBe(false);
    expect(roundToCurrency(-0.001, 'USD')).toBe(0);
    // Real negative money still rounds away from zero.
    expect(roundToCurrency(-1.005, 'USD')).toBe(-1.01);
  });

  test('B14.2 round2 accepts a numeric string instead of silently making it 0', () => {
    // `roundToCurrency` reads a numeric string (`Number(amount)`), but round2
    // required `typeof v === 'number'` and turned '12.34' into 0 — so every
    // balance mutation fed a string (form input, Decimal128 toJSON) moved no
    // money at all while reporting success.
    expect(round2('12.34')).toBe(12.34);
    expect(round2('-2.5')).toBe(-2.5);
    expect(round2('not money')).toBe(0);
  });

  test('B14.3 creditAvailable credits the amount when it arrives as a string', async () => {
    const user = await User.create({
      ...sellerReadyFields(),
      name: 'B14 credit', email: `b14_credit_${Date.now()}@test.com`, password: 'password123',
      country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
      balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, reserve: 0, reserveReleaseDate: [], currency: 'USD' },
    });

    await creditAvailable(user._id, '25.50');

    const after = await User.findById(user._id).lean();
    expect(after.balance.available).toBe(25.5);
  });

  test('B14.4 withdrawAvailable cannot be turned into a credit by extraInc', async () => {
    // The debit was written into `inc` first and then `extraInc` was merged
    // over it, so a caller passing the same path replaced the -amount with a
    // positive number: the filter only proved the balance covered the
    // withdrawal, and the update then ADDED money.
    const user = await User.create({
      ...sellerReadyFields(),
      name: 'B14 withdraw', email: `b14_withdraw_${Date.now()}@test.com`, password: 'password123',
      country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
      balance: { available: 100, pending: 0, totalEarned: 0, totalPaidOut: 0, reserve: 0, reserveReleaseDate: [], currency: 'USD' },
    });

    const result = await withdrawAvailable(user._id, 100, { 'balance.available': 1000 });

    expect(result).not.toBeNull();
    expect(result.balance.available).toBe(0);
    const after = await User.findById(user._id).lean();
    expect(after.balance.available).toBe(0);
  });

  test('B14.5 precision validation still accepts a valid amount in a 3-decimal currency', () => {
    // Guard against over-tightening while fixing round2.
    expect(hasValidPrecision(12.345, 'KWD')).toBe(true);
    expect(hasValidPrecision(12.3456, 'KWD')).toBe(false);
  });
});

describe('batch 14 · price filter and text coercion', () => {
  test('B14.6 a cleared price filter matches everything, not only free items', () => {
    // A cleared form sends `minPrice=` / `maxPrice=` (empty strings). Number('')
    // is 0, so both bounds became 0 and every currency clause asked for
    // `price >= 0 AND price <= 0`: the catalog went empty the moment the shopper
    // cleared the price boxes.
    expect(priceRangeClauses({ minPrice: '', maxPrice: '' })).toEqual([]);
    expect(priceRangeClauses({ minPrice: '   ', maxPrice: null })).toEqual([]);
  });

  test('B14.7 a numeric price bound is still applied', () => {
    const clauses = priceRangeClauses({ minPrice: 100, maxPrice: 200, currency: 'USD' });
    // The USD clause is an $or over USD / missing / null currency.
    const usd = clauses.find((c) => Array.isArray(c.$or));
    expect(usd.price.$gte).toBe(100);
    expect(usd.price.$lte).toBe(200);
  });

  test('B14.8 asText keeps numeric entries from a repeated query param', () => {
    // `?q[]=12` arrived as [12] and was collapsed to '' — which every caller
    // treats as "no query", so a numeric search returned the whole catalog.
    expect(asText([12, 34])).toBe('12 34');
    expect(asText(['abc', 12])).toBe('abc 12');
    expect(asText({ $gt: '' })).toBe('');
  });
});

describe('batch 14 · upload signature gate', () => {
  test('B14.9 a text file that merely starts with "BM" is not accepted as an image', () => {
    // The BMP arm tested only the two-byte prefix, so any text file beginning
    // with "BM" passed the "real image signature" gate and was stored and
    // served from the asset host.
    expect(isSupportedImageBuffer(Buffer.from('BM this is plain text, not an image at all'))).toBe(false);
    expect(isSupportedImageBuffer(Buffer.from('BM'))).toBe(false);
  });

  test('B14.10 a real BMP header is still accepted', () => {
    const bmp = Buffer.alloc(54);
    bmp.write('BM', 0, 'ascii');
    bmp.writeUInt32LE(54, 2); // file size
    bmp.writeUInt32LE(54, 10); // pixel data offset
    bmp.writeUInt32LE(40, 14); // BITMAPINFOHEADER size
    expect(isSupportedImageBuffer(bmp)).toBe(true);
  });
});

describe('batch 14 · ship-from address', () => {
  test('B14.11 an unknown ship-from country is refused', () => {
    // `ZZ` is not a market: the address validated, the listing published, and
    // the item was then invisible in every storefront because the visibility
    // filter compares shipsFrom against real market codes.
    const result = validateShipFrom({
      fullName: 'Ann Smith',
      street1: '12 Main Street',
      city: 'Springfield',
      state: 'ZZ',
      postalCode: '12345',
      country: 'ZZ',
    });
    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.field)).toContain('country');
  });

  test('B14.12 a real German address is still accepted', () => {
    const result = validateShipFrom({
      fullName: 'Ann Smith',
      street1: 'Hauptstrasse 12',
      city: 'Berlin',
      state: 'BE',
      postalCode: '10115',
      country: 'DE',
    });
    expect(result.ok).toBe(true);
  });

  test('B14.13 an explicitly blanked second address line is cleared', () => {
    // street2 is not a required field, so it was not on the removal list and
    // `value || current[target]` silently kept the old apartment number: the
    // seller could never remove "Apt 4" once saved.
    const current = {
      fullName: 'Ann Smith',
      street1: '12 Main Street',
      street2: 'Apt 4',
      city: 'Springfield',
      state: 'CA',
      postalCode: '90210',
      country: 'US',
    };
    const { address, removals } = mergeShipFrom(current, { street2: '' });
    expect(address.street2).toBe('');
    expect(removals).not.toContain('street2');
  });
});

describe('batch 14 · catalog visibility', () => {
  test('B14.14 a junk two-letter country hint does not blank the catalog', () => {
    // The hint only had to be two letters. `X-Country-Code: ZZ` therefore
    // scoped the storefront to a market that does not exist and every catalog
    // read answered with an empty list.
    expect(normalizeCountry('ZZ')).toBeNull();
    expect(withCountryVisibility({ status: 'active' }, normalizeCountry('ZZ')))
      .toEqual({ status: 'active' });
  });

  test('B14.15 a real market still scopes the catalog', () => {
    expect(normalizeCountry('gb')).toBe('GB');
    expect(withCountryVisibility({ status: 'active' }, 'GB'))
      .toEqual({ status: 'active', shipsFrom: 'GB' });
  });

  test('B14.16 visibilityCountry ignores a junk hint and scopes a real one', async () => {
    const previous = process.env.INTERNATIONAL_SHOPPING_ENABLED;
    process.env.INTERNATIONAL_SHIPPING_ENABLED = 'false';
    delete process.env.INTERNATIONAL_SHIPPING_ENABLED;
    const req = (hint) => ({
      headers: hint ? { 'x-country-code': hint } : {},
      ip: '10.0.0.1',
      socket: { remoteAddress: '10.0.0.1' },
      query: {},
    });

    await expect(visibilityCountry(req('ZZ'))).resolves.toBeNull();
    await expect(visibilityCountry(req('GB'))).resolves.toBe('GB');

    if (previous === undefined) delete process.env.INTERNATIONAL_SHIPPING_ENABLED;
    else process.env.INTERNATIONAL_SHIPPING_ENABLED = previous;
  });
});

describe('batch 14 · metrics registry', () => {
  test('B14.17 two different label sets never merge into one series', () => {
    // Label values were joined with "," and "=" without escaping, so
    // { reason: "x,status=y" } and { reason: "x", status: "y" } produced the
    // same map key: the second increment was added to the first series, which
    // was then exported with the wrong labels (and one series disappeared).
    metrics.reset();
    metrics.increment('b14_collision_total', { reason: 'x,status=y' });
    metrics.increment('b14_collision_total', { reason: 'x', status: 'y' });

    const lines = metrics.render().split('\n').filter((line) => line.startsWith('b14_collision_total'));
    expect(lines).toHaveLength(2);
    expect(lines.some((line) => line.includes('reason="x,status=y"'))).toBe(true);
    expect(lines.some((line) => line.includes('status="y"'))).toBe(true);
    metrics.reset();
  });
});

describe('batch 14 · error handler', () => {
  test('B14.18 a Mongoose validation error is a client error, not a 500', () => {
    // A malformed field reached Mongoose's validator (rather than a route
    // check) and the final handler reported 500 — telling the user the service
    // was broken and telling monitoring to page someone about a bad request.
    silent();
    const err = new Error('User validation failed: name: Path `name` is required.');
    err.name = 'ValidationError';
    err.errors = { name: { path: 'name', message: 'Path `name` is required.' } };

    const res = mockRes();
    errorHandler(err, { method: 'POST', originalUrl: '/api/users/me' }, res, () => {});

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/name/i);
  });

  test('B14.19 an unexpected failure is still a generic 500 in production', () => {
    silent();
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const err = new Error('MongoServerError: connection refused 10.0.0.5:27017');
    const res = mockRes();
    errorHandler(err, { method: 'GET', originalUrl: '/api/listings' }, res, () => {});
    expect(res.statusCode).toBe(500);
    expect(res.body.message).toBe('Internal Server Error');
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
});
