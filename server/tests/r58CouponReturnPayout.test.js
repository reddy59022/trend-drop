/**
 * R58 — the full multi-seller intersection: one coupon, one return, two sellers.
 *
 * A buyer checks out seller A's discounted item and seller B's full-price item
 * in one order. A's item is then returned and refunded. The refund must equal
 * A's discounted payment (not B's money, not the undiscounted price), B's sale
 * must be untouched, and B must still be paid when its own delivery window
 * completes.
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
const Promo = require('../models/Promo');
const Payout = require('../models/Payout');
const { autoProcessOrders } = require('../config/cron');
const { getJwtSecret } = require('../config/security');

const SECRET = getJwtSecret();
const tokenFor = (id) => jwt.sign({ id }, SECRET, { expiresIn: '30d' });
const DAY = 24 * 60 * 60 * 1000;
const OLD = new Date(Date.now() - 30 * DAY);
const SHIPPING = {
  fullName: 'R58 Buyer', street1: '1 Coupon Return Way', city: 'Austin',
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
  seller: seller._id, title, description: 'r58', price, category: 'Men',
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

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  sellerA = await mkUser('R58 Seller A', `r58_a_${stamp}@test.com`);
  sellerB = await mkUser('R58 Seller B', `r58_b_${stamp}@test.com`);
  buyer = await mkUser('R58 Buyer', `r58_buyer_${stamp}@test.com`);
  buyerToken = tokenFor(buyer._id);
  listingA = await mkListing(sellerA, `R58 discounted item ${stamp}`, 100);
  listingB = await mkListing(sellerB, `R58 full price item ${stamp}`, 100);

  const promo = await request(app).post('/api/promos')
    .set('Authorization', `Bearer ${tokenFor(sellerA._id)}`)
    .send({ code: `R58SAVE${stamp.slice(-4)}`, discountType: 'percentage', discountValue: 10 });
  expect(promo.status).toBe(201);

  const items = [
    { listingId: String(listingA._id), quantity: 1 },
    { listingId: String(listingB._id), quantity: 1 },
  ];
  const intent = await request(app).post('/api/payments/create-intent')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({
      items, shippingAddress: SHIPPING, buyerCountry: 'US',
      promoCode: promo.body.code,
    });
  expect(intent.status).toBe(200);
  expect(intent.body.promoDiscount).toBe(10);
  await request(app).post('/api/payments/test-confirm')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ paymentIntentId: intent.body.paymentIntentId });
  const confirm = await request(app).post('/api/payments/confirm-batch')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ paymentIntentId: intent.body.paymentIntentId, items, shippingAddress: SHIPPING });
  expect(confirm.status).toBe(201);
  order = await Order.findById(confirm.body.orders[0]._id);
  txnA = await Transaction.findOne({ order: order._id, listing: listingA._id }).lean()
    || await Transaction.findOne({ buyer: buyer._id, listing: listingA._id }).lean();
  txnB = await Transaction.findOne({ buyer: buyer._id, listing: listingB._id }).lean();

  // Both parcels ship and arrive, so both items are return-eligible.
  for (let i = 0; i < order.shipments.length; i += 1) {
    const owner = String(order.shipments[i].seller) === String(sellerA._id) ? sellerA : sellerB;
    const ship = await request(app).post(`/api/orders/${order._id}/ship`)
      .set('Authorization', `Bearer ${tokenFor(owner._id)}`)
      .send({ shipmentIndex: i, trackingNumber: `R58${stamp.slice(-5)}${i}`, carrier: 'UPS' });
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
  const buyerIds = [buyer?._id].filter(Boolean);
  await Payout.deleteMany({ seller: { $in: [sellerA?._id, sellerB?._id].filter(Boolean) } });
  await Order.deleteMany({ buyer: { $in: buyerIds } });
  await Return.deleteMany({ buyer: { $in: buyerIds } });
  await Transaction.deleteMany({ buyer: { $in: buyerIds } });
  await Promo.deleteMany({ seller: { $in: [sellerA?._id, sellerB?._id].filter(Boolean) } });
  await Listing.deleteMany({ _id: { $in: [listingA?._id, listingB?._id].filter(Boolean) } });
  await User.deleteMany({ _id: { $in: [sellerA?._id, sellerB?._id, buyer?._id].filter(Boolean) } });
});

describe('R58 — discounted return does not touch the other seller\'s payout', () => {
  test('R58.1 the checkout split the coupon onto seller A only', async () => {
    expect(txnA.paymentBreakdown.promoDiscount).toBe(10);
    expect(txnB.paymentBreakdown.promoDiscount || 0).toBe(0);
    expect(txnB.paymentBreakdown.promoCode || '').toBe('');
    expect(cents(txnA.paymentBreakdown.totalPaid)).toBeLessThan(cents(txnB.paymentBreakdown.totalPaid));
  });

  test('R58.2 returning A refunds A\'s discounted total and leaves B intact', async () => {
    const sellerBPendingBefore = (await User.findById(sellerB._id).lean()).balance.pending;
    const created = await createReturnWithEvidence(app, {
      token: buyerToken, transactionId: txnA._id, reason: 'Item not as described',
    });
    expect(created.status).toBe(201);
    const returnId = created.body._id;

    const approved = await request(app).put(`/api/returns/${returnId}/approve`)
      .set('Authorization', `Bearer ${tokenFor(sellerA._id)}`).send({});
    expect(approved.status).toBe(200);
    const shipped = await request(app).put(`/api/returns/${returnId}/ship`)
      .set('Authorization', `Bearer ${buyerToken}`).send({});
    expect(shipped.status).toBe(200);
    const received = await request(app).put(`/api/returns/${returnId}/receive`)
      .set('Authorization', `Bearer ${tokenFor(sellerA._id)}`).send({});
    expect(received.status).toBe(200);
    expect(received.body.status).toBe('refunded');

    // Seller-fault return refunds exactly what this buyer paid for A's item,
    // i.e. the discounted total — never B's full-price item.
    expect(received.body.refundAmount).toBe(txnA.paymentBreakdown.totalPaid);
    expect(received.body.providerRefundAmount).toBe(cents(txnA.paymentBreakdown.totalPaid));
    expect(received.body.providerRefundAmount)
      .toBeLessThan(cents(txnB.paymentBreakdown.totalPaid));

    const afterA = await Transaction.findById(txnA._id).lean();
    expect(afterA.status).toBe('refunded');
    expect(afterA.payout.status).toBe('refunded');
    const afterB = await Transaction.findById(txnB._id).lean();
    expect(afterB.status).toBe('delivered');
    expect(afterB.payout.status).not.toBe('refunded');
    expect(afterB.paymentBreakdown.promoDiscount || 0).toBe(0);
    expect((await User.findById(sellerB._id).lean()).balance.pending).toBe(sellerBPendingBefore);
  });

  test('R58.3 seller B is still paid when its own window completes', async () => {
    await Transaction.collection.updateOne(
      { _id: txnB._id },
      {
        $set: {
          status: 'buyer_confirmed',
          'buyerConfirmed.confirmedAt': OLD,
          'shipping.actualDelivery': OLD,
        },
      },
    );
    await User.collection.updateOne(
      { _id: sellerB._id },
      { $set: { createdAt: new Date(Date.now() - 90 * DAY), 'stats.totalSales': 5 } },
    );
    const before = await User.findById(sellerB._id).lean();
    const earnings = before.balance.pending;

    await autoProcessOrders();

    expect((await Transaction.findById(txnB._id).lean()).status).toBe('completed');
    const after = await User.findById(sellerB._id).lean();
    expect(Math.round(after.balance.pending * 100) / 100).toBe(0);
    expect(Math.round(after.balance.available * 100) / 100)
      .toBe(Math.round(earnings * 0.9 * 100) / 100);
    expect(Math.round(after.balance.reserve * 100) / 100)
      .toBe(Math.round(earnings * 0.1 * 100) / 100);
    const payout = await Payout.findOne({ transaction: txnB._id }).lean();
    expect(payout.status).toBe('completed');
    expect(payout.payoutAmount).toBe(txnB.paymentBreakdown.sellerEarnings);
  });
});
