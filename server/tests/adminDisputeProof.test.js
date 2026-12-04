// Support's dispute view: the disputed order plus the live capture proof of
// the return behind it. Support must see per-photo capture time and whether a
// photo came from a capture session, and nobody else may read the endpoint.
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Return = require('../models/Return');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, JWT_SECRET, { expiresIn: '1h' });

const RUN = `adminDispute_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

let adminToken, buyerToken, sellerToken;
let adminId, buyerId, sellerId, listingId;
let disputedTxnId, plainTxnId, legacyTxnId;
let returnId, legacyReturnId;

const capturedAt = new Date('2026-12-01T09:15:00.000Z');
const capturedLater = new Date('2026-12-01T09:16:20.000Z');
const sha = (char) => char.repeat(64);

const makeTransaction = async ({ status = 'disputed', dispute = null }) => {
  const txn = await Transaction.create({
    listing: listingId,
    buyer: buyerId,
    seller: sellerId,
    quantity: 1,
    itemPrice: 80,
    currency: 'USD',
    status,
    paymentBreakdown: {
      subtotal: 80,
      shippingCost: 5,
      buyerProtectionFee: 4,
      tax: 0,
      totalPaid: 89,
      sellerEarnings: 71,
    },
    ...(dispute ? { dispute } : {}),
  });
  return txn;
};

beforeAll(async () => {
  const [admin, buyer, seller] = await Promise.all([
    User.create({
      name: 'Support Admin', email: `${RUN}admin@test.com`, password: 'password123',
      emailVerified: true, role: 'admin', authProvider: 'email', country: 'US', currency: 'USD',
    }),
    User.create({
      name: 'Dispute Buyer', email: `${RUN}buyer@test.com`, password: 'password123',
      emailVerified: true, authProvider: 'email', country: 'US', currency: 'USD',
      shippingAddress: { fullName: 'Buyer', street1: '1 St', city: 'City', state: 'CA', postalCode: '90210', country: 'US' },
    }),
    User.create({
      name: 'Dispute Seller', email: `${RUN}seller@test.com`, password: 'password123',
      emailVerified: true, authProvider: 'email', country: 'US', currency: 'USD',
      shippingAddress: { fullName: 'Seller', street1: '2 St', city: 'City', state: 'CA', postalCode: '90210', country: 'US' },
    }),
  ]);
  adminId = admin._id; buyerId = buyer._id; sellerId = seller._id;
  adminToken = tokenFor(adminId);
  buyerToken = tokenFor(buyerId);
  sellerToken = tokenFor(sellerId);

  const listing = await Listing.create({
    seller: sellerId, title: 'Disputed Wool Coat', description: 'Coat', price: 80,
    category: 'Women', condition: 'Good', available: true, quantity: 3,
    shipsFrom: 'US', weight: 1,
  });
  listingId = listing._id;

  const disputed = await makeTransaction({
    dispute: {
      reason: 'Item not as described',
      filedBy: buyerId,
      filedAt: new Date('2026-12-02T10:00:00.000Z'),
      responseDeadline: new Date('2026-12-04T10:00:00.000Z'),
    },
  });
  disputedTxnId = disputed._id;

  const created = await Return.create({
    transaction: disputedTxnId,
    buyer: buyerId,
    seller: sellerId,
    listing: listingId,
    reason: 'Item not as described',
    description: 'Coat arrived with a stain on the sleeve',
    status: 'disputed',
    images: ['https://cdn.test/coat-1.jpg', 'https://cdn.test/coat-2.jpg'],
    evidence: [
      { url: 'https://cdn.test/coat-1.jpg', sha256: sha('a'), capturedAt, receivedAt: capturedAt, source: 'camera' },
      { url: 'https://cdn.test/coat-2.jpg', sha256: sha('b'), capturedAt: capturedLater, receivedAt: capturedLater, source: 'camera-fallback' },
    ],
    evidenceIntegrity: {
      nonce: 'nonce-1', photos: 2, firstCapturedAt: capturedAt,
      lastCapturedAt: capturedLater, liveWindowSeconds: 120,
    },
  });
  returnId = created._id;

  // A disputed order with no return document at all.
  plainTxnId = (await makeTransaction({
    dispute: { reason: 'Package never arrived', filedBy: buyerId, filedAt: new Date() },
  }))._id;

  // A disputed order whose return predates live capture: photos but no proof.
  const legacyTxn = await makeTransaction({
    dispute: { reason: 'Wrong item received', filedBy: buyerId, filedAt: new Date() },
  });
  legacyTxnId = legacyTxn._id;
  const legacyReturn = await Return.create({
    transaction: legacyTxnId, buyer: buyerId, seller: sellerId, listing: listingId,
    reason: 'Wrong item received', status: 'disputed',
    images: ['https://cdn.test/legacy.jpg'],
  });
  legacyReturnId = legacyReturn._id;
});

afterAll(async () => {
  await Return.deleteMany({ _id: { $in: [returnId, legacyReturnId] } });
  await Transaction.deleteMany({ buyer: buyerId });
  await Listing.deleteMany({ _id: listingId });
  await User.deleteMany({ _id: { $in: [adminId, buyerId, sellerId] } });
});

describe('GET /api/admin/disputes/:transactionId', () => {
  test('ADP.1 support sees the dispute and every photo capture time and source', async () => {
    const res = await request(app)
      .get(`/api/admin/disputes/${disputedTxnId}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.transaction.status).toBe('disputed');
    expect(res.body.transaction.dispute.reason).toBe('Item not as described');
    expect(res.body.transaction.buyer.name).toBe('Dispute Buyer');
    expect(res.body.transaction.seller.name).toBe('Dispute Seller');

    expect(res.body.return).toBeTruthy();
    expect(res.body.return.reason).toBe('Item not as described');
    expect(res.body.return.description).toMatch(/stain on the sleeve/);
    expect(res.body.return.evidence).toHaveLength(2);
    expect(new Date(res.body.return.evidence[0].capturedAt).toISOString()).toBe(capturedAt.toISOString());
    expect(new Date(res.body.return.evidence[1].capturedAt).toISOString()).toBe(capturedLater.toISOString());
    expect(res.body.return.evidence.map((e) => e.source)).toEqual(['camera', 'camera-fallback']);
    expect(res.body.return.evidence.map((e) => e.sha256)).toEqual([sha('a'), sha('b')]);
    expect(res.body.return.evidenceIntegrity.photos).toBe(2);
    expect(res.body.return.evidenceIntegrity.liveWindowSeconds).toBe(120);
  });

  test('ADP.2 a disputed order with no return returns no proof and no crash', async () => {
    const res = await request(app)
      .get(`/api/admin/disputes/${plainTxnId}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.return).toBeNull();
    expect(res.body.transaction.dispute.reason).toBe('Package never arrived');
  });

  test('ADP.3 a return filed before live capture keeps its photos and shows no evidence', async () => {
    const res = await request(app)
      .get(`/api/admin/disputes/${legacyTxnId}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.return.images).toEqual(['https://cdn.test/legacy.jpg']);
    expect(res.body.return.evidence).toEqual([]);
    expect(res.body.return.evidenceIntegrity.photos).toBe(0);
  });

  test('ADP.4 a buyer cannot read the dispute view', async () => {
    const res = await request(app)
      .get(`/api/admin/disputes/${disputedTxnId}`)
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(res.status).toBe(403);
  });

  test('ADP.5 a seller cannot read the dispute view', async () => {
    const res = await request(app)
      .get(`/api/admin/disputes/${disputedTxnId}`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(403);
  });

  test('ADP.6 unauthenticated request is rejected', async () => {
    const res = await request(app).get(`/api/admin/disputes/${disputedTxnId}`);
    expect(res.status).toBe(401);
  });

  test('ADP.7 unknown order is 404 and a malformed id is 400', async () => {
    const missing = await request(app)
      .get(`/api/admin/disputes/${new mongoose.Types.ObjectId()}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(missing.status).toBe(404);

    const malformed = await request(app)
      .get('/api/admin/disputes/not-an-id')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(malformed.status).toBe(400);
  });
});
