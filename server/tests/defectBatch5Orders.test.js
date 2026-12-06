/**
 * Defect batch 5 — orders / cart / returns / shipping.
 *
 * Every test in this file failed on the code as it stood before the fix it
 * documents (see the comment above each test for the bug).
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Return = require('../models/Return');
const ShippingInsurance = require('../models/ShippingInsurance');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b5o_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
let seq = 0;

let buyer;
let seller;
let admin;
let buyerToken;
let sellerToken;
let adminToken;
const userIds = [];
const listingIds = [];
const txnIds = [];

const mkUser = async (name, role = 'user') => {
  seq += 1;
  const u = await User.create({
    name,
    email: `${name.toLowerCase().replace(/\s+/g, '')}_${RUN}_${seq}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    role,
    shippingAddress: {
      fullName: name, street1: '1 Test St', city: 'Testville', state: 'TS', postalCode: '00000', country: 'US',
    },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    stats: { totalSales: 5, totalPurchases: 0, strikes: 0 },
  });
  userIds.push(u._id);
  return u;
};

const mkListing = async (extra = {}) => {
  const l = await Listing.create({
    seller: seller._id,
    title: `B5 order item ${RUN} ${listingIds.length}`,
    description: 'd',
    price: 100,
    category: 'Men',
    condition: 'New with tags',
    available: true,
    sold: false,
    quantity: 5,
    shipsFrom: 'US',
    currency: 'USD',
    ...extra,
  });
  listingIds.push(l._id);
  return l;
};

const mkTxn = async (extra = {}) => {
  const listing = extra.listing || await mkListing();
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: seller._id,
    itemPrice: 100,
    currency: 'USD',
    paymentBreakdown: {
      subtotal: 100, shippingCost: 5, buyerProtectionFee: 5, buyerProtectionPercent: 5,
      tax: 0, totalPaid: 110, platformFee: 8, platformFeePercent: 8, sellerEarnings: 92,
    },
    shippingAddress: {
      fullName: 'B5 Buyer', street1: '1 Test St', city: 'Testville', state: 'TS', postalCode: '00000', country: 'US',
    },
    status: 'paid',
    payout: { status: 'pending' },
    ...extra,
  });
  txnIds.push(txn._id);
  return txn;
};

const mkReturn = async (txn, extra = {}) => {
  const r = await Return.create({
    transaction: txn._id,
    buyer: buyer._id,
    seller: seller._id,
    listing: txn.listing,
    reason: 'Defective',
    status: 'pending',
    refundAmount: 110,
    ...extra,
  });
  return r;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  buyer = await mkUser('B5 Orders Buyer');
  seller = await mkUser('B5 Orders Seller');
  admin = await mkUser('B5 Orders Admin', 'admin');
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '30d' });
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });
  adminToken = jwt.sign({ id: admin._id }, SECRET, { expiresIn: '30d' });
});

afterAll(async () => {
  await Return.deleteMany({ transaction: { $in: txnIds } });
  await ShippingInsurance.deleteMany({ transaction: { $in: txnIds } });
  await Transaction.deleteMany({ _id: { $in: txnIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('ORD5 · shipping tracking/void crash and state holes', () => {
  // ORD5.1 — a deleted buyer populates to null and the route dereferenced
  // `transaction.buyer._id`, so the surviving seller's tracking screen answered
  // 500 instead of refusing the request.
  test('ORD5.1 tracking answers 403, not 500, when the counterparty is gone', async () => {
    const ghost = await mkUser('B5 Ghost Buyer');
    const txn = await mkTxn({ buyer: ghost._id });
    await User.deleteOne({ _id: ghost._id });

    // An outsider asks for a purchase whose buyer account was deleted: the
    // null populate used to throw before the ownership test could answer 403.
    const res = await request(app)
      .get(`/api/shipping/tracking/${txn._id}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/not authorized/i);
  });

  // ORD5.2 — same null-dereference in the label download/generate path: a
  // deleted seller made the buyer's request throw.
  test('ORD5.2 label request answers 403, not 500, when the seller account is gone', async () => {
    const ghostSeller = await mkUser('B5 Ghost Seller');
    const listing = await mkListing({ seller: ghostSeller._id });
    const txn = await mkTxn({ seller: ghostSeller._id, listing });
    await User.deleteOne({ _id: ghostSeller._id });

    const res = await request(app)
      .post(`/api/shipping/label/${txn._id}`)
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(403);
  });

  // ORD5.3 — voiding a label reads the same populated seller, so a deleted
  // seller crashed the buyer's cancel/label screen with a 500.
  test('ORD5.3 voiding a label answers 403, not 500, when the seller account is gone', async () => {
    const ghostSeller = await mkUser('B5 Ghost Seller 2');
    const listing = await mkListing({ seller: ghostSeller._id });
    const txn = await mkTxn({
      seller: ghostSeller._id,
      listing,
      status: 'paid',
      shipping: { trackingNumber: 'TRK-GHOST-1', shipmentId: 'shp_ghost_1', labelCost: 5 },
    });
    await User.deleteOne({ _id: ghostSeller._id });

    const res = await request(app)
      .post(`/api/shipping/void/${txn._id}`)
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(403);
  });

  // ORD5.4 — the carrier webhook is unauthenticated-by-shape: `description`
  // and `location` were stored raw, so a caller could append megabytes of text
  // (or an object cast to "[object Object]") to the buyer's tracking timeline.
  test('ORD5.4 the tracking webhook bounds its free-text timeline fields', async () => {
    const txn = await mkTxn({ status: 'shipped', shipping: { trackingNumber: 'TRK-B5-1' } });

    const longRes = await request(app)
      .post('/api/shipping/tracking-event')
      .set('x-tracking-secret', 'trenddrop-tracking-dev')
      .send({ transactionId: String(txn._id), status: 'in_transit', description: 'x'.repeat(5000) });
    const objectRes = await request(app)
      .post('/api/shipping/tracking-event')
      .set('x-tracking-secret', 'trenddrop-tracking-dev')
      .send({ transactionId: String(txn._id), status: 'in_transit', location: { city: 'X' } });

    expect(longRes.status).toBe(400);
    expect(objectRes.status).toBe(400);
    const stored = await Transaction.findById(txn._id);
    expect(stored.status).toBe('shipped');
  });

  // ORD5.5 — a denied (or still pending) return is not a shipment: the
  // simulator only excluded refunded/completed and happily "delivered" it,
  // which the settlement path could read as a returned parcel.
  test('ORD5.5 mock-deliver refuses a return that was never approved', async () => {
    const txn = await mkTxn({ status: 'delivered' });
    const denied = await mkReturn(txn, { status: 'denied', transaction: txn._id });
    const pending = await mkReturn(
      await mkTxn({ status: 'delivered' }),
      { status: 'pending' },
    );

    const deniedRes = await request(app)
      .post('/api/shipping/mock-deliver')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ returnId: String(denied._id) });
    const pendingRes = await request(app)
      .post('/api/shipping/mock-deliver')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ returnId: String(pending._id) });

    expect(deniedRes.status).toBe(400);
    expect(pendingRes.status).toBe(400);
    expect((await Return.findById(denied._id)).status).toBe('denied');
  });

  // ORD5.6 — the returns picker loaded EVERY purchase a buyer ever made
  // (unbounded find + per-item policy evaluation) and ignored a client limit,
  // so a long-time buyer's returns screen grew without bound.
  test('ORD5.6 the returns picker honours a bounded limit', async () => {
    await mkTxn({ status: 'delivered' });
    await mkTxn({ status: 'delivered' });
    await mkTxn({ status: 'delivered' });

    const res = await request(app)
      .get('/api/returns/eligible?limit=1')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.eligible.length + res.body.ineligible.length).toBe(1);
  });
});

describe('ORD5 · returns centre input and listing hygiene', () => {
  // ORD5.7 — denialReason is free text with no cap anywhere (the model has no
  // maxlength), so a seller could store an unbounded blob the buyer then reads.
  test('ORD5.7 deny rejects an over-long or non-string reason', async () => {
    const txn = await mkTxn({ status: 'delivered' });
    const ret = await mkReturn(txn);

    const longRes = await request(app)
      .put(`/api/returns/${ret._id}/deny`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ reason: 'x'.repeat(5000) });
    const objectRes = await request(app)
      .put(`/api/returns/${ret._id}/deny`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ reason: { note: 'nope' } });

    expect(longRes.status).toBe(400);
    expect(objectRes.status).toBe(400);
    expect((await Return.findById(ret._id)).status).toBe('pending');
  });

  // ORD5.8 — a buyer who ships a return without any tracking number (no
  // platform label, no carrier number) left an untraceable parcel; the route
  // accepted it and the seller could never prove it arrived.
  test('ORD5.8 shipping a return requires a tracking number when there is no prepaid label', async () => {
    const txn = await mkTxn({ status: 'return_accepted' });
    const ret = await mkReturn(txn, { status: 'approved' });

    const res = await request(app)
      .put(`/api/returns/${ret._id}/ship`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({});

    expect(res.status).toBe(400);
    expect((await Return.findById(ret._id)).status).toBe('approved');
  });

  // ORD5.9 — GET /api/returns loaded every return a long-lived seller ever had
  // (unbounded populate). A client-supplied limit was ignored.
  test('ORD5.9 the returns list honours a bounded limit', async () => {
    const txns = await Promise.all([
      mkTxn({ status: 'delivered' }),
      mkTxn({ status: 'delivered' }),
      mkTxn({ status: 'delivered' }),
    ]);
    for (const t of txns) await mkReturn(t, { status: 'pending' });

    const res = await request(app)
      .get('/api/returns?limit=1')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });
});

describe('ORD5 · order lifecycle hostile input', () => {
  // ORD5.10 — the order-level return shipment endpoint stored whatever string
  // arrived (unbounded, control characters, or a non-string cast), unlike the
  // sibling Returns Center endpoint which validates the same field.
  test('ORD5.10 return-shipped rejects an over-long tracking number', async () => {
    const txn = await mkTxn({ status: 'return_accepted' });

    const res = await request(app)
      .post(`/api/orders/${txn._id}/return-shipped`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ trackingNumber: 'A'.repeat(500) });

    expect(res.status).toBe(400);
    expect((await Transaction.findById(txn._id)).status).toBe('return_accepted');
  });

  // ORD5.11 — reject-return stored an arbitrary `evidence` (a string, an
  // object, a megabyte array) and an unbounded reason as the inspection proof.
  test('ORD5.11 reject-return rejects malformed evidence and an over-long reason', async () => {
    const txn = await mkTxn({ status: 'return_requested' });

    const evidenceRes = await request(app)
      .post(`/api/orders/${txn._id}/reject-return`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ reason: 'damaged', evidence: 'not-an-array' });
    const reasonRes = await request(app)
      .post(`/api/orders/${txn._id}/reject-return`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ reason: 'x'.repeat(5000) });

    expect(evidenceRes.status).toBe(400);
    expect(reasonRes.status).toBe(400);
  });

  // ORD5.12 — a dispute only checked `!reason`, so an object/array reason was
  // cast to text and an arbitrary evidence payload was stored on the order.
  test('ORD5.12 a dispute requires a string reason and a string evidence list', async () => {
    const txn = await mkTxn({ status: 'delivered' });

    const reasonRes = await request(app)
      .post(`/api/orders/${txn._id}/dispute`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ reason: { text: 'broken' } });
    const evidenceRes = await request(app)
      .post(`/api/orders/${txn._id}/dispute`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ reason: 'Item arrived broken', evidence: 'photo.jpg' });

    expect(reasonRes.status).toBe(400);
    expect(evidenceRes.status).toBe(400);
    expect((await Transaction.findById(txn._id)).status).toBe('delivered');
  });
});

describe('ORD5 · insurance admin queue', () => {
  // ORD5.13 — `status=all` queried `{}`, so the claim queue listed every
  // policy ever sold — including policies nobody claimed — as a claim.
  test('ORD5.13 the claims queue with status=all only lists filed claims', async () => {
    const claimedTxn = await mkTxn({ status: 'paid' });
    const quietTxn = await mkTxn({ status: 'paid' });
    const base = {
      seller: seller._id,
      itemValue: 100,
      premium: 2,
      currency: 'USD',
      coverageType: 'standard',
      coverageLimit: 500,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    };
    await ShippingInsurance.create({
      ...base,
      transaction: claimedTxn._id,
      status: 'claimed',
      claim: { status: 'pending', filedAt: new Date(), reason: 'lost', evidence: [] },
    });
    await ShippingInsurance.create({ ...base, transaction: quietTxn._id, status: 'active' });

    const res = await request(app)
      .get('/api/shipping-insurance/admin/claims?status=all')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    const ids = res.body.claims.map((c) => String(c.transaction && c.transaction._id ? c.transaction._id : c.transaction));
    expect(ids).toContain(String(claimedTxn._id));
    expect(ids).not.toContain(String(quietTxn._id));
  });
});
