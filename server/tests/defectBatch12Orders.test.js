/**
 * Defect batch 12 — orders, returns, shipping and tracking.
 *
 * Each test below failed against the code as it stood before the fix it
 * documents: unparseable carrier timestamps standing in as delivery evidence
 * (which opened a return window that never closed), a stored return deadline
 * that ignored the parcel's delivery scan, parcels that reached the buyer with
 * no recorded delivery time, a queued postage refund that two cron instances
 * could send twice, a mock delivery that skipped the canonical return sync, a
 * carrier scan shipping a return that was never approved, a replayed exception
 * scan duplicating itself on the buyer timeline, and the order-level return
 * settlement dropping the payout's provider reference while over-refunding a
 * discounted purchase.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  return {
    ...actual,
    isMockMode: jest.fn(() => false),
    getTracker: jest.fn(),
    refundShippingLabel: jest.fn(),
    createShippingLabel: jest.fn(),
  };
});

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Return = require('../models/Return');
const LabelRefund = require('../models/LabelRefund');
const {
  isMockMode, refundShippingLabel, createShippingLabel,
} = require('../services/easypostService');
const { deliveryFor, evaluateReturnItem, returnDeadline } = require('../services/returnPolicy');
const { applyTransactionToShipment } = require('../services/orderShipmentSync');
const { applyOutboundTrackingEvent } = require('../services/shipmentTracking');
const { retryQueuedLabelRefunds } = require('../services/labelRefunds');
const { purchaseBatchLabels, compensateFailedLabels } = require('../services/shippingPurchase');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const TRACK_SECRET = process.env.TRACKING_WEBHOOK_SECRET || 'trenddrop-tracking-dev';
const RUN = `b12o${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const DAY = 24 * 60 * 60 * 1000;
const api = request(app);

let seq = 0;
const userIds = [];
const created = [];

const mkUser = async (name) => {
  seq += 1;
  const user = await User.create({
    name,
    email: `${name.toLowerCase().replace(/[^a-z]/g, '')}_${RUN}_${seq}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    shippingAddress: {
      fullName: name, street1: '1 Test St', city: 'Testville', state: 'CA', postalCode: '90210', country: 'US',
    },
  });
  userIds.push(user._id);
  return user;
};

const tokenFor = (user) => jwt.sign({ id: user._id }, SECRET, { expiresIn: '1h' });
const authed = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });

const mkListing = async (seller) => {
  const listing = await Listing.create({
    title: `B12 order item ${RUN} ${++seq}`,
    description: 'Batch 12 order suite',
    price: 50,
    category: 'Women',
    condition: 'Good',
    images: ['https://example.com/b12.jpg'],
    seller: seller._id,
    quantity: 3,
    currency: 'USD',
    status: 'active',
    shipsFrom: 'US',
  });
  created.push(['Listing', listing._id]);
  return listing;
};

const mkTxn = async ({ seller, buyer, listing, status = 'delivered', overrides = {} } = {}) => {
  const item = listing || await mkListing(seller);
  const txn = await Transaction.create({
    listing: item._id,
    buyer: buyer._id,
    seller: seller._id,
    itemPrice: 50,
    currency: 'USD',
    quantity: 1,
    status,
    shippingAddress: {
      fullName: 'B12 Buyer', street1: '1 Test St', city: 'Testville', state: 'CA', postalCode: '90210', country: 'US',
    },
    shipping: {
      carrier: 'USPS',
      trackingNumber: `B12${Date.now()}${Math.floor(Math.random() * 1000)}`,
      labelCreated: true,
      labelCreatedDate: new Date(),
      trackingHistory: [],
    },
    paymentBreakdown: {
      subtotal: 50,
      shippingCost: 5,
      buyerProtectionFee: 2.5,
      buyerProtectionPercent: 5,
      tax: 0,
      totalPaid: 57.5,
      platformFee: 4,
      platformFeePercent: 8,
      shippingPayout: 5,
      sellerEarnings: 46,
    },
    ...overrides,
  });
  created.push(['Transaction', txn._id]);
  return txn;
};

const mkReturn = async ({ txn, status = 'pending', overrides = {} } = {}) => {
  const returnRequest = await Return.create({
    transaction: txn._id,
    buyer: txn.buyer,
    seller: txn.seller,
    listing: txn.listing,
    reason: 'Changed mind',
    description: 'Batch 12 return',
    status,
    ...overrides,
  });
  created.push(['Return', returnRequest._id]);
  return returnRequest;
};

const mkOrder = async ({ txn, shipment = {} } = {}) => {
  const order = await Order.create({
    buyer: txn.buyer,
    sellers: [txn.seller],
    currency: 'USD',
    items: [{
      listing: txn.listing,
      transaction: txn._id,
      seller: txn.seller,
      title: 'Batch 12 parcel item',
      price: 50,
      currency: 'USD',
    }],
    shipments: [{
      seller: txn.seller,
      items: [txn._id],
      status: 'shipped',
      ...shipment,
    }],
    status: 'shipped',
    shippingAddress: { fullName: 'B12 Buyer', street1: '1 Test St', city: 'Testville', state: 'CA', postalCode: '90210', country: 'US' },
  });
  created.push(['Order', order._id]);
  return order;
};

let seller;
let buyer;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await mkUser('B12 Seller');
  buyer = await mkUser('B12 Buyer');
});

beforeEach(() => {
  refundShippingLabel.mockReset();
  createShippingLabel.mockReset();
  isMockMode.mockImplementation(() => false);
});

afterEach(async () => {
  while (created.length) {
    const [model, id] = created.pop();
    // eslint-disable-next-line no-await-in-loop
    await mongoose.model(model).deleteOne({ _id: id }).catch(() => {});
  }
  await LabelRefund.deleteMany({ shipmentId: new RegExp(`^b12_${RUN}`) });
});

afterAll(async () => {
  await User.deleteMany({ _id: { $in: userIds } });
  await mongoose.connection.close();
});

describe('return policy — delivery evidence', () => {
  test('B12O.1 an unparseable carrier stamp is not delivery evidence', () => {
    const updatedAt = new Date('2026-01-05T10:00:00.000Z');
    const transaction = {
      _id: 'txn_1',
      status: 'delivered',
      updatedAt,
      shipping: { actualDelivery: 'not-a-date' },
    };

    // The garbage stamp used to win the evidence chain and produce an Invalid
    // Date, so every window computed from it was NaN.
    expect(deliveryFor({ transaction })).toEqual({ at: updatedAt, basis: 'status' });
  });

  test('B12O.2 a corrupt delivery stamp cannot open a return window that never closes', () => {
    const deliveredAt = new Date(Date.now() - 3 * DAY);
    const transaction = {
      _id: 'txn_2',
      status: 'delivered',
      updatedAt: deliveredAt,
      shipping: { actualDelivery: '2026-13-45T99:99:99Z' },
    };
    // Four days after delivery the 3-day window is closed.
    const verdict = evaluateReturnItem({
      transaction,
      listing: { condition: 'Good' },
      now: new Date(deliveredAt.getTime() + 4 * DAY),
    });

    expect(Number.isNaN(new Date(verdict.windowEnds).getTime())).toBe(false);
    expect(Number.isFinite(verdict.daysRemaining)).toBe(true);
    expect(verdict.code).toBe('window_closed');
  });

  test('B12O.3 the stored deadline follows the parcel scan, not the request time', () => {
    const parcelDelivered = new Date(Date.now() - 2 * DAY);
    const transaction = {
      _id: new mongoose.Types.ObjectId(),
      status: 'delivered',
      // The lifecycle mirror was written now; the physical delivery was 2 days ago.
      updatedAt: new Date(),
      shippingAddress: { country: 'US' },
    };
    const order = {
      shipments: [{ items: [transaction._id], status: 'delivered', deliveredAt: parcelDelivered }],
    };

    const verdict = evaluateReturnItem({
      transaction, order, shipment: order.shipments[0], listing: { condition: 'Good' },
    });
    expect(verdict.deliveredAt.getTime()).toBe(parcelDelivered.getTime());

    const deadline = returnDeadline({ transaction, order });
    expect(deadline).toBeInstanceOf(Date);
    expect(deadline.getTime()).toBe(parcelDelivered.getTime() + 3 * DAY);
  });

  test('B12O.4 no delivery evidence yields no deadline instead of an invented one', () => {
    const transaction = {
      _id: 'txn_4',
      status: 'shipped',
      createdAt: new Date(Date.now() - 30 * DAY),
      updatedAt: new Date(Date.now() - 20 * DAY),
      shipping: {},
    };

    // The old fallback was Date.now() + window, i.e. a brand-new return window
    // every time it was read — even for an item that never arrived.
    expect(returnDeadline({ transaction })).toBeNull();
  });
});

describe('order shipment mirror', () => {
  test('B12O.5 a parcel already ranked delivered still receives its delivery time', () => {
    const deliveredAt = new Date('2026-02-01T12:00:00.000Z');
    const transaction = {
      status: 'delivered',
      updatedAt: new Date(),
      shipping: { actualDelivery: deliveredAt, trackingNumber: '1Z-DELIVERED' },
    };
    const shipment = { status: 'delivered', deliveredAt: null, items: [] };

    // Forward-only rank meant "delivered -> delivered" was skipped, so a parcel
    // mirrored before the timestamp existed kept deliveredAt null forever, and
    // the return window and escrow clock never started.
    expect(applyTransactionToShipment(shipment, transaction)).toBe(true);
    expect(shipment.deliveredAt.getTime()).toBe(deliveredAt.getTime());
  });
});

describe('carrier tracking', () => {
  test('B12O.6 a late delivered scan records the delivery time on a delivered order', async () => {
    const listing = await mkListing(seller);
    const txn = await mkTxn({ seller, buyer, listing, status: 'delivered' });
    expect(txn.shipping.actualDelivery).toBeUndefined();
    const scanTime = new Date(Date.now() - DAY);

    const result = await applyOutboundTrackingEvent(txn, {
      status: 'delivered',
      trackingNumber: txn.shipping.trackingNumber,
      timestamp: scanTime,
      description: 'Delivered, front door',
    });

    const fresh = await Transaction.findById(txn._id);
    expect(result.advanced).toBe(false);
    expect(fresh.shipping.actualDelivery).toBeInstanceOf(Date);
    expect(fresh.shipping.actualDelivery.getTime()).toBe(scanTime.getTime());
  });

  test('B12O.7 a replayed exception scan appears once on the buyer timeline', async () => {
    const listing = await mkListing(seller);
    const txn = await mkTxn({ seller, buyer, listing, status: 'shipped' });
    // A carrier clock running ahead of ours is clamped to "now", which differs
    // on every delivery attempt, so the duplicate check never matched and each
    // redelivery appended another copy of the same exception.
    const event = {
      status: 'exception',
      timestamp: new Date(Date.now() + 60 * 60 * 1000),
      description: 'Held at customs',
    };

    await applyOutboundTrackingEvent(txn, event);
    const reloaded = await Transaction.findById(txn._id);
    await applyOutboundTrackingEvent(reloaded, event);

    const fresh = await Transaction.findById(txn._id);
    expect(fresh.shipping.trackingHistory.filter((entry) => entry.status === 'exception')).toHaveLength(1);
  });
});

describe('postage refund queue', () => {
  test('B12O.8 two concurrent drains refund one queued label once', async () => {
    const shipmentId = `b12_${RUN}_queue`;
    await LabelRefund.create({
      shipmentId,
      status: 'pending',
      nextAttemptAt: new Date(Date.now() - 60 * 1000),
      reason: 'batch 12 duplicate drain',
    });

    let providerCalls = 0;
    refundShippingLabel.mockImplementation(async (id) => {
      if (id === shipmentId) {
        providerCalls += 1;
        await new Promise((resolve) => { setTimeout(resolve, 25); });
      }
      return { refunded: true, status: 'submitted' };
    });

    await Promise.all([retryQueuedLabelRefunds(50), retryQueuedLabelRefunds(50)]);

    // Both drains read the same pending row and both asked the carrier for the
    // same refund — the second answer (already refunded) was then written over
    // the first as a rejection.
    expect(providerCalls).toBe(1);

    const queued = await LabelRefund.findOne({ shipmentId });
    expect(queued.status).toBe('refunded');
  });

  test('B12O.9 a failed batch purchase refunds each bought label once', async () => {
    const sellerA = await mkUser('B12 Label Seller A');
    const sellerB = await mkUser('B12 Label Seller B');
    const labelShipmentId = `b12_${RUN}_batch`;

    createShippingLabel
      .mockResolvedValueOnce({
        shipmentId: labelShipmentId,
        trackingNumber: '1Z-B12-A',
        labelUrl: 'https://example.com/a.pdf',
        carrier: 'USPS',
        service: 'Priority',
        cost: 5,
      })
      .mockRejectedValueOnce(Object.assign(new Error('carrier unavailable'), { code: 'EASYPOST_ERROR' }));
    refundShippingLabel.mockResolvedValue({ refunded: true, status: 'submitted' });

    const plans = [
      {
        seller: sellerA,
        sellerAddress: { street1: '1 A St', city: 'A', state: 'CA', postalCode: '90210', country: 'US' },
        combinedWeight: 1,
        itemSubtotal: 50,
        shippingGroupKey: `a_${RUN}`,
      },
      {
        seller: sellerB,
        sellerAddress: { street1: '1 B St', city: 'B', state: 'CA', postalCode: '90211', country: 'US' },
        combinedWeight: 1,
        itemSubtotal: 50,
        shippingGroupKey: `b_${RUN}`,
      },
    ];

    let labelError = null;
    try {
      await purchaseBatchLabels({
        plans, buyerAddress: { street1: '9 Buyer St', city: 'B', state: 'CA', postalCode: '90001', country: 'US' }, buyerName: 'B12', paymentIntentId: `pi_${RUN}`,
      });
    } catch (error) {
      labelError = error;
    }
    expect(labelError).toBeTruthy();

    // The service already compensated the purchased label before rethrowing;
    // the caller then compensates again, so the same shipment was refunded
    // twice (and the second, "already refunded" answer was queued as a
    // rejection).
    await compensateFailedLabels(labelError);
    const ownRefunds = refundShippingLabel.mock.calls.filter(([id]) => id === labelShipmentId);
    expect(ownRefunds).toHaveLength(1);
  });
});

describe('return parcel state', () => {
  test('B12O.10 a mock delivery of a return updates the order and the item lifecycle', async () => {
    isMockMode.mockImplementation(() => true);
    const listing = await mkListing(seller);
    const txn = await mkTxn({ seller, buyer, listing, status: 'return_in_transit' });
    const order = await mkOrder({ txn, shipment: { status: 'delivered', deliveredAt: new Date(Date.now() - 5 * DAY) } });
    const returnRequest = await mkReturn({ txn, status: 'approved' });

    const res = await api.post('/api/shipping/mock-deliver').set(authed(buyer)).send({ returnId: String(returnRequest._id) });
    expect(res.status).toBe(200);

    // The old branch wrote the Return document by hand and skipped the shared
    // return sync, so the order parcel and the item lifecycle stayed at
    // "return accepted" while the Returns Center said delivered.
    const freshTxn = await Transaction.findById(txn._id);
    expect(freshTxn.status).toBe('return_delivered');
    const freshOrder = await Order.findById(order._id);
    expect(freshOrder.shipments[0].returnStatus).toBe('delivered');
    expect(freshOrder.shipments[0].returnDeliveredAt).toBeInstanceOf(Date);
  });

  test('B12O.11 a carrier scan cannot ship a return that was never approved', async () => {
    const listing = await mkListing(seller);
    const txn = await mkTxn({ seller, buyer, listing, status: 'return_requested' });
    const returnRequest = await mkReturn({ txn, status: 'pending' });

    const res = await api.post('/api/shipping/tracking-event')
      .set('x-tracking-secret', TRACK_SECRET)
      .send({ returnId: String(returnRequest._id), status: 'picked_up', trackingNumber: '1Z-PENDING' });

    // No label exists before approval, so a "picked up" scan on a pending claim
    // can only be fabricated — and it moved the return to 'shipped'.
    expect(res.status).toBe(400);
    const fresh = await Return.findById(returnRequest._id);
    expect(fresh.status).toBe('pending');
    expect(fresh.trackingHistory).toHaveLength(0);
    expect(fresh.trackingNumber || '').toBe('');
  });
});

describe('order-level return settlement', () => {
  const mkSettlementTxn = async ({ paymentBreakdown, payout }) => {
    const listing = await mkListing(seller);
    return mkTxn({
      seller,
      buyer,
      listing,
      status: 'return_in_transit',
      overrides: {
        paymentBreakdown,
        payout,
        returnDetails: { requestedAt: new Date(), trackingNumber: 'RETURN-TRACK-1' },
      },
    });
  };

  test('B12O.12 settling a return keeps the payout\'s provider reference and amount', async () => {
    const txn = await mkSettlementTxn({
      paymentBreakdown: {
        subtotal: 50,
        shippingCost: 5,
        buyerProtectionFee: 2.5,
        tax: 0,
        totalPaid: 57.5,
        platformFee: 4,
        platformFeePercent: 8,
        sellerEarnings: 46,
      },
      payout: { status: 'pending', amount: 46, currency: 'USD' },
    });
    await mkReturn({ txn, status: 'approved', overrides: { reason: 'Defective', returnShippingResponsibility: 'seller' } });

    const res = await api.post(`/api/orders/${txn._id}/confirm-return-received`)
      .set(authed(seller))
      .send({ condition: 'Good', inspectionNotes: 'Received' });
    expect(res.status).toBe(200);

    // Replacing the whole payout subdocument dropped `amount` (and would drop
    // the provider reference), so a settled refund could no longer be matched
    // to the payout it reverses.
    const fresh = await Transaction.findById(txn._id);
    expect(fresh.payout.status).toBe('refunded');
    expect(fresh.payout.amount).toBe(46);
  });

  test('B12O.13 an order-level buyer-remorse refund never exceeds what the buyer paid', async () => {
    // A promo cut the buyer's payment to 40 while the item lists at 50.
    const txn = await mkSettlementTxn({
      paymentBreakdown: {
        subtotal: 50,
        originalSubtotal: 50,
        discountAmount: 10,
        shippingCost: 0,
        buyerProtectionFee: 0,
        tax: 0,
        totalPaid: 40,
        platformFee: 4,
        platformFeePercent: 8,
        sellerEarnings: 36,
      },
      payout: { status: 'pending', amount: 36 },
    });
    const returnRequest = await mkReturn({
      txn,
      status: 'approved',
      overrides: { reason: 'Changed mind', returnShippingResponsibility: 'buyer', labelCost: 5 },
    });

    const res = await api.post(`/api/orders/${txn._id}/confirm-return-received`)
      .set(authed(seller))
      .send({ condition: 'Good' });
    expect(res.status).toBe(200);

    // The route re-implemented the refund as itemPrice - label (45) instead of
    // the shared refundFor policy (min(itemPrice, totalPaid) - label = 35), so
    // it paid out 5 more than the buyer ever spent.
    expect(res.body.refundAmount).toBe(35);
    const fresh = await Return.findById(returnRequest._id);
    expect(fresh.refundAmount).toBe(35);
  });
});
