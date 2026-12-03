/**
 * Returns Center eligibility (enterprise standard).
 *
 * The picker used to be built from a bare Transaction query, so a consolidated
 * multi-seller order only surfaced when every item happened to carry a carrier
 * delivery timestamp, and an item bought a week ago but delivered yesterday was
 * dropped because the window was measured from `createdAt`. These tests pin the
 * item-level contract: each delivered order item is offered on its own, with its
 * seller, delivery evidence, destination window and a reason when it cannot be
 * returned.
 */
const request = require('supertest');
const { createReturnWithEvidence } = require('../test-support/returnEvidenceTestKit');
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
  fullName: 'Eligibility Buyer', street1: '1 Return Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550123',
};
const TRACKING_SECRET = process.env.TRACKING_WEBHOOK_SECRET || 'trenddrop-tracking-dev';
const DAY = 24 * 60 * 60 * 1000;

let sellerA;
let sellerB;
let buyer;
let buyerToken;
let listingA;
let listingB;
let order;
let txnA;
let txnB;

const mkUser = (name, email, extra = {}) => User.create({
  name, email, password: 'password123', emailVerified: true, country: 'US',
  currency: 'USD', authProvider: 'email',
  shippingAddress: { ...SHIPPING, fullName: name },
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  ...extra,
});

const mkListing = (seller, title, price, condition = 'New with tags') => Listing.create({
  seller: seller._id, title, description: 'eligibility test', price, category: 'Men',
  condition, quantity: 3, available: true, sold: false, status: 'active',
  shipsFrom: 'US', currency: 'USD', weight: 1,
});

const shipParcel = async (shipmentIndex, trackingNumber) => {
  const owner = shipmentIndex === 0 ? sellerA : sellerB;
  const res = await request(app).post(`/api/orders/${order._id}/ship`)
    .set('Authorization', `Bearer ${tokenFor(owner._id)}`)
    .send({ shipmentIndex, trackingNumber, carrier: 'UPS' });
  expect(res.status).toBe(200);
};

const deliverParcel = async (transactionId, trackingNumber) => {
  const res = await request(app).post('/api/shipping/tracking-event')
    .set('x-tracking-secret', TRACKING_SECRET)
    .send({ transactionId, status: 'delivered', trackingNumber });
  expect(res.status).toBe(200);
};

const eligibleList = () => request(app)
  .get('/api/returns/eligible')
  .set('Authorization', `Bearer ${buyerToken}`);

const rowFor = (body, transactionId, bucket = 'eligible') => (body[bucket] || [])
  .find((row) => String(row.transactionId) === String(transactionId));

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  sellerA = await mkUser('Return Seller A', `return_a_${stamp}@test.com`);
  sellerB = await mkUser('Return Seller B', `return_b_${stamp}@test.com`);
  buyer = await mkUser('Return Buyer', `return_buyer_${stamp}@test.com`);
  buyerToken = tokenFor(buyer._id);
  listingA = await mkListing(sellerA, `Return item A ${stamp}`, 40);
  listingB = await mkListing(sellerB, `Return item B ${stamp}`, 60);

  const items = [
    { listingId: String(listingA._id), quantity: 1 },
    { listingId: String(listingB._id), quantity: 1 },
  ];
  const intent = await request(app).post('/api/payments/create-intent')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ items, shippingAddress: SHIPPING, buyerCountry: 'US' });
  expect(intent.status).toBe(200);
  const auth = await request(app).post('/api/payments/test-confirm')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ paymentIntentId: intent.body.paymentIntentId });
  expect(auth.status).toBe(200);
  const confirm = await request(app).post('/api/payments/confirm-batch')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ paymentIntentId: intent.body.paymentIntentId, items, shippingAddress: SHIPPING });
  expect(confirm.status).toBe(201);
  order = await Order.findById(confirm.body.orders[0]._id);
  const byListing = (id) => confirm.body.transactions
    .find((txn) => String(txn.listing?._id || txn.listing) === String(id));
  txnA = byListing(listingA._id);
  txnB = byListing(listingB._id);
}, 60000);

