/**
 * Daily outbound tracking reconciliation.
 *
 * The webhook is best-effort; this job must keep every active order accurate
 * using the carrier tracker only, never a timer, and must never regress or
 * double-apply a state.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');

jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  return { ...actual, isMockMode: () => false, getTracker: jest.fn() };
});

const { getTracker } = require('../services/easypostService');
const { syncOutboundTracking } = require('../services/outboundTrackingSync');

const created = [];
let testIds = [];
let testOrderIds = [];
let seller;
let seller2;
let buyer;

const mkTxn = async ({ status = 'shipped', trackerId, trackingNumber, owner = seller } = {}) => {
  const listing = await Listing.create({
    seller: owner._id, title: `Tracking sync ${Date.now()}-${Math.random()}`,
    description: 'test', price: 20, category: 'Women', condition: 'Good',
    quantity: 0, quantitySold: 1, available: false, sold: true, status: 'active',
    shipsFrom: 'US', currency: 'USD',
  });
  created.push(listing._id);
  testIds.push(listing._id);
  const txn = await Transaction.create({
    listing: listing._id, buyer: buyer._id, seller: owner._id,
    itemPrice: 20, currency: 'USD', quantity: 1, status,
    shipping: {
      provider: 'easypost',
      trackerId: trackerId === undefined ? `trk_${Date.now()}_${Math.random()}` : trackerId,
      trackingNumber: trackingNumber === undefined ? `1Z${Date.now()}${Math.floor(Math.random() * 1000)}` : trackingNumber,
      labelCreatedDate: new Date('2026-11-18T12:00:00Z'),
    },
    paymentBreakdown: {
      subtotal: 20, originalSubtotal: 20, discountAmount: 0, shippingCost: 5,
      buyerProtectionFee: 1, totalPaid: 26, platformFee: 1.6, platformFeePercent: 8,
      sellerEarnings: 18.4, paymentIntentId: `pi_track_${Date.now()}_${Math.random()}`,
    },
    payout: { status: 'pending' },
  });
  created.push(txn._id);
  testIds.push(txn._id);
  return txn;
};

const tracker = (status, details = []) => ({ status, tracking_details: details });

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await User.create({
    name: 'Tracking Sync Seller', email: `tracking-sync-seller-${Date.now()}@test.com`,
    password: 'password123', emailVerified: true, authProvider: 'email',
    country: 'US', currency: 'USD',
  });
  seller2 = await User.create({
    name: 'Tracking Sync Seller Two', email: `tracking-sync-seller-two-${Date.now()}@test.com`,
    password: 'password123', emailVerified: true, authProvider: 'email',
    country: 'US', currency: 'USD',
  });
  buyer = await User.create({
    name: 'Tracking Sync Buyer', email: `tracking-sync-buyer-${Date.now()}@test.com`,
    password: 'password123', emailVerified: true, authProvider: 'email',
    country: 'US', currency: 'USD',
  });
});

beforeEach(() => {
  getTracker.mockReset();
  testIds = [];
  testOrderIds = [];
});

// Only this test's shipments may be eligible during a run; otherwise an earlier
// case's still-active transaction is reconciled again and skews the counters.
afterEach(async () => {
  if (testOrderIds.length) {
    await Order.deleteMany({ _id: { $in: testOrderIds } });
    testOrderIds = [];
  }
  if (!testIds.length) return;
  await Transaction.deleteMany({ _id: { $in: testIds } });
  await Listing.deleteMany({ _id: { $in: testIds } });
  testIds = [];
});

afterAll(async () => {
  await Transaction.deleteMany({ _id: { $in: created } });
  await Listing.deleteMany({ _id: { $in: created } });
  await Order.deleteMany({ _id: { $in: testOrderIds } });
  await User.deleteMany({ _id: { $in: [seller._id, seller2._id, buyer._id] } });
  await mongoose.connection.close();
});

describe('outbound tracking reconciliation', () => {
  test('OTS.1 advances shipped → in_transit with the carrier scan time and location', async () => {
    const txn = await mkTxn({ status: 'shipped' });
    getTracker.mockResolvedValue(tracker('in_transit', [
      { status: 'in_transit', message: 'Departed facility', datetime: '2026-11-20T10:30:00Z', tracking_location: { city: 'Los Angeles', state: 'CA' } },
    ]));

    const summary = await syncOutboundTracking({ now: new Date('2026-11-22T01:15:00Z') });
    const fresh = await Transaction.findById(txn._id);

    expect(summary).toMatchObject({ scanned: 1, updated: 1, failed: 0 });
    expect(fresh.status).toBe('in_transit');
    const last = fresh.shipping.trackingHistory[fresh.shipping.trackingHistory.length - 1];
    expect(last.status).toBe('in_transit');
    expect(last.location).toBe('Los Angeles, CA');
    expect(new Date(last.timestamp).toISOString()).toBe('2026-11-20T10:30:00.000Z');
    expect(fresh.autoTracking.attempts).toBe(1);
    expect(fresh.autoTracking.lastChecked).toBeInstanceOf(Date);
  });

  test('OTS.2 marks delivered from the delivery scan (actualDelivery, not poll time)', async () => {
    const txn = await mkTxn({ status: 'out_for_delivery' });
    getTracker.mockResolvedValue(tracker('delivered', [
      { status: 'out_for_delivery', message: 'Out for delivery', datetime: '2026-11-21T08:00:00Z' },
      { status: 'delivered', message: 'Delivered, front door', datetime: '2026-11-21T15:42:00Z', tracking_location: { city: 'Austin', state: 'TX' } },
    ]));

    const summary = await syncOutboundTracking({ now: new Date('2026-11-22T01:15:00Z') });
    const fresh = await Transaction.findById(txn._id);

    expect(summary.updated).toBe(1);
    expect(fresh.status).toBe('delivered');
    expect(new Date(fresh.shipping.actualDelivery).toISOString()).toBe('2026-11-21T15:42:00.000Z');
    expect(fresh.shipping.trackingHistory.at(-1).status).toBe('delivered');
  });

  test('OTS.3 never regresses out_for_delivery when the tracker lags', async () => {
    const txn = await mkTxn({ status: 'out_for_delivery' });
    getTracker.mockResolvedValue(tracker('in_transit', [
      { status: 'in_transit', message: 'In transit', datetime: '2026-11-21T09:00:00Z' },
    ]));

    const summary = await syncOutboundTracking();
    const fresh = await Transaction.findById(txn._id);

    expect(summary.updated).toBe(0);
    expect(summary.unchanged).toBe(1);
    expect(fresh.status).toBe('out_for_delivery');
  });

  test('OTS.4 one failing tracker does not stop the batch', async () => {
    const failing = await mkTxn({ status: 'shipped', trackerId: `trk_fail_${Date.now()}` });
    const healthy = await mkTxn({ status: 'shipped', trackerId: `trk_ok_${Date.now()}` });
    getTracker.mockImplementation(async (id) => {
      if (id === failing.shipping.trackerId) {
        const error = new Error('EasyPost request failed');
        error.code = 'SHIPPING_PROVIDER_UNAVAILABLE';
        throw error;
      }
      return tracker('out_for_delivery', [
        { status: 'out_for_delivery', message: 'On vehicle', datetime: '2026-11-21T07:00:00Z' },
      ]);
    });

    const summary = await syncOutboundTracking();
    const freshFailing = await Transaction.findById(failing._id);
    const freshHealthy = await Transaction.findById(healthy._id);

    expect(summary.failed).toBe(1);
    expect(summary.updated).toBe(1);
    expect(summary.errors[0].transactionId).toBe(String(failing._id));
    expect(freshFailing.status).toBe('shipped');
    expect(freshHealthy.status).toBe('out_for_delivery');
  });

  test('OTS.5 ignores paid, delivered, cancelled and tracker-less orders', async () => {
    const paid = await mkTxn({ status: 'paid' });
    const delivered = await mkTxn({ status: 'delivered' });
    const cancelled = await mkTxn({ status: 'cancelled' });
    const noTracker = await mkTxn({ status: 'shipped', trackerId: '' });
    getTracker.mockResolvedValue(tracker('delivered', [
      { status: 'delivered', message: 'Delivered', datetime: '2026-11-21T12:00:00Z' },
    ]));

    const summary = await syncOutboundTracking();
    const [freshPaid, freshDelivered, freshCancelled, freshNoTracker] = await Promise.all([
      Transaction.findById(paid._id), Transaction.findById(delivered._id),
      Transaction.findById(cancelled._id), Transaction.findById(noTracker._id),
    ]);

    expect(summary.scanned).toBe(0);
    expect(getTracker).not.toHaveBeenCalled();
    expect(freshPaid.status).toBe('paid');
    expect(freshDelivered.status).toBe('delivered');
    expect(freshCancelled.status).toBe('cancelled');
    expect(freshNoTracker.status).toBe('shipped');
  });

  test('OTS.6 is idempotent across overlapping runs', async () => {
    const txn = await mkTxn({ status: 'shipped' });
    getTracker.mockResolvedValue(tracker('in_transit', [
      { status: 'in_transit', message: 'Accepted at USPS', datetime: '2026-11-20T09:00:00Z' },
    ]));

    const first = await syncOutboundTracking();
    const second = await syncOutboundTracking();
    const fresh = await Transaction.findById(txn._id);

    expect(first.updated).toBe(1);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(1);
    expect(fresh.status).toBe('in_transit');
    expect(fresh.shipping.trackingHistory.filter((event) => event.status === 'in_transit')).toHaveLength(1);
    expect(fresh.autoTracking.attempts).toBe(2);
  });

  test('OTS.7 updates every seller parcel and both role views from separate trackers', async () => {
    const txnA = await mkTxn({ status: 'shipped', trackingNumber: 'ORDER-TRACK-A', owner: seller });
    const txnB = await mkTxn({ status: 'shipped', trackingNumber: 'ORDER-TRACK-B', owner: seller2 });

    const order = await Order.create({
      buyer: buyer._id,
      currency: 'USD',
      items: [
        { listing: txnA.listing, transaction: txnA._id, seller: seller._id, title: 'Seller A item', price: 20, quantity: 1, currency: 'USD' },
        { listing: txnB.listing, transaction: txnB._id, seller: seller2._id, title: 'Seller B item', price: 20, quantity: 1, currency: 'USD' },
      ],
      shipments: [
        {
          seller: seller._id, items: [txnA._id], status: 'shipped', trackingNumber: 'STALE-A',
          carrier: 'USPS', shippedAt: new Date('2026-11-18T12:00:00Z'),
        },
        {
          seller: seller2._id, items: [txnB._id], status: 'shipped', trackingNumber: 'STALE-B',
          carrier: 'UPS', shippedAt: new Date('2026-11-18T12:00:00Z'),
        },
      ],
      totals: { subtotal: 40, shipping: 10, protectionFees: 2, discounts: 0, total: 52 },
      payment: { paymentIntentId: 'pi_order_tracking', status: 'captured', currency: 'USD', totalHeld: 52 },
      sellers: [seller._id, seller2._id],
    });
    testOrderIds.push(order._id);

    getTracker.mockImplementation(async (id) => {
      if (id === txnA.shipping.trackerId) {
        return tracker('delivered', [
          { status: 'delivered', message: 'Delivered, front door', datetime: '2026-11-21T15:42:00Z' },
        ]);
      }
      return tracker('out_for_delivery', [
        { status: 'out_for_delivery', message: 'On vehicle for delivery', datetime: '2026-11-21T07:00:00Z' },
      ]);
    });

    await syncOutboundTracking({ now: new Date('2026-11-22T01:15:00Z') });

    const freshOrder = await Order.findById(order._id);
    const parcelA = freshOrder.shipments.find((s) => String(s.seller) === String(seller._id));
    const parcelB = freshOrder.shipments.find((s) => String(s.seller) === String(seller2._id));
    expect(parcelA).toMatchObject({ status: 'delivered', trackingNumber: 'ORDER-TRACK-A', carrier: 'USPS' });
    expect(parcelB).toMatchObject({ status: 'out_for_delivery', trackingNumber: 'ORDER-TRACK-B', carrier: 'UPS' });
    expect(parcelA.deliveredAt).toBeInstanceOf(Date);
    expect(parcelB.deliveredAt).toBeNull();
    expect(freshOrder.status).toBe('shipped');

    const secret = process.env.JWT_SECRET || 'fallback_secret_change_me';
    const tokenFor = (user) => jwt.sign({ id: user._id }, secret, { expiresIn: '30d' });
    const [buyerView, sellerAView, sellerBView] = await Promise.all([
      request(app).get(`/api/orders/${order._id}`).set('Authorization', `Bearer ${tokenFor(buyer)}`),
      request(app).get(`/api/orders/${order._id}`).set('Authorization', `Bearer ${tokenFor(seller)}`),
      request(app).get(`/api/orders/${order._id}`).set('Authorization', `Bearer ${tokenFor(seller2)}`),
    ]);
    expect(buyerView.status).toBe(200);
    expect(sellerAView.status).toBe(200);
    expect(sellerBView.status).toBe(200);
    expect(buyerView.body.order.shipments.map((s) => s.status).sort()).toEqual(['delivered', 'out_for_delivery']);
    expect(buyerView.body.order.shipments.map((s) => s.trackingNumber).sort()).toEqual(['ORDER-TRACK-A', 'ORDER-TRACK-B']);
    expect(sellerAView.body.order.shipments.find((s) => String(s.seller) === String(seller._id)).status).toBe('delivered');
    expect(sellerBView.body.order.shipments.find((s) => String(s.seller) === String(seller2._id)).status).toBe('out_for_delivery');
  });

  test('OTS.8 reconciles an existing order whose transaction already delivered', async () => {
    const txn = await mkTxn({ status: 'delivered', trackingNumber: 'ORDER-TRACK-OLD' });
    const order = await Order.create({
      buyer: buyer._id,
      currency: 'USD',
      status: 'shipped',
      items: [{ listing: txn.listing, transaction: txn._id, seller: seller._id, title: 'Delivered item', price: 20, quantity: 1, currency: 'USD' }],
      shipments: [{
        seller: seller._id, items: [txn._id], status: 'shipped', trackingNumber: 'ORDER-TRACK-OLD',
        carrier: 'USPS', shippedAt: new Date('2026-11-18T12:00:00Z'),
      }],
      totals: { subtotal: 20, shipping: 5, protectionFees: 1, discounts: 0, total: 26 },
      payment: { paymentIntentId: 'pi_order_tracking_old', status: 'captured', currency: 'USD', totalHeld: 26 },
      sellers: [seller._id],
    });
    testOrderIds.push(order._id);

    const summary = await syncOutboundTracking({ now: new Date('2026-11-22T01:15:00Z') });
    const freshOrder = await Order.findById(order._id);
    expect(summary.ordersUpdated).toBe(1);
    expect(freshOrder.shipments[0].status).toBe('delivered');
    expect(freshOrder.status).toBe('delivered');
    expect(freshOrder.shipments[0].deliveredAt).toBeInstanceOf(Date);
    expect(freshOrder.shipments[0].trackingNumber).toBe('ORDER-TRACK-OLD');
  });
});
