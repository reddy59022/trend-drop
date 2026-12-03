/**
 * SELLER ISOLATION — no seller-reachable endpoint may expose another seller's
 * line items, parcels, return parcels or amounts.
 *
 * A consolidated order spans several sellers. Each seller owns exactly one set
 * of lines, one or more parcels and the return parcels that belong to those
 * lines. The order endpoints scope shipments/items/totals; these tests hold the
 * REST of the seller-reachable surface (returns list/detail, transactions,
 * notifications, shipping label/tracking, order payment + cancellation state)
 * to the same rule, using markers only seller B's data carries.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Return = require('../models/Return');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `iso_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

let buyer;
let sellerA;
let sellerB;
let buyerToken;
let sellerAToken;
let sellerBToken;
let listingA;
let listingB;
let txnA;
let txnB;
let order;
let returnA;
let returnB;

const MARKERS = {
  listingB: null, // filled in beforeAll
  txnB: null,
  outboundB: `OUT-B-${RUN}`,
  returnB: `RET-B-${RUN}`,
  titleB: `B Sneakers ${RUN}`,
};

const mkUser = async (name, slug) => User.create({
  name,
  email: `${slug}_${RUN}@test.com`,
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
  shippingAddress: { fullName: name, street1: '1 St', city: 'C', state: 'S', postalCode: '00000', country: 'US' },
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  stats: { totalSales: 0, totalPurchases: 0, strikes: 0 },
});

const mkListing = async (seller, title, price) => Listing.create({
  seller: seller._id,
  title,
  description: 'isolation fixture',
  price,
  category: 'Men',
  condition: 'Good',
  available: true,
  sold: false,
  quantity: 1,
  shipsFrom: 'US',
  currency: 'USD',
});

const mkTxn = async (seller, listing, totalPaid) => Transaction.create({
  listing: listing._id,
  buyer: buyer._id,
  seller: seller._id,
  itemPrice: listing.price,
  currency: 'USD',
  paymentBreakdown: {
    subtotal: listing.price,
    shippingCost: 5,
    buyerProtectionFee: 2,
    totalPaid,
    platformFee: 5,
    sellerEarnings: listing.price - 5,
  },
  shipping: { carrier: 'USPS', trackingNumber: `OUT-${seller.name}-${RUN}`, labelCreated: true, labelCreatedDate: new Date() },
  status: 'delivered',
  payout: { status: 'pending', transactionId: `pi_${RUN}_${seller.name}` },
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }

  buyer = await mkUser('Isolation Buyer', 'buyer');
  sellerA = await mkUser('Isolation Seller A', 'sellerA');
  sellerB = await mkUser('Isolation Seller B', 'sellerB');
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '1h' });
  sellerAToken = jwt.sign({ id: sellerA._id }, SECRET, { expiresIn: '1h' });
  sellerBToken = jwt.sign({ id: sellerB._id }, SECRET, { expiresIn: '1h' });

  listingA = await mkListing(sellerA, `A Shirt ${RUN}`, 40);
  listingB = await mkListing(sellerB, MARKERS.titleB, 80);

  txnA = await mkTxn(sellerA, listingA, 47);
  txnB = await mkTxn(sellerB, listingB, 87);
  txnA.shipping.trackingNumber = `OUT-A-${RUN}`;
  await txnA.save();

  MARKERS.listingB = String(listingB._id);
  MARKERS.txnB = String(txnB._id);

  order = await Order.create({
    buyer: buyer._id,
    sellers: [sellerA._id, sellerB._id],
    currency: 'USD',
    items: [
      { listing: listingA._id, transaction: txnA._id, seller: sellerA._id, title: `A Shirt ${RUN}`, price: 40, quantity: 1, currency: 'USD', image: '' },
      { listing: listingB._id, transaction: txnB._id, seller: sellerB._id, title: MARKERS.titleB, price: 80, quantity: 1, currency: 'USD', image: '' },
    ],
    shipments: [
      {
        seller: sellerA._id,
        items: [txnA._id],
        shippingCost: 5,
        currency: 'USD',
        labelStatus: 'created',
        status: 'shipped',
        trackingNumber: `OUT-A-${RUN}`,
        returnStatus: 'in_transit',
        returnTrackingStatus: 'in_transit',
        returnTrackingNumber: `RET-A-${RUN}`,
      },
      {
        seller: sellerB._id,
        items: [txnB._id],
        shippingCost: 7,
        currency: 'USD',
        labelStatus: 'created',
        status: 'delivered',
        trackingNumber: MARKERS.outboundB,
        returnStatus: 'delivered',
        returnTrackingStatus: 'delivered',
        returnTrackingNumber: MARKERS.returnB,
      },
    ],
    totals: { subtotal: 120, shipping: 12, protectionFees: 6, discounts: 0, total: 138 },
    payment: { paymentIntentId: `pi_order_${RUN}`, status: 'captured', currency: 'USD', totalHeld: 138 },
  });

  // One return per seller: each is that seller's own parcel travelling back.
  returnA = await Return.create({
    transaction: txnA._id,
    buyer: buyer._id,
    seller: sellerA._id,
    listing: listingA._id,
    reason: 'Defective',
    status: 'shipped',
    refundAmount: 47,
    returnTrackingNumber: `RET-A-${RUN}`,
    trackingStatus: 'in_transit',
  });
  returnB = await Return.create({
    transaction: txnB._id,
    buyer: buyer._id,
    seller: sellerB._id,
    listing: listingB._id,
    reason: 'Defective',
    status: 'shipped',
    refundAmount: 87,
    returnTrackingNumber: MARKERS.returnB,
  });

  // Each seller has their own sale notification; seller B's names B's listing.
  sellerA.notifications.push({ type: 'sale', listing: listingA._id, transaction: txnA._id, message: 'Your sale shipped', read: false });
  await sellerA.save();
  sellerB.notifications.push({ type: 'sale', listing: listingB._id, transaction: txnB._id, message: 'Your sale shipped', read: false });
  await sellerB.save();
});

const asSellerA = (path) => request(app).get(path).set('Authorization', `Bearer ${sellerAToken}`);

/** No response body may carry seller B's item, parcel, return parcel or amount. */
const expectNoSellerBData = (body, label) => {
  const json = JSON.stringify(body);
  expect({ label, leak: json.includes(MARKERS.listingB) }).toEqual({ label, leak: false });
  expect({ label, leak: json.includes(MARKERS.txnB) }).toEqual({ label, leak: false });
  expect({ label, leak: json.includes(MARKERS.titleB) }).toEqual({ label, leak: false });
  expect({ label, leak: json.includes(MARKERS.outboundB) }).toEqual({ label, leak: false });
  expect({ label, leak: json.includes(MARKERS.returnB) }).toEqual({ label, leak: false });
};

