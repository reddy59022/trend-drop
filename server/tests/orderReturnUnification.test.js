/**
 * The per-transaction return endpoints must follow the same enterprise policy
 * as the Returns Center: the 3-day platform window (14 in the EU/EEA/UK), a
 * delivered item only, a real Return document, a prepaid label bought before
 * the buyer is told to ship, and the postage charged to the responsible party.
 *
 * Before this suite the order-level endpoint allowed a 5-day window, created no
 * Return document (so no label and no audit trail) and "accepted" a return
 * without buying any postage.
 */
const request = require('supertest');
const { requestOrderReturnWithEvidence, openCaptureTicket, jpeg } = require('../test-support/returnEvidenceTestKit');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Return = require('../models/Return');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, SECRET, { expiresIn: '30d' });
const SHIPPING = {
  fullName: 'Unify Buyer', street1: '4 Policy Rd', city: 'Austin',
  state: 'TX', postalCode: '78702', country: 'US', phone: '+15555550124',
};
const TRACKING_SECRET = process.env.TRACKING_WEBHOOK_SECRET || 'trenddrop-tracking-dev';
const DAY = 24 * 60 * 60 * 1000;

const mkUser = (name, email) => User.create({
  name, email, password: 'password123', emailVerified: true, country: 'US',
  currency: 'USD', authProvider: 'email',
  shippingAddress: { ...SHIPPING, fullName: name },
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

const mkListing = (seller, title, price) => Listing.create({
  seller: seller._id, title, description: 'order return unification', price,
  category: 'Men', condition: 'New with tags', quantity: 3, available: true,
  sold: false, status: 'active', shipsFrom: 'US', currency: 'USD', weight: 1,
});

let seller;
let buyer;
let buyerToken;
let sellerToken;

/** Buy one listing, ship it and have the carrier record the delivery. */
const purchaseDelivered = async (price, deliveredDaysAgo = 0) => {
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const listing = await mkListing(seller, `Unify item ${stamp}`, price);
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

  const tracking = `UNIFY${stamp}`;
  const ship = await request(app).post(`/api/orders/${order._id}/ship`)
    .set('Authorization', `Bearer ${sellerToken}`)
    .send({ shipmentIndex: 0, trackingNumber: tracking, carrier: 'UPS' });
  expect(ship.status).toBe(200);
  const delivered = await request(app).post('/api/shipping/tracking-event')
    .set('x-tracking-secret', TRACKING_SECRET)
    .send({ transactionId: txn._id, status: 'delivered', trackingNumber: tracking });
  expect(delivered.status).toBe(200);

  if (deliveredDaysAgo > 0) {
    // Only the carrier timestamp matters to the policy; the transaction keeps
    // the delivery proof a real scan would leave behind.
    await Transaction.updateOne(
      { _id: txn._id },
      { $set: { 'shipping.actualDelivery': new Date(Date.now() - deliveredDaysAgo * DAY) } },
    );
  }
  return { listing, order, txnId: String(txn._id), orderId: String(order._id) };
};

beforeAll(async () => {
  process.env.MOCK_LABEL_COST_CENTS = '595';
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  seller = await mkUser('Unify Seller', `unify_seller_${stamp}@test.com`);
  buyer = await mkUser('Unify Buyer', `unify_buyer_${stamp}@test.com`);
  buyerToken = tokenFor(buyer._id);
  sellerToken = tokenFor(seller._id);
}, 60000);

afterAll(async () => {
  delete process.env.MOCK_LABEL_COST_CENTS;
  await Order.deleteMany({ buyer: buyer?._id });
  await Return.deleteMany({ buyer: buyer?._id });
  await Transaction.deleteMany({ buyer: buyer?._id });
  await Listing.deleteMany({ seller: seller?._id });
  await User.deleteMany({ _id: { $in: [seller?._id, buyer?._id].filter(Boolean) } });
});

describe('order-level return endpoints follow the enterprise policy', () => {
  test('OU.1 a request after the 3-day window is refused, not measured from purchase', async () => {
    const { txnId } = await purchaseDelivered(50, 4);
    const res = await requestOrderReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: txnId,
        reason: 'Changed mind',
        condition: 'Good',
      });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/3 days/i);
    expect(res.body.code).toBe('window_closed');
    expect(await Return.findOne({ transaction: txnId })).toBeNull();
  });

  test('OU.2 a request inside the window records one Return document linked to the order', async () => {
    const { txnId, orderId } = await purchaseDelivered(55, 1);
    const res = await requestOrderReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: txnId,
        reason: 'Item not as described',
        condition: 'Good',
      });
    expect(res.status).toBe(200);
    expect(res.body.transaction.status).toBe('return_requested');

    const created = await Return.findOne({ transaction: txnId });
    expect(created).toBeTruthy();
    expect(String(created.order)).toBe(String(orderId));
    expect(created.status).toBe('pending');
    expect(created.returnShippingResponsibility).toBe('seller');
    expect(created.refundAmount).toBeGreaterThan(0);
    expect(created.returnWindow).toBeTruthy();
    // Evidence is the frames captured for this request, each with its digest.
    expect(created.images.length).toBe(1);
    expect(created.images[0]).toMatch(/listing-image/);
    expect(created.evidence.length).toBe(1);
    expect(created.evidence[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(created.evidenceIntegrity.photos).toBe(1);
  });

  test('OU.3 the Returns Center sees the order-level request instead of offering it twice', async () => {
    const { txnId } = await purchaseDelivered(58, 1);
    const created = await requestOrderReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: txnId,
        reason: 'Changed mind',
      });
    expect(created.status).toBe(200);

    const list = await request(app).get('/api/returns/eligible')
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(list.status).toBe(200);
    const row = (list.body.ineligible || []).find((item) => String(item.transactionId) === String(txnId));
    expect(row).toBeTruthy();
    expect(row.code).toBe('already_requested');

    const again = await requestOrderReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: txnId,
        reason: 'Changed mind',
      });
    expect(again.status).toBe(400);
    expect(again.body.message).toMatch(/already/i);
  });

  test('OU.4 accept-return buys the prepaid label and charges the seller', async () => {
    const { txnId } = await purchaseDelivered(62, 1);
    const created = await requestOrderReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: txnId,
        reason: 'Defective',
      });
    expect(created.status).toBe(200);

    const accepted = await request(app).post(`/api/orders/${txnId}/accept-return`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({});
    expect(accepted.status).toBe(200);
    expect(accepted.body.transaction.status).toBe('return_accepted');

    const returnRequest = await Return.findOne({ transaction: txnId });
    expect(returnRequest.status).toBe('approved');
    expect(returnRequest.returnTrackingNumber).toBeTruthy();
    expect(returnRequest.labelCarrier).toBeTruthy();
    expect(Number(returnRequest.labelCost)).toBe(5.95);
    expect(Number(returnRequest.postageChargedToSeller)).toBeGreaterThanOrEqual(5.95);

    const buyerView = await request(app).get(`/api/returns/${returnRequest._id}`)
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(buyerView.body.returnLabel).toBeTruthy();
  });

  test('OU.5 the buyer ships and the seller is refunded through the Returns Center', async () => {
    const { txnId } = await purchaseDelivered(64, 1);
    await requestOrderReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: txnId,
        reason: 'Item damaged in shipping',
      });
    await request(app).post(`/api/orders/${txnId}/accept-return`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({});
    const returnRequest = await Return.findOne({ transaction: txnId });

    const shipped = await request(app).put(`/api/returns/${returnRequest._id}/ship`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ trackingNumber: `UNIFY-RET-${Date.now()}` });
    expect(shipped.status).toBe(200);
    // The item itself is in transit, which is the state the order page's seller
    // card and the refund path both require.
    const inTransit = await Transaction.findById(txnId);
    expect(inTransit.status).toBe('return_in_transit');

    const received = await request(app).put(`/api/returns/${returnRequest._id}/receive`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ inspectionNotes: 'Damaged on arrival' });
    expect(received.status).toBe(200);
    expect(received.body.status).toBe('refunded');
    expect(received.body.providerRefundAmount).toBe(Math.round(Number(received.body.refundAmount) * 100));

    const txn = await Transaction.findById(txnId);
    expect(txn.status).toBe('refunded');

    // A second accept cannot buy a second label.
    const again = await request(app).post(`/api/orders/${txnId}/accept-return`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({});
    expect(again.status).toBe(400);
  });
});

