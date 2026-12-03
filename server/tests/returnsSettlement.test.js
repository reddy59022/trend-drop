/**
 * Return settlement on a consolidated, multi-seller order.
 *
 * Enterprise standard:
 *   - approving a return buys the prepaid return label before the buyer is
 *     told to ship;
 *   - a seller-fault reason charges the seller the return label and the
 *     platform-paid outbound label, and refunds the buyer's whole payment;
 *   - buyer remorse charges the buyer the return label (withheld from the
 *     refund) and refunds the item price only;
 *   - only the returned item is unwound: the other seller's money and the rest
 *     of the shared payment intent are untouched.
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
const { sellerSaleTotal } = require('../utils/balances');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, SECRET, { expiresIn: '30d' });
const SHIPPING = {
  fullName: 'Settlement Buyer', street1: '1 Ledger Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550123',
};
const TRACKING_SECRET = process.env.TRACKING_WEBHOOK_SECRET || 'trenddrop-tracking-dev';
const cents = (value) => Math.round(Number(value || 0) * 100);

const mkUser = (name, email) => User.create({
  name, email, password: 'password123', emailVerified: true, country: 'US',
  currency: 'USD', authProvider: 'email',
  shippingAddress: { ...SHIPPING, fullName: name },
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

const mkListing = (seller, title, price) => Listing.create({
  seller: seller._id, title, description: 'settlement test', price, category: 'Men',
  condition: 'New with tags', quantity: 3, available: true, sold: false,
  status: 'active', shipsFrom: 'US', currency: 'USD', weight: 1,
});

let sellerA;
let sellerB;
let buyer;
let buyerToken;
let listingA;
let listingB;
let order;
let txnA;
let txnB;

const eligibleList = () => request(app).get('/api/returns/eligible')
  .set('Authorization', `Bearer ${buyerToken}`);

const rowFor = (body, transactionId) => (body.eligible || [])
  .find((row) => String(row.transactionId) === String(transactionId));

const openReturn = (transactionId, reason) => createReturnWithEvidence(app, {
  token: buyerToken, transactionId, reason,
});

const setStep = (returnId, step, token, body = {}) => request(app)
  .put(`/api/returns/${returnId}/${step}`)
  .set('Authorization', `Bearer ${token}`)
  .send(body);

beforeAll(async () => {
  // Postage has a price in the harness for this suite only, so the return label
  // and the outbound label are real amounts to charge and recover.
  process.env.MOCK_LABEL_COST_CENTS = '595';
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  sellerA = await mkUser('Settle Seller A', `settle_a_${stamp}@test.com`);
  sellerB = await mkUser('Settle Seller B', `settle_b_${stamp}@test.com`);
  buyer = await mkUser('Settle Buyer', `settle_buyer_${stamp}@test.com`);
  buyerToken = tokenFor(buyer._id);
  listingA = await mkListing(sellerA, `Settle item A ${stamp}`, 40);
  listingB = await mkListing(sellerB, `Settle item B ${stamp}`, 60);

  const items = [
    { listingId: String(listingA._id), quantity: 1 },
    { listingId: String(listingB._id), quantity: 1 },
  ];
  const intent = await request(app).post('/api/payments/create-intent')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ items, shippingAddress: SHIPPING, buyerCountry: 'US' });
  expect(intent.status).toBe(200);
  await request(app).post('/api/payments/test-confirm')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ paymentIntentId: intent.body.paymentIntentId });
  const confirm = await request(app).post('/api/payments/confirm-batch')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ paymentIntentId: intent.body.paymentIntentId, items, shippingAddress: SHIPPING });
  expect(confirm.status).toBe(201);
  order = await Order.findById(confirm.body.orders[0]._id);
  const byListing = (id) => confirm.body.transactions
    .find((txn) => String(txn.listing?._id || txn.listing) === String(id));
  txnA = byListing(listingA._id);
  txnB = byListing(listingB._id);

  for (let i = 0; i < order.shipments.length; i += 1) {
    const owner = String(order.shipments[i].seller) === String(sellerA._id) ? sellerA : sellerB;
    const ship = await request(app).post(`/api/orders/${order._id}/ship`)
      .set('Authorization', `Bearer ${tokenFor(owner._id)}`)
      .send({ shipmentIndex: i, trackingNumber: `SETTLE${stamp}${i}`, carrier: 'UPS' });
    expect(ship.status).toBe(200);
  }
  for (const transactionId of [txnA._id, txnB._id]) {
    const delivered = await request(app).post('/api/shipping/tracking-event')
      .set('x-tracking-secret', TRACKING_SECRET)
      .send({ transactionId, status: 'delivered' });
    expect(delivered.status).toBe(200);
  }
}, 60000);

afterAll(async () => {
  delete process.env.MOCK_LABEL_COST_CENTS;
  const buyerIds = [buyer?._id].filter(Boolean);
  await Order.deleteMany({ buyer: { $in: buyerIds } });
  await Return.deleteMany({ buyer: { $in: buyerIds } });
  await Transaction.deleteMany({ buyer: { $in: buyerIds } });
  await Listing.deleteMany({ _id: { $in: [listingA?._id, listingB?._id].filter(Boolean) } });
  await User.deleteMany({ _id: { $in: [sellerA?._id, sellerB?._id, buyer?._id].filter(Boolean) } });
});

describe('return settlement — seller-fault item of a two-seller order', () => {
  let returnA;
  let sellerABefore;
  let sellerBBefore;
  let saleTotalA;

  test('ST.1 the buyer sees each delivered item separately before returning', async () => {
    const res = await eligibleList();
    expect(rowFor(res.body, txnA._id)).toBeTruthy();
    expect(rowFor(res.body, txnB._id)).toBeTruthy();
  });

  test('ST.2 approving buys the prepaid label and charges it to the seller', async () => {
    const created = await openReturn(txnA._id, 'Item not as described');
    expect(created.status).toBe(201);
    returnA = created.body;
    expect(returnA.returnShippingResponsibility).toBe('seller');
    expect(String(returnA.order)).toBe(String(order._id));

    sellerABefore = await User.findById(sellerA._id).lean();
    sellerBBefore = await User.findById(sellerB._id).lean();
    saleTotalA = sellerSaleTotal(returnA && txnA.paymentBreakdown);

    const approved = await setStep(returnA._id, 'approve', tokenFor(sellerA._id));
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');
    expect(approved.body.returnTrackingNumber).toBeTruthy();
    expect(approved.body.labelCarrier).toBeTruthy();
    expect(Number(approved.body.labelCost)).toBe(5.95);
    // The seller carries the return label and the platform-funded outbound one,
    // which is what the platform already spent buying the sale's label.
    const outboundPostage = Math.max(0,
      (Number(txnA.shipping?.labelCost) || 0)
      - (Number(txnA.paymentBreakdown?.sellerPostageSubsidy) || 0));
    const expectedPostage = Math.round((Number(approved.body.labelCost) + outboundPostage) * 100) / 100;
    expect(Number(approved.body.postageChargedToSeller)).toBe(expectedPostage);
    expect(Number(approved.body.postageChargedToBuyer || 0)).toBe(0);
    // Privacy: the seller never receives the buyer's label URL.
    expect(approved.body.returnLabel).toBeUndefined();

    const buyerView = await request(app).get(`/api/returns/${returnA._id}`)
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(buyerView.body.returnLabel).toBeTruthy();

    const sellerAAfterApprove = await User.findById(sellerA._id).lean();
    expect(sellerAAfterApprove.balance.pending)
      .toBeLessThan(sellerABefore.balance.pending);
  });

  test('ST.3 the seller ships, receives and the buyer is refunded the whole payment', async () => {
    const shipped = await setStep(returnA._id, 'ship', buyerToken, {});
    expect(shipped.status).toBe(200);
    expect(shipped.body.status).toBe('shipped');

    const received = await setStep(returnA._id, 'receive', tokenFor(sellerA._id));
    expect(received.status).toBe(200);
    expect(received.body.status).toBe('refunded');
    expect(received.body.providerRefunded).toBe(true);
    expect(received.body.refundAmount).toBe(txnA.paymentBreakdown.totalPaid);
    // Only this item's share of the shared intent is refunded.
    expect(received.body.providerRefundAmount).toBe(cents(txnA.paymentBreakdown.totalPaid));

    const sellerAAfter = await User.findById(sellerA._id).lean();
    const expectedPending = Math.round(
      (sellerABefore.balance.pending - saleTotalA - Number(received.body.postageChargedToSeller)) * 100,
    ) / 100;
    expect(Math.round(sellerAAfter.balance.pending * 100) / 100).toBe(expectedPending);

    const txnAfter = await Transaction.findById(txnA._id).lean();
    expect(txnAfter.status).toBe('refunded');
    expect(txnAfter.payout.status).toBe('refunded');
  });

  test('ST.4 the other seller is untouched and their item is still returnable', async () => {
    const sellerBNow = await User.findById(sellerB._id).lean();
    expect(sellerBNow.balance.pending).toBe(sellerBBefore.balance.pending);

    const txnBAfter = await Transaction.findById(txnB._id).lean();
    expect(txnBAfter.status).toBe('delivered');
    expect(txnBAfter.payout?.status).not.toBe('refunded');

    const res = await eligibleList();
    const sibling = rowFor(res.body, txnB._id);
    expect(sibling ? 'offered' : JSON.stringify(res.body.ineligible)).toBe('offered');
    expect(String(sibling.sellerId)).toBe(String(sellerB._id));
  });
});

describe('return settlement — buyer-remorse item pays its own postage', () => {
  let returnB;

  test('ST.5 changed mind: the buyer carries the label and gets the item price back', async () => {
    const created = await openReturn(txnB._id, 'Changed mind');
    expect(created.status).toBe(201);
    returnB = created.body;
    expect(returnB.returnShippingResponsibility).toBe('buyer');

    const sellerBBefore = await User.findById(sellerB._id).lean();
    const saleTotalB = sellerSaleTotal(txnB.paymentBreakdown);

    const approved = await setStep(returnB._id, 'approve', tokenFor(sellerB._id));
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');
    expect(Number(approved.body.labelCost)).toBe(5.95);
    expect(Number(approved.body.postageChargedToBuyer)).toBe(Number(approved.body.labelCost));
    // The seller is not charged for a buyer-remorse label.
    expect(Number(approved.body.postageChargedToSeller || 0)).toBe(0);

    const sellerBAfterApprove = await User.findById(sellerB._id).lean();
    expect(sellerBAfterApprove.balance.pending).toBe(sellerBBefore.balance.pending);

    expect((await setStep(returnB._id, 'ship', buyerToken, {})).status).toBe(200);
    const received = await setStep(returnB._id, 'receive', tokenFor(sellerB._id));
    expect(received.status).toBe(200);
    expect(received.body.status).toBe('refunded');

    const expectedRefund = Math.round(
      (txnB.itemPrice - Number(approved.body.labelCost)) * 100,
    ) / 100;
    expect(received.body.refundAmount).toBe(expectedRefund);
    expect(received.body.providerRefundAmount).toBe(cents(expectedRefund));
    // The outbound shipping and buyer protection stay with the buyer.
    expect(expectedRefund).toBeLessThan(txnB.paymentBreakdown.totalPaid);

    const sellerBAfter = await User.findById(sellerB._id).lean();
    expect(Math.round(sellerBAfter.balance.pending * 100) / 100)
      .toBe(Math.round((sellerBBefore.balance.pending - saleTotalB) * 100) / 100);
  });

  test('ST.6 both items are now settled and no longer offered', async () => {
    const res = await eligibleList();
    expect(rowFor(res.body, txnA._id)).toBeUndefined();
    expect(rowFor(res.body, txnB._id)).toBeUndefined();
  });
});