describe('Seller isolation across every seller-reachable surface', () => {
  test('ISO.1 GET /api/orders/:id exposes only seller A data, amounts and payment state', async () => {
    const res = await asSellerA(`/api/orders/${order._id}`);
    expect(res.status).toBe(200);
    expectNoSellerBData(res.body, 'order detail');

    const body = res.body.order;
    expect(body.items).toHaveLength(1);
    expect(body.shipments).toHaveLength(1);
    // Amounts: the seller's summary and the held amount are their share only.
    expect(body.totals.total).toBe(47);
    expect(body.payment.totalHeld).toBe(47);
    // The buyer's provider reference and the order-wide cancellation audit are
    // buyer-only facts; a seller must not receive them.
    expect(body.payment.paymentIntentId).toBeUndefined();
    expect(body.cancellation).toBeUndefined();
  });

  test('ISO.2 GET /api/orders (list) is scoped the same way', async () => {
    const res = await asSellerA('/api/orders');
    expect(res.status).toBe(200);
    expectNoSellerBData(res.body, 'order list');
    const mine = res.body.orders.find((o) => String(o._id) === String(order._id));
    expect(mine).toBeDefined();
    expect(mine.payment.totalHeld).toBe(47);
    expect(mine.cancellation).toBeUndefined();
  });

  test('ISO.3 GET /api/returns lists only seller A returns and hides the label', async () => {
    const res = await asSellerA('/api/returns');
    expect(res.status).toBe(200);
    expectNoSellerBData(res.body, 'returns list');
    const ids = res.body.map((r) => String(r._id));
    expect(ids).toContain(String(returnA._id));
    expect(ids).not.toContain(String(returnB._id));
    const mine = res.body.find((r) => String(r._id) === String(returnA._id));
    expect(mine.returnLabel).toBeUndefined();
    expect(mine.returnTrackingNumber).toBe(`RET-A-${RUN}`);
  });

  test('ISO.4 GET /api/returns/:id allows the owning seller and refuses the other', async () => {
    const own = await asSellerA(`/api/returns/${returnA._id}`);
    expect(own.status).toBe(200);
    expectNoSellerBData(own.body, 'own return detail');
    expect(own.body.returnLabel).toBeUndefined();

    const foreign = await asSellerA(`/api/returns/${returnB._id}`);
    expect(foreign.status).toBe(403);
    expectNoSellerBData(foreign.body, 'foreign return detail');
  });

  test('ISO.5 GET /api/returns/eligible is buyer-only (empty for a seller)', async () => {
    const res = await asSellerA('/api/returns/eligible');
    expect(res.status).toBe(200);
    expect(res.body.eligible).toEqual([]);
    expectNoSellerBData(res.body, 'returns eligible');
  });

  test('ISO.6 GET /api/transactions lists and returns only the seller own sales', async () => {
    const list = await asSellerA('/api/transactions');
    expect(list.status).toBe(200);
    expectNoSellerBData(list.body, 'transactions list');
    expect(list.body.transactions).toHaveLength(1);
    expect(String(list.body.transactions[0]._id)).toBe(String(txnA._id));

    const own = await asSellerA(`/api/transactions/${txnA._id}`);
    expect(own.status).toBe(200);
    expectNoSellerBData(own.body, 'own transaction detail');
    expect(own.body.viewerRole).toBe('seller');

    const foreign = await asSellerA(`/api/transactions/${txnB._id}`);
    expect(foreign.status).toBe(403);
    expectNoSellerBData(foreign.body, 'foreign transaction detail');
  });

  test('ISO.7 GET /api/notifications never carries the other seller sale', async () => {
    const res = await asSellerA('/api/notifications');
    expect(res.status).toBe(200);
    expectNoSellerBData(res.body, 'notifications');
    expect(res.body.notifications.length).toBeGreaterThan(0);
  });

  test('ISO.8 shipping label and tracking endpoints refuse the other seller parcel', async () => {
    const label = await asSellerA(`/api/shipping/label/${txnB._id}`);
    expect([403, 404]).toContain(label.status);
    expectNoSellerBData(label.body, 'foreign label');

    const tracking = await asSellerA(`/api/shipping/tracking/${txnB._id}`);
    expect(tracking.status).toBe(403);
    expectNoSellerBData(tracking.body, 'foreign tracking');

    const ownTracking = await asSellerA(`/api/shipping/tracking/${txnA._id}`);
    expect(ownTracking.status).toBe(200);
    expect(ownTracking.body.trackingNumber).toBe(`OUT-A-${RUN}`);
  });

  test('ISO.9 the buyer still sees the whole order, both returns and full amounts', async () => {
    const orderRes = await request(app).get(`/api/orders/${order._id}`).set('Authorization', `Bearer ${buyerToken}`);
    expect(orderRes.status).toBe(200);
    expect(orderRes.body.order.items).toHaveLength(2);
    expect(orderRes.body.order.shipments).toHaveLength(2);
    expect(orderRes.body.order.totals.total).toBe(138);
    expect(orderRes.body.order.payment.totalHeld).toBe(138);
    expect(JSON.stringify(orderRes.body)).toContain(MARKERS.returnB);

    const returnsRes = await request(app).get('/api/returns').set('Authorization', `Bearer ${buyerToken}`);
    expect(returnsRes.status).toBe(200);
    const ids = returnsRes.body.map((r) => String(r._id));
    expect(ids).toEqual(expect.arrayContaining([String(returnA._id), String(returnB._id)]));
  });

  test('ISO.10 seller B sees their own side, not seller A', async () => {
    const res = await request(app).get(`/api/orders/${order._id}`).set('Authorization', `Bearer ${sellerBToken}`);
    expect(res.status).toBe(200);
    const body = res.body.order;
    expect(body.items).toHaveLength(1);
    expect(body.shipments).toHaveLength(1);
    expect(body.totals.total).toBe(91);
    expect(body.payment.totalHeld).toBe(91);
    const json = JSON.stringify(body);
    expect(json).not.toContain(`RET-A-${RUN}`);
    expect(json).not.toContain(String(txnA._id));
    expect(json).not.toContain(`OUT-A-${RUN}`);
  });
});