describe('legacy free-text reasons stay inside the policy', () => {
  test('OU.6 a free-text reason is classified and still recorded verbatim', async () => {
    const { txnId } = await purchaseDelivered(57, 1);
    const res = await requestOrderReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: txnId,
        reason: 'Not as described in the photos',
        condition: 'Good',
      });
    expect(res.status).toBe(200);

    const created = await Return.findOne({ transaction: txnId });
    expect(created.reason).toBe('Item not as described');
    expect(created.description).toBe('Not as described in the photos');
    expect(created.returnShippingResponsibility).toBe('seller');
  });

  test('OU.7 an unrecognised reason is recorded as Other for support review', async () => {
    const { txnId } = await purchaseDelivered(58, 1);
    const res = await requestOrderReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: txnId,
        reason: 'Something odd happened',
        condition: 'Good',
      });
    expect(res.status).toBe(200);

    const created = await Return.findOne({ transaction: txnId });
    expect(created.reason).toBe('Other');
    expect(created.description).toBe('Something odd happened');
  });
});

describe('the legacy refund path settles the recorded return too', () => {
  test('OU.8 order-page shipping and refund leave the return refunded', async () => {
    const { txnId } = await purchaseDelivered(61, 1);
    await requestOrderReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: txnId,
        reason: 'Defective',
      });
    await request(app).post(`/api/orders/${txnId}/accept-return`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({});

    // The order page's own buttons (legacy endpoints) must drive the same
    // record the Returns Center reads.
    const shipped = await request(app).post(`/api/orders/${txnId}/return-shipped`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ trackingNumber: `UNIFY-LEGACY-${Date.now()}` });
    expect(shipped.status).toBe(200);
    const afterShip = await Return.findOne({ transaction: txnId });
    expect(afterShip.status).toBe('shipped');

    const processed = await request(app).post(`/api/orders/${txnId}/process-return`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ condition: 'Good', inspectionNotes: 'Checked' });
    expect(processed.status).toBe(200);

    const settled = await Return.findById(afterShip._id);
    expect(settled.status).toBe('refunded');
    expect(settled.refundAmount).toBe(processed.body.refundAmount);
    const txn = await Transaction.findById(txnId);
    expect(txn.status).toBe('refunded');
  });
});

