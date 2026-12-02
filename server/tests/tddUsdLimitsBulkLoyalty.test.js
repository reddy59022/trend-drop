/**
 * Two more places treated a non-USD amount as if it were dollars:
 *   - CSV bulk import enforced the "$5 minimum" on the raw price, so a €4 row
 *     (=$4.35) was rejected and a ¥600 row (=$4.01) was accepted
 *   - loyalty awards "one point per dollar of subtotal" from the raw subtotal,
 *     so a ¥60000 (=$401) purchase granted 60000 points instead of 401
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const LoyaltyProgram = require('../models/LoyaltyProgram');
const { awardPurchasePoints } = require('../services/loyaltyAwards');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `bulkloyal_${Date.now()}`;
const ids = { users: [], listings: [], transactions: [] };

let seller; let sellerToken; let buyer; let jpySeller; let jpyToken;

const makeUser = async (label, currency) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name: `Bulk ${label}`, email: `bulk_${label}_${RUN}@test.com`, password: 'password123',
    emailVerified: true, authProvider: 'email', country: 'DE', currency,
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  ids.users.push(user._id);
  return user;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await makeUser('Seller', 'EUR');
  buyer = await makeUser('Buyer', 'EUR');
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '1d' });
  jpySeller = await makeUser('YenSeller', 'JPY');
  jpyToken = jwt.sign({ id: jpySeller._id }, SECRET, { expiresIn: '1d' });
});

afterAll(async () => {
  await LoyaltyProgram.deleteMany({ user: { $in: ids.users } });
  await Transaction.deleteMany({ _id: { $in: ids.transactions } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

describe('CSV bulk import enforces the USD minimum price', () => {
  test('a ¥600 row is worth about $4 and is rejected; ¥800 is imported', async () => {
    const csv = [
      'title,description,price,category,condition',
      `Cheap row ${RUN},too cheap,600,Women,Good`,
      `Fine row ${RUN},fine,800,Women,Good`,
    ].join('\n');

    const res = await request(app)
      .post('/api/listings/bulk-import')
      .set('Authorization', `Bearer ${jpyToken}`)
      .attach('csv', Buffer.from(csv), 'listings.csv');

    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(1);
    expect(res.body.errors).toBe(1);

    const imported = await Listing.find({ seller: jpySeller._id });
    imported.forEach((l) => ids.listings.push(l._id));
    expect(imported).toHaveLength(1);
    expect(imported[0].price).toBe(800);
    expect(imported[0].currency).toBe('JPY');
  });
});

describe('loyalty points are one per USD of subtotal', () => {
  test('a ¥60000 purchase earns about 401 points, not 60000', async () => {
    const listing = await Listing.create({
      seller: seller._id, title: `Loyalty JPY ${RUN}`, description: 'x', price: 60000,
      currency: 'JPY', category: 'Men', condition: 'Good', images: ['https://example.com/a.jpg'],
      status: 'active', available: true, sold: false, quantity: 1, shipsFrom: 'DE',
    });
    ids.listings.push(listing._id);

    const txn = await Transaction.create({
      listing: listing._id, buyer: buyer._id, seller: seller._id,
      itemPrice: 60000, currency: 'JPY', status: 'completed',
      paymentBreakdown: { subtotal: 60000, totalPaid: 60000, sellerEarnings: 60000 },
    });
    ids.transactions.push(txn._id);

    const result = await awardPurchasePoints(txn);
    expect(result.awarded).toBe(true);

    const loyalty = await LoyaltyProgram.findOne({ user: buyer._id });
    expect(loyalty.points).toBe(401);
  });
});
