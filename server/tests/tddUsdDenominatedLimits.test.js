/**
 * Platform limits are authored in USD, but they were compared against raw
 * amounts in whatever currency the listing/transaction used:
 *   - the $5 listing minimum rejected a €4 (=$4.35) item and accepted ¥600 (=$4)
 *   - escrow's "over $500" rejected a €500 (=$543) sale and accepted ¥60000 (=$401)
 *   - the insurance premium (a USD charge) was 2% of the raw yen figure
 * Every one of them must be evaluated on the USD value of the amount.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const ShippingInsurance = require('../models/ShippingInsurance');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `usdlimits_${Date.now()}`;
const ids = { users: [], listings: [], transactions: [], policies: [] };

let seller; let buyer; let sellerToken; let buyerToken;

const makeUser = async (label, currency, country) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name: `Limits ${label}`, email: `limits_${label}_${RUN}@test.com`, password: 'password123',
    emailVerified: true, authProvider: 'email', country, currency,
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  ids.users.push(user._id);
  return user;
};

const makeListing = async (currency, price) => {
  const listing = await Listing.create({
    seller: seller._id, title: `Limits ${currency} ${price} ${RUN}`, description: 'x',
    price, currency, category: 'Women', size: 'M', condition: 'Good',
    images: ['https://example.com/a.jpg'], status: 'active', available: true,
    sold: false, quantity: 1, shipsFrom: 'US',
  });
  ids.listings.push(listing._id);
  return listing;
};

const makeTransaction = async (currency, amount) => {
  const listing = await makeListing(currency, amount);
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: seller._id,
    itemPrice: amount,
    currency,
    status: 'paid',
    paymentBreakdown: {
      subtotal: amount,
      totalPaid: amount,
      sellerEarnings: amount,
    },
  });
  ids.transactions.push(txn._id);
  return txn;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await makeUser('Seller', 'USD', 'US');
  buyer = await makeUser('Buyer', 'USD', 'US');
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '1d' });
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '1d' });
});

afterAll(async () => {
  await ShippingInsurance.deleteMany({ _id: { $in: ids.policies } });
  await Transaction.deleteMany({ _id: { $in: ids.transactions } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

const createListing = (body) =>
  request(app).post('/api/listings').set('Authorization', `Bearer ${sellerToken}`).send(body);

const listingBody = (overrides) => ({
  title: `Limits listing ${RUN}`, description: 'USD limit test', category: 'Women',
  condition: 'Good', ...overrides,
});

describe('listing minimum price is a USD amount', () => {
  test('EUR 4 is below the $5 minimum even though 4 > 5 is false', async () => {
    const res = await createListing(listingBody({ price: 4, currency: 'EUR' }));
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('USD 5.00');
  });

  test('EUR 5 clears the $5 minimum', async () => {
    const res = await createListing(listingBody({ price: 5, currency: 'EUR' }));
    expect(res.status).toBe(201);
    expect(res.body.listing.currency).toBe('EUR');
  });

  test('JPY 600 is worth about $4 and is rejected', async () => {
    const res = await createListing(listingBody({ price: 600, currency: 'JPY' }));
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('USD 5.00');
  });

  test('JPY 800 is worth about $5.35 and is accepted', async () => {
    const res = await createListing(listingBody({ price: 800, currency: 'JPY' }));
    expect(res.status).toBe(201);
  });
});

describe('escrow threshold is a USD amount', () => {
  test('a ¥60000 (about $401) sale is not high-value', async () => {
    const txn = await makeTransaction('JPY', 60000);

    const res = await request(app)
      .post('/api/escrow/initiate')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ transactionId: String(txn._id), amount: 60000 });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('USD 500');
  });

  test('a €500 (about $543) sale qualifies for escrow', async () => {
    const txn = await makeTransaction('EUR', 500);

    const res = await request(app)
      .post('/api/escrow/initiate')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ transactionId: String(txn._id), amount: 500 });

    expect(res.status).toBe(200);

    const fresh = await Transaction.findById(txn._id);
    expect(fresh.escrow.status).toBe('active');
  });
});

describe('insurance premium is a USD charge', () => {
  test('calculating for a EUR item value uses the USD value', async () => {
    const res = await request(app)
      .post('/api/shipping-insurance/calculate')
      .send({ itemValue: 100, currency: 'EUR', coverageType: 'standard' });

    expect(res.status).toBe(200);
    // €100 = $108.70, standard 2% = $2.17 (not 2% of 100).
    expect(res.body.premium).toBeCloseTo(2.17, 2);
    expect(res.body.currency).toBe('USD');
    expect(res.body.limit).toBe(500);
  });

  test('buying insurance on a JPY sale charges a USD premium', async () => {
    const txn = await makeTransaction('JPY', 60000); // about $401.34

    const res = await request(app)
      .post('/api/shipping-insurance/purchase')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ transactionId: String(txn._id), coverageType: 'standard' });

    expect(res.status).toBe(201);
    const policy = await ShippingInsurance.findById(res.body.insurance._id);
    ids.policies.push(policy._id);
    expect(policy.currency).toBe('JPY');
    expect(policy.itemValue).toBe(60000);
    // 2% of $401.34 — not 2% of ¥60000.
    expect(policy.premium).toBeCloseTo(8.03, 1);
    expect(policy.coverageLimit).toBe(500);
  });
});