describe('the order-level endpoint requires the same live capture session', () => {
  const postJson = (txnId, body) => request(app)
    .post(`/api/orders/${txnId}/request-return`)
    .set('Authorization', `Bearer ${buyerToken}`)
    .send(body);

  test('OU.9 a request with only image URLs is refused and records nothing', async () => {
    const { txnId } = await purchaseDelivered(64, 1);
    const res = await postJson(txnId, {
      reason: 'Item not as described',
      condition: 'Good',
      evidence: ['https://images.example.com/someone-elses-photo.jpg'],
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('LIVE_CAPTURE_REQUIRED');
    expect(res.body.message).toMatch(/capture/i);
    expect(await Return.findOne({ transaction: txnId })).toBeNull();
    const txn = await Transaction.findById(txnId);
    expect(txn.status).not.toBe('return_requested');
  });

  test('OU.10 an upload without a capture session is refused', async () => {
    const { txnId } = await purchaseDelivered(65, 1);
    const res = await request(app)
      .post(`/api/orders/${txnId}/request-return`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .field('reason', 'Defective')
      .attach('images', jpeg('no-session'), { filename: 'e.jpg', contentType: 'image/jpeg' })
      .field('captures', JSON.stringify([{ capturedAt: new Date().toISOString(), source: 'camera' }]));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('LIVE_CAPTURE_REQUIRED');
    expect(await Return.findOne({ transaction: txnId })).toBeNull();
  });

  test('OU.11 a photo from outside the session is refused', async () => {
    const { txnId } = await purchaseDelivered(66, 1);
    const ticket = await openCaptureTicket(app, buyerToken, txnId);
    expect(ticket.status).toBe(201);
    const res = await request(app)
      .post(`/api/orders/${txnId}/request-return`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .field('reason', 'Defective')
      .field('captureTicket', ticket.body.ticketId)
      .attach('images', jpeg('old-gallery'), { filename: 'e.jpg', contentType: 'image/jpeg' })
      .field('captures', JSON.stringify([
        { capturedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(), source: 'camera' },
      ]));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PHOTO_NOT_LIVE');
    expect(await Return.findOne({ transaction: txnId })).toBeNull();
  });

  test('OU.12 the session cannot be replayed on another item', async () => {
    const first = await purchaseDelivered(67, 1);
    const ticket = await openCaptureTicket(app, buyerToken, first.txnId);
    expect(ticket.status).toBe(201);
    const bytes = jpeg('replay-order');
    const live = await request(app)
      .post(`/api/orders/${first.txnId}/request-return`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .field('reason', 'Defective')
      .field('captureTicket', ticket.body.ticketId)
      .attach('images', bytes, { filename: 'e.jpg', contentType: 'image/jpeg' })
      .field('captures', JSON.stringify([{ capturedAt: new Date().toISOString(), source: 'camera' }]));
    expect(live.status).toBe(200);

    const second = await purchaseDelivered(68, 1);
    const replay = await request(app)
      .post(`/api/orders/${second.txnId}/request-return`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .field('reason', 'Defective')
      .field('captureTicket', ticket.body.ticketId)
      .attach('images', jpeg('replay-order-2'), { filename: 'e.jpg', contentType: 'image/jpeg' })
      .field('captures', JSON.stringify([{ capturedAt: new Date().toISOString(), source: 'camera' }]));
    expect([403, 409]).toContain(replay.status);
    expect(await Return.findOne({ transaction: second.txnId })).toBeNull();
  });
});
