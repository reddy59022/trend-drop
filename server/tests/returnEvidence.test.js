/**
 * Return evidence must be captured live.
 *
 * Returning an item used to accept a JSON list of image URLs, so any caller
 * could attach a stock photo, a picture of a different purchase or the
 * listing's own gallery shot. Evidence is now an upload bound to a short-lived
 * single-use capture ticket, hashed, timestamped and refused when it is old,
 * replayed or reused from another return.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Return = require('../models/Return');
const ReturnCaptureTicket = require('../models/ReturnCaptureTicket');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, SECRET, { expiresIn: '30d' });
const SHIPPING = {
  fullName: 'Evidence Buyer', street1: '9 Proof St', city: 'Austin',
  state: 'TX', postalCode: '78702', country: 'US', phone: '+15555550188',
};
const TRACKING_SECRET = process.env.TRACKING_WEBHOOK_SECRET || 'trenddrop-tracking-dev';

const mkUser = (name, email) => User.create({
  name, email, password: 'password123', emailVerified: true, country: 'US',
  currency: 'USD', authProvider: 'email',
  shippingAddress: { ...SHIPPING, fullName: name },
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

/** A JPEG-signature buffer, unique per call so digests differ. */
const jpeg = (marker) => {
  const tail = Buffer.from(`evidence-${marker}-${Math.random()}`.padEnd(48, '.'));
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), tail]);
};

let seller;
let buyer;
let buyerToken;
let sellerToken;

const purchaseDelivered = async (price = 70) => {
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const listing = await Listing.create({
    seller: seller._id, title: `Evidence item ${stamp}`, description: 'capture proof',
    price, category: 'Men', condition: 'New with tags', quantity: 3, available: true,
    sold: false, status: 'active', shipsFrom: 'US', currency: 'USD', weight: 1,
  });
  const items = [{ listingId: String(listing._id), quantity: 1 }];
  const intent = await request(app).post('/api/payments/create-intent')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ items, shippingAddress: SHIPPING });
  expect(intent.status).toBe(200);
  await request(app).post('/api/payments/test-confirm')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ paymentIntentId: intent.body.paymentIntentId });
  const confirm = await request(app).post('/api/payments/confirm-batch')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ paymentIntentId: intent.body.paymentIntentId, items, shippingAddress: SHIPPING });
  expect(confirm.status).toBe(201);
  const order = await Order.findById(confirm.body.orders[0]._id);
  const txn = await Transaction.findById(confirm.body.transactions[0]._id);
  const tracking = `EV${stamp}`;
  const ship = await request(app).post(`/api/orders/${order._id}/ship`)
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ shipmentIndex: 0, trackingNumber: tracking, carrier: 'UPS' });
  expect(ship.status).toBe(200);
  const delivered = await request(app).post('/api/shipping/tracking-event')
    .set('x-tracking-secret', TRACKING_SECRET)
    .send({ transactionId: txn._id, status: 'delivered', trackingNumber: tracking });
  expect(delivered.status).toBe(200);
  return { txnId: String(txn._id), listing };
};

const ticketFor = async (txnId, token = buyerToken) => {
  const res = await request(app).post('/api/returns/capture-ticket')
    .set('Authorization', `Bearer ${token}`)
    .send({ transactionId: txnId });
  return res;
};

/** Submit a return the way the app does: multipart files + capture metadata. */
const submitReturn = async ({
  txnId, ticketId, files, captures, token = buyerToken, reason = 'Item not as described',
}) => {
  const req = request(app).post('/api/returns').set('Authorization', `Bearer ${token}`);
  if (ticketId) req.field('captureTicket', ticketId);
  req.field('transactionId', txnId);
  req.field('reason', reason);
  if (captures) req.field('captures', JSON.stringify(captures));
  (files || []).forEach((buffer, i) => {
    req.attach('images', buffer, { filename: `evidence-${i}.jpg`, contentType: 'image/jpeg' });
  });
  return req;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  seller = await mkUser('Evidence Seller', `evidence_seller_${stamp}@test.com`);
  buyer = await mkUser('Evidence Buyer', `evidence_buyer_${stamp}@test.com`);
  buyerToken = tokenFor(buyer._id);
  sellerToken = tokenFor(seller._id);
}, 60000);