afterAll(async () => {
  const buyerIds = [buyer?._id].filter(Boolean);
  await Order.deleteMany({ buyer: { $in: buyerIds } });
  await Return.deleteMany({ buyer: { $in: buyerIds } });
  await Transaction.deleteMany({ buyer: { $in: buyerIds } });
  await Listing.deleteMany({ _id: { $in: [listingA?._id, listingB?._id].filter(Boolean) } });
  await User.deleteMany({ _id: { $in: [sellerA?._id, sellerB?._id, buyer?._id].filter(Boolean) } });
});

describe('returns eligibility — per item of a consolidated order', () => {
  test('EL.0 a two-seller checkout produced one order with two parcels', async () => {
    expect(order.items).toHaveLength(2);
    expect(order.shipments).toHaveLength(2);
    expect(String(order.items[0].seller)).not.toBe(String(order.items[1].seller));
  });

  test('EL.1 shipped-but-not-delivered items are listed as ineligible, not hidden', async () => {
    await shipParcel(0, 'EL-A-1');
    await shipParcel(1, 'EL-B-1');

    const res = await eligibleList();
    expect(res.status).toBe(200);
    const a = rowFor(res.body, txnA._id, 'ineligible');
    const b = rowFor(res.body, txnB._id, 'ineligible');
    const body = JSON.stringify(res.body);
    expect(a ? 'found' : body).toBe('found');
    expect(a.code).toBe('not_delivered');
    expect(a.reason).toMatch(/delivery/i);
    expect(b.code).toBe('not_delivered');
    expect(res.body.reasons.map((r) => r.reason)).toContain('Changed mind');
    expect(res.body.returnWindowDays).toBe(3);
  });

  test('EL.2 each delivered item is offered on its own with seller, order and window', async () => {
    await deliverParcel(txnA._id, 'EL-A-1');
    await deliverParcel(txnB._id, 'EL-B-1');

    const res = await eligibleList();
    expect(res.status).toBe(200);
    const a = rowFor(res.body, txnA._id);
    const b = rowFor(res.body, txnB._id);
    const body = JSON.stringify(res.body);
    expect(a ? 'found' : body).toBe('found');
    expect(b).toBeTruthy();
    expect(String(a.orderId)).toBe(String(order._id));
    expect(String(a.sellerId)).toBe(String(sellerA._id));
    expect(a.seller).toBe('Return Seller A');
    expect(String(b.sellerId)).toBe(String(sellerB._id));
    expect(a.title).toContain('Return item A');
    expect(a.deliveryStatus).toBe('delivered');
    expect(a.deliveryBasis).toBe('carrier');
    expect(a.returnWindowDays).toBe(3);
    expect(a.daysRemaining).toBe(3);
    expect(new Date(a.returnWindowEnds).getTime())
      .toBe(new Date(a.deliveredAt).getTime() + 3 * DAY);
  });

  test('EL.3 a parcel the order calls delivered counts even when the item status lags', async () => {
    // The carrier event reached the order parcel but not the item record: this
    // is the state that used to leave the picker empty.
    await Transaction.updateOne(
      { _id: txnA._id },
      { $set: { status: 'shipped' }, $unset: { 'shipping.actualDelivery': 1 } },
    );
    await Order.updateOne(
      { _id: order._id, 'shipments.items': txnA._id },
      {
        $set: {
          'shipments.$.status': 'delivered',
          'shipments.$.deliveredAt': new Date(),
        },
      },
    );

    const res = await eligibleList();
    const a = rowFor(res.body, txnA._id);
    expect(a ? 'found' : JSON.stringify(res.body.ineligible || [])).toBe('found');
    expect(a.deliveryBasis).toBe('parcel');
    expect(a.eligible).toBeUndefined(); // rows in `eligible` are offered
  });

  test('EL.4 the window is measured from delivery, not from the purchase date', async () => {
    // Bought ten days ago, delivered today: still returnable.
    await Transaction.collection.updateOne(
      { _id: txnB._id },
      { $set: { status: 'delivered', createdAt: new Date(Date.now() - 10 * DAY) } },
    );
    await Transaction.updateOne(
      { _id: txnB._id },
      { $set: { 'shipping.actualDelivery': new Date() } },
      { timestamps: false },
    );
    const fresh = await eligibleList();
    expect(rowFor(fresh.body, txnB._id)).toBeTruthy();
  });

  test('EL.5 an item past its destination window is refused with the market window', async () => {
    await Transaction.updateOne(
      { _id: txnB._id },
      { $set: { 'shipping.actualDelivery': new Date(Date.now() - 4 * DAY) } },
    );
    const us = await eligibleList();
    const refused = rowFor(us.body, txnB._id, 'ineligible');
    expect(refused.code).toBe('window_closed');
    expect(refused.reason).toMatch(/3 days/);

    // The same four days are inside the 14-day EU/EEA withdrawal window.
    await Transaction.updateOne(
      { _id: txnB._id },
      { $set: { 'shippingAddress.country': 'IT', 'shipping.actualDelivery': new Date(Date.now() - 4 * DAY) } },
    );
    const eu = await eligibleList();
    const offered = rowFor(eu.body, txnB._id);
    expect(offered ? 'found' : JSON.stringify(eu.body.ineligible || [])).toBe('found');
    expect(offered.returnWindowDays).toBe(14);

    // Twenty days is past the EU window too.
    await Transaction.updateOne(
      { _id: txnB._id },
      { $set: { 'shipping.actualDelivery': new Date(Date.now() - 20 * DAY) } },
    );
    const late = await eligibleList();
    expect(rowFor(late.body, txnB._id, 'ineligible').code).toBe('window_closed');
  });

  test('EL.6 the open item stays returnable while its sibling is under a return', async () => {
    await Order.updateOne(
      { _id: order._id, 'shipments.items': txnA._id },
      { $set: { 'shipments.$.status': 'delivered', 'shipments.$.deliveredAt': new Date() } },
    );
    await Transaction.updateOne(
      { _id: txnA._id },
      { $set: { status: 'delivered', 'shipping.actualDelivery': new Date(), 'shippingAddress.country': 'US' } },
    );
    const offered = await eligibleList();
    expect(rowFor(offered.body, txnA._id)).toBeTruthy();

    const created = await createReturnWithEvidence(app, {
      token: buyerToken, transactionId: txnA._id, reason: 'Item not as described',
    });
    expect(created.status).toBe(201);
    expect(String(created.body.seller)).toBe(String(sellerA._id));
    expect(created.body.returnShippingResponsibility).toBe('seller');

    const after = await eligibleList();
    expect(rowFor(after.body, txnA._id, 'ineligible').code).toBe('already_requested');
    // Seller B's item keeps its own window and is untouched by seller A's return.
    await Transaction.updateOne(
      { _id: txnB._id },
      { $set: { status: 'delivered', 'shippingAddress.country': 'US', 'shipping.actualDelivery': new Date() } },
    );
    const sibling = await eligibleList();
    expect(rowFor(sibling.body, txnB._id)).toBeTruthy();
  });

  test('EL.7 a condition the policy excludes is refused with its reason', async () => {
    await Listing.updateOne({ _id: listingB._id }, { $set: { condition: 'Poor' } });
    const res = await eligibleList();
    const refused = rowFor(res.body, txnB._id, 'ineligible');
    expect(refused.code).toBe('non_returnable_condition');
    expect(refused.reason).toMatch(/poor condition/i);
    await Listing.updateOne({ _id: listingB._id }, { $set: { condition: 'New with tags' } });
  });

  test('EL.8 posting a return re-checks the same rules instead of trusting the picker', async () => {
    // Twenty days past delivery: outside both the 3-day and 14-day windows.
    await Transaction.updateOne(
      { _id: txnB._id },
      { $set: { 'shipping.actualDelivery': new Date(Date.now() - 20 * DAY) } },
    );
    const undelivered = await request(app).post('/api/returns')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ transactionId: txnB._id, reason: 'Defective', images: ['https://example.com/b.jpg'] });
    expect(undelivered.status).toBe(400);
    expect(undelivered.body.message).toMatch(/window|delivery/i);
  });

  test('EL.9 another buyer cannot see or claim these items', async () => {
    const other = await mkUser('Other Buyer', `other_return_${Date.now()}@test.com`);
    const otherToken = tokenFor(other._id);
    const list = await request(app).get('/api/returns/eligible')
      .set('Authorization', `Bearer ${otherToken}`);
    expect(list.status).toBe(200);
    expect(list.body.eligible).toEqual([]);
    expect(list.body.ineligible).toEqual([]);
    const claim = await request(app).post('/api/returns')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ transactionId: txnA._id, reason: 'Defective', images: ['https://example.com/x.jpg'] });
    expect(claim.status).toBe(403);
    await User.deleteOne({ _id: other._id });
  });
});
