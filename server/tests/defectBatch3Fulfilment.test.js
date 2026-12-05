/**
 * defectBatch3Fulfilment — red-first coverage for shipping / returns / offers /
 * promos defects found in the fulfilment audit.
 *
 * F1  A deactivated promo code still validated and discounted at checkout.
 * F2  /promos/validate had no bound on the items array: one request could force
 *     an unbounded number of listing lookups (cheap DoS on a public endpoint).
 * F3  GET /offers/listing/:listingId/buyer cast the raw param, so a malformed
 *     id answered 500 instead of 400.
 * F4  GET /offers/bulk/:listingId had the same missing id guard.
 * F5  POST /offer-sharing/to-likers/:listingId had the same missing id guard.
 * F6  POST /shipping-insurance/:id/claim had no id guard -> 500 on bad input.
 * F7  POST /shipping-insurance/:id/refund had no id guard -> 500 on bad input.
 * F8  A claim could be filed with no reason at all.
 * F9  A claim accepted an unbounded description and a non-array evidence blob.
 * F10 A claim could be filed on an already cancelled/refunded sale, paying out
 *     coverage for a loss the platform has already unwound.
 * F11 A buyer could store an unbounded tracking number on a return.
 * F12 GET /promos ignored a limit and returned every code a seller ever made.
 * F13 GET /reports ignored a limit and returned the whole moderation queue.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Return = require('../models/Return');
const Promo = require('../models/Promo');
const Report = require('../models/Report');
const Offer = require('../models/Offer');
const ShippingInsurance = require('../models/ShippingInsurance');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const ADDRESS = {
  fullName: 'F3 Buyer', street1: '13 Audit Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550113',
};
let seq = 0;
const uniq = (tag) => `${tag}_${Date.now()}_${++seq}@test.com`;

const makeUser = async (name, { role = 'user', email } = {}) => {
  const user = await User.create({
    name,
    email: email || uniq('f3'),
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    role,
    shippingAddress: { ...ADDRESS },
  });
  const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
  return { user, token };
};

const makeListing = (seller, price = 100, extra = {}) => Listing.create({
  title: `F3 listing ${Date.now()}_${++seq}`,
  description: 'batch3 fulfilment listing',
  price,
  currency: 'USD',
  category: 'Men',
  size: 'M',
  condition: 'Good',
  images: ['https://example.com/f3.jpg'],
  seller: seller._id,
  available: true,
  quantity: 10,
  shipsFrom: 'US',
  ...extra,
});

const makeTransaction = ({ buyer, seller, listing, status = 'paid', itemPrice = 100 }) => Transaction.create({
  listing: listing._id,
  buyer: buyer._id,
  seller: seller._id,
  quantity: 1,
  itemPrice,
  currency: 'USD',
  status,
  paymentBreakdown: {
    subtotal: itemPrice,
    totalPaid: itemPrice,
    sellerEarnings: itemPrice,
    paymentIntentId: `pi_f3_${Date.now()}_${++seq}`,
  },
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('F2 — /promos/validate must bound the items array', () => {
  test('more than 100 cart lines is a client error, not a lookup stampede', async () => {
    const seller = await makeUser('F2 seller');
    const buyer = await makeUser('F2 buyer');
    const listing = await makeListing(seller.user, 100);
    const promo = await Promo.create({
      code: `CAPPED${Date.now()}`,
      seller: seller.user._id,
      discountType: 'percentage',
      discountValue: 10,
    });
    const items = Array.from({ length: 150 }, () => ({ listingId: String(listing._id), quantity: 1 }));

    const res = await request(app)
      .post('/api/promos/validate')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ code: promo.code, items });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TOO_MANY_ITEMS');
  });
});

describe('F3 — capture tickets are only issued inside the return window', () => {
  test('POST /api/returns/capture-ticket refuses an out-of-window purchase', async () => {
    const seller = await makeUser('F3 seller');
    const buyer = await makeUser('F3 buyer');
    const listing = await makeListing(seller.user, 100);
    const oldDelivery = new Date(Date.now() - 10 * 86400000);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing, status: 'delivered',
    });
    txn.shipping = { ...(txn.shipping || {}), actualDelivery: oldDelivery };
    await txn.save();

    const res = await request(app)
      .post('/api/returns/capture-ticket')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ transactionId: String(txn._id) });

    expect(res.status).toBe(400);
  });
});

describe('F4/F5 — offer inboxes honour a limit', () => {
  const makeOffer = async (buyer, seller, listing, amount) => {
    const offer = await Offer.create({
      listing: listing._id,
      buyer: buyer.user._id,
      seller: seller.user._id,
      amount,
      currency: 'USD',
      status: 'pending',
      counterHistory: [{ amount, counteredBy: 'buyer', message: 'initial' }],
      lastCounterBy: 'buyer',
    });
    return offer;
  };

  test('GET /api/offers/received?limit=1 returns one offer', async () => {
    const seller = await makeUser('F4 seller');
    const buyerA = await makeUser('F4 buyer A');
    const buyerB = await makeUser('F4 buyer B');
    const listing = await makeListing(seller.user, 100);
    await makeOffer(buyerA, seller, listing, 80);
    await makeOffer(buyerB, seller, listing, 70);

    const res = await request(app)
      .get('/api/offers/received?limit=1')
      .set('Authorization', `Bearer ${seller.token}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });

  test('GET /api/offers/sent?limit=1 returns one offer', async () => {
    const seller = await makeUser('F5 seller');
    const buyer = await makeUser('F5 buyer');
    const listingA = await makeListing(seller.user, 100);
    const listingB = await makeListing(seller.user, 120);
    await makeOffer(buyer, seller, listingA, 80);
    await makeOffer(buyer, seller, listingB, 90);

    const res = await request(app)
      .get('/api/offers/sent?limit=1')
      .set('Authorization', `Bearer ${buyer.token}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });
});

describe('F14 — the seller insurance list honours a limit', () => {
  test('GET /api/shipping-insurance/my?limit=1 returns one policy', async () => {
    const seller = await makeUser('F14 seller');
    const buyer = await makeUser('F14 buyer');
    const listingA = await makeListing(seller.user, 100);
    const listingB = await makeListing(seller.user, 100);
    const txnA = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing: listingA });
    const txnB = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing: listingB });
    for (const txn of [txnA, txnB]) {
      await ShippingInsurance.create({
        transaction: txn._id,
        seller: seller.user._id,
        itemValue: 100,
        premium: 2,
        currency: 'USD',
        coverageType: 'standard',
        coverageLimit: 500,
        status: 'active',
        expiresAt: new Date(Date.now() + 7 * 86400000),
      });
    }

    const res = await request(app)
      .get('/api/shipping-insurance/my?limit=1')
      .set('Authorization', `Bearer ${seller.token}`);

    expect(res.status).toBe(200);
    expect(res.body.policies).toHaveLength(1);
  });
});

describe('F8/F9 — a claim must carry a reason and bounded evidence', () => {
  const activePolicy = async (seller, status = 'paid') => {
    const buyer = await makeUser('F8 buyer');
    const listing = await makeListing(seller.user, 100);
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing, status });
    const insurance = await ShippingInsurance.create({
      transaction: txn._id,
      seller: seller.user._id,
      itemValue: 100,
      premium: 2,
      currency: 'USD',
      coverageType: 'standard',
      coverageLimit: 500,
      status: 'active',
      expiresAt: new Date(Date.now() + 7 * 86400000),
    });
    return insurance;
  };

  test('a claim without a reason is rejected', async () => {
    const seller = await makeUser('F8 seller');
    const insurance = await activePolicy(seller);

    const res = await request(app)
      .post(`/api/shipping-insurance/${insurance._id}/claim`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({});

    expect(res.status).toBe(400);
    expect(String(res.body.message || '')).toMatch(/reason/i);
  });

  test('a claim with an oversized description or non-array evidence is rejected', async () => {
    const seller = await makeUser('F9 seller');
    const insurance = await activePolicy(seller);

    const tooLong = await request(app)
      .post(`/api/shipping-insurance/${insurance._id}/claim`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ reason: 'lost', description: 'x'.repeat(5000) });
    expect(tooLong.status).toBe(400);

    const badEvidence = await request(app)
      .post(`/api/shipping-insurance/${insurance._id}/claim`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ reason: 'lost', evidence: { url: 'https://example.com/a.jpg' } });
    expect(badEvidence.status).toBe(400);
  });
});

describe('F10 — a cancelled sale cannot be claimed against', () => {
  test('claim on a cancelled transaction is refused', async () => {
    const seller = await makeUser('F10 seller');
    const buyer = await makeUser('F10 buyer');
    const listing = await makeListing(seller.user, 100);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing, status: 'cancelled_by_buyer',
    });
    const insurance = await ShippingInsurance.create({
      transaction: txn._id,
      seller: seller.user._id,
      itemValue: 100,
      premium: 2,
      currency: 'USD',
      coverageType: 'standard',
      coverageLimit: 500,
      status: 'active',
      expiresAt: new Date(Date.now() + 7 * 86400000),
    });

    const res = await request(app)
      .post(`/api/shipping-insurance/${insurance._id}/claim`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ reason: 'lost in transit' });

    expect(res.status).toBe(400);
  });
});

describe('F11 — a return tracking number is bounded input', () => {
  test('PUT /api/returns/:id/ship rejects a 201-character tracking number', async () => {
    const buyer = await makeUser('F11 buyer');
    const seller = await makeUser('F11 seller');
    const listing = await makeListing(seller.user, 100);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing, status: 'return_requested',
    });
    const returnRequest = await Return.create({
      transaction: txn._id,
      buyer: buyer.user._id,
      seller: seller.user._id,
      listing: listing._id,
      reason: 'Defective',
      description: 'f11',
      status: 'approved',
      refundAmount: 100,
      returnWindow: new Date(Date.now() + 3 * 86400000),
    });

    const res = await request(app)
      .put(`/api/returns/${returnRequest._id}/ship`)
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ trackingNumber: 'A'.repeat(201) });

    expect(res.status).toBe(400);
  });
});

describe('F12/F13 — list endpoints honour a limit', () => {
  test('GET /api/promos?limit=1 returns one code', async () => {
    const seller = await makeUser('F12 seller');
    for (let i = 0; i < 3; i += 1) {
      await Promo.create({
        code: `LIMIT${Date.now()}${i}`,
        seller: seller.user._id,
        discountType: 'percentage',
        discountValue: 5,
      });
    }

    const res = await request(app)
      .get('/api/promos?limit=1')
      .set('Authorization', `Bearer ${seller.token}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });

  test('GET /api/reports?limit=1 returns one report', async () => {
    const admin = await makeUser('F13 admin', { role: 'admin' });
    const seller = await makeUser('F13 seller');
    const listing = await makeListing(seller.user, 100);
    for (let i = 0; i < 3; i += 1) {
      await Report.create({
        reporter: admin.user._id,
        listing: listing._id,
        reason: 'Spam',
        description: `f13 ${i}`,
      });
    }

    const res = await request(app)
      .get('/api/reports?limit=1')
      .set('Authorization', `Bearer ${admin.token}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });
});