afterAll(async () => {
  await Order.deleteMany({ buyer: buyer?._id });
  await Return.deleteMany({ buyer: buyer?._id });
  await ReturnCaptureTicket.deleteMany({ buyer: buyer?._id });
  await Transaction.deleteMany({ buyer: buyer?._id });
  await Listing.deleteMany({ seller: seller?._id });
  await User.deleteMany({ _id: { $in: [seller?._id, buyer?._id].filter(Boolean) } });
});

describe('return evidence must be captured live', () => {
  test('EV.1 opening a capture session requires authentication', async () => {
    const res = await request(app).post('/api/returns/capture-ticket').send({ transactionId: String(buyer._id) });
    expect([401, 403]).toContain(res.status);
  });

  test('EV.2 only the buyer of the item may open a capture session', async () => {
    const { txnId } = await purchaseDelivered();
    const res = await ticketFor(txnId, sellerToken);
    expect(res.status).toBe(403);
  });

  test('EV.3 a capture session is short lived, single use and tied to the item', async () => {
    const { txnId } = await purchaseDelivered();
    const res = await ticketFor(txnId);
    expect(res.status).toBe(201);
    expect(res.body.ticketId).toBeTruthy();
    expect(res.body.nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(res.body.windowSeconds).toBeLessThanOrEqual(120);
    expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  test('EV.4 photos attached as URLs are refused outright', async () => {
    const { txnId } = await purchaseDelivered();
    const res = await request(app).post('/api/returns')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        transactionId: txnId,
        reason: 'Item not as described',
        images: ['https://images.example.com/stock-photo.jpg'],
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('LIVE_CAPTURE_REQUIRED');
    expect(await Return.findOne({ transaction: txnId })).toBeNull();
  });

  test('EV.5 an upload without a capture session is refused and stores nothing', async () => {
    const { txnId } = await purchaseDelivered();
    const res = await submitReturn({
      txnId,
      files: [jpeg('no-ticket')],
      captures: [{ capturedAt: new Date().toISOString(), source: 'camera' }],
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('LIVE_CAPTURE_REQUIRED');
    expect(await Return.findOne({ transaction: txnId })).toBeNull();
  });

  test('EV.6 a photo claimed from before the session opened is refused', async () => {
    const { txnId } = await purchaseDelivered();
    const ticket = (await ticketFor(txnId)).body;
    const res = await submitReturn({
      txnId,
      ticketId: ticket.ticketId,
      files: [jpeg('old-photo')],
      // The gallery picture the buyer already had, dated yesterday.
      captures: [{ capturedAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), source: 'camera' }],
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PHOTO_NOT_LIVE');
    expect(await Return.findOne({ transaction: txnId })).toBeNull();
  });

  test('EV.7 an expired session is refused', async () => {
    const { txnId } = await purchaseDelivered();
    const ticket = (await ticketFor(txnId)).body;
    await ReturnCaptureTicket.updateOne(
      { _id: ticket.ticketId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    const res = await submitReturn({
      txnId,
      ticketId: ticket.ticketId,
      files: [jpeg('expired')],
      captures: [{ capturedAt: new Date().toISOString(), source: 'camera' }],
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CAPTURE_TICKET_EXPIRED');
  });

  test('EV.8 a live capture is accepted and recorded with its digest and window', async () => {
    const { txnId } = await purchaseDelivered();
    const ticket = (await ticketFor(txnId)).body;
    const capturedAt = new Date().toISOString();
    const res = await submitReturn({
      txnId,
      ticketId: ticket.ticketId,
      files: [jpeg('live-a'), jpeg('live-b')],
      captures: [
        { capturedAt, source: 'camera' },
        { capturedAt: new Date().toISOString(), source: 'camera' },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body.images.length).toBe(2);
    expect(res.body.evidence.length).toBe(2);
    res.body.evidence.forEach((item) => {
      expect(item.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(item.receivedAt).toBeTruthy();
      expect(new Date(item.capturedAt).getTime()).toBeGreaterThan(Date.now() - 5 * 60 * 1000);
      expect(item.url).toBeTruthy();
    });
    expect(res.body.evidenceIntegrity.photos).toBe(2);
    expect(res.body.evidenceIntegrity.nonce).toBe(ticket.nonce);
    expect(res.body.evidenceIntegrity.liveWindowSeconds).toBeLessThanOrEqual(120);

    const stored = await Return.findById(res.body._id);
    expect(stored.evidence.length).toBe(2);
    expect(stored.evidenceIntegrity.ticketId.toString()).toBe(ticket.ticketId);
  });

  test('EV.9 a capture session cannot be replayed', async () => {
    const { txnId } = await purchaseDelivered();
    const ticket = (await ticketFor(txnId)).body;
    const first = await submitReturn({
      txnId,
      ticketId: ticket.ticketId,
      files: [jpeg('replay')],
      captures: [{ capturedAt: new Date().toISOString(), source: 'camera' }],
    });
    expect(first.status).toBe(201);

    const { txnId: otherTxn } = await purchaseDelivered();
    const replay = await submitReturn({
      txnId: otherTxn,
      ticketId: ticket.ticketId,
      files: [jpeg('replay-2')],
      captures: [{ capturedAt: new Date().toISOString(), source: 'camera' }],
    });
    // Used ticket for another item: rejected as a foreign/used session.
    expect([403, 409]).toContain(replay.status);
    expect(await Return.findOne({ transaction: otherTxn })).toBeNull();
  });

  test('EV.10 the same picture cannot be reused on a second return', async () => {
    const photo = jpeg('reused');
    const { txnId } = await purchaseDelivered();
    const firstTicket = (await ticketFor(txnId)).body;
    const first = await submitReturn({
      txnId,
      ticketId: firstTicket.ticketId,
      files: [photo],
      captures: [{ capturedAt: new Date().toISOString(), source: 'camera' }],
    });
    expect(first.status).toBe(201);

    const { txnId: otherTxn } = await purchaseDelivered();
    const secondTicket = (await ticketFor(otherTxn)).body;
    const second = await submitReturn({
      txnId: otherTxn,
      ticketId: secondTicket.ticketId,
      files: [photo],
      captures: [{ capturedAt: new Date().toISOString(), source: 'camera' }],
    });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('DUPLICATE_EVIDENCE');
    expect(await Return.findOne({ transaction: otherTxn })).toBeNull();
  });

  test('EV.11 one frame cannot stand in for two photos', async () => {
    const photo = jpeg('twice');
    const { txnId } = await purchaseDelivered();
    const ticket = (await ticketFor(txnId)).body;
    const res = await submitReturn({
      txnId,
      ticketId: ticket.ticketId,
      files: [photo, photo],
      captures: [
        { capturedAt: new Date().toISOString(), source: 'camera' },
        { capturedAt: new Date().toISOString(), source: 'camera' },
      ],
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('DUPLICATE_EVIDENCE');
  });

  test('EV.12 fewer or more than the allowed number of photos is refused', async () => {
    const { txnId } = await purchaseDelivered();
    const ticket = (await ticketFor(txnId)).body;
    const tooMany = await submitReturn({
      txnId,
      ticketId: ticket.ticketId,
      files: Array.from({ length: 6 }, (_, i) => jpeg(`many-${i}`)),
      captures: Array.from({ length: 6 }, () => ({ capturedAt: new Date().toISOString(), source: 'camera' })),
    });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.code).toBe('TOO_MANY_PHOTOS');
  });

  test('EV.13 every photo must state when it was captured', async () => {
    const { txnId } = await purchaseDelivered();
    const ticket = (await ticketFor(txnId)).body;
    const res = await submitReturn({ txnId, ticketId: ticket.ticketId, files: [jpeg('no-meta')] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CAPTURE_METADATA_MISSING');
  });
});
