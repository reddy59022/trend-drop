/**
 * RETURN SHIPMENT PARITY — buyer and seller read one return parcel status.
 *
 * The return flow used to update the Return document (Returns Center) and,
 * partially, the transaction. An order's consolidated parcel knew nothing about
 * the return, so the two sides could see different shipment states. These tests
 * pin the shared transition: Return + Transaction + Order parcel move together,
 * forward-only, for every seller parcel on the order.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Return = require('../models/Return');
const Order = require('../models/Order');
const { orderStates } = require('../config/orderLifecycle');
const {
  recordReturnTrackingEvent,
  syncActiveReturnShipments,
} = require('../services/returnShipmentSync');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const WEBHOOK_SECRET = process.env.TRACKING_WEBHOOK_SECRET || 'trenddrop-tracking-dev';
const RUN = `rs_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

let buyer;
let seller;
let seller2;
let buyerToken;
let sellerToken;
let seller2Token;
let order;
let returnRequest;
let returnTxn;
let otherTxn;
const userIds = [];
const listingIds = [];
const transactionIds = [];
const returnIds = [];
const orderIds = [];

const mkUser = async (name, slug) => {
  const user = await User.create({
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
  userIds.push(user._id);
  return user;
};

const mkListing = async (owner, title) => {
  const listing = await Listing.create({
    seller: owner._id,
    title: `${title} ${RUN}`,
    description: 'd',
    price: 50,
    category: 'Men',
    condition: 'New with tags',
    available: true,
    sold: false,
    quantity: 3,
    shipsFrom: 'US',
    currency: 'USD',
  });
  listingIds.push(listing._id);
  return listing;
};

const mkTxn = async (owner, listing, status) => {
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: owner._id,
    itemPrice: 50,
    currency: 'USD',
    paymentBreakdown: {
      subtotal: 50, shippingCost: 5, buyerProtectionFee: 2.5, buyerProtectionPercent: 5,
      tax: 0, totalPaid: 57.5, platformFee: 4, platformFeePercent: 8,
      shippingPayout: 5, sellerEarnings: 46,
    },
    shippingAddress: { fullName: 'Return Buyer', street1: '1 St', city: 'C', state: 'S', postalCode: '00000', country: 'US' },
    shipping: { carrier: 'USPS', trackingNumber: `OUT-${RUN}`, labelCreated: true, labelCreatedDate: new Date() },
    status,
    payout: { status: 'pending', transactionId: `pi_${RUN}_${Math.random().toString(36).slice(2, 6)}` },
  });
  transactionIds.push(txn._id);
  return txn;
};

const orderAs = async (token) => {
  const res = await request(app).get(`/api/orders/${order._id}`).set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return res.body.order;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  buyer = await mkUser('Return Buyer', 'buyer');
  seller = await mkUser('Return Seller One', 'seller1');
  seller2 = await mkUser('Return Seller Two', 'seller2');
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '30d' });
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });
  seller2Token = jwt.sign({ id: seller2._id }, SECRET, { expiresIn: '30d' });

  const listingA = await mkListing(seller, 'Return jacket');
  const listingB = await mkListing(seller2, 'Return tote');
  returnTxn = await mkTxn(seller, listingA, orderStates.RETURN_ACCEPTED);
  otherTxn = await mkTxn(seller2, listingB, orderStates.DELIVERED);

  order = await Order.create({
    buyer: buyer._id,
    sellers: [seller._id, seller2._id],
    currency: 'USD',
    items: [
      {
        listing: listingA._id,
        transaction: returnTxn._id,
        seller: seller._id,
        title: 'Return jacket',
        price: 50,
        quantity: 1,
      },
      {
        listing: listingB._id,
        transaction: otherTxn._id,
        seller: seller2._id,
        title: 'Return tote',
        price: 50,
        quantity: 1,
      },
    ],
    shipments: [
      {
        seller: seller._id,
        items: [returnTxn._id],
        status: 'delivered',
        trackingNumber: `OUT-${RUN}`,
        carrier: 'USPS',
        deliveredAt: new Date(),
      },
      {
        seller: seller2._id,
        items: [otherTxn._id],
        status: 'delivered',
        trackingNumber: `OUT2-${RUN}`,
        carrier: 'UPS',
        deliveredAt: new Date(),
      },
    ],
    totals: { subtotal: 100, shipping: 10, protectionFees: 5, discounts: 0, total: 115 },
    payment: { status: 'captured', currency: 'USD', totalHeld: 115 },
  });
  orderIds.push(order._id);

  returnRequest = await Return.create({
    transaction: returnTxn._id,
    buyer: buyer._id,
    seller: seller._id,
    listing: listingA._id,
    reason: 'Defective',
    status: 'approved',
    trackingStatus: 'label_created',
    returnTrackingNumber: `RET-${RUN}`,
    labelCarrier: 'USPS',
  });
  returnIds.push(returnRequest._id);

  returnTxn.returnDetails = {
    ...returnTxn.returnDetails,
    returnId: returnRequest._id,
    trackingNumber: `RET-${RUN}`,
    buyerShippedAt: new Date(),
  };
  await returnTxn.save();
});

afterAll(async () => {
  await Order.deleteMany({ _id: { $in: orderIds } });
  await Return.deleteMany({ _id: { $in: returnIds } });
  await Transaction.deleteMany({ _id: { $in: transactionIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
  await mongoose.connection.close();
});

describe('RTS · one return shipment status for buyer and seller', () => {
  test('RTS.1 a carrier pickup advances the Return, transaction and order parcel alike', async () => {
    await recordReturnTrackingEvent({
      returnRequest,
      transaction: returnTxn,
      status: 'picked_up',
      trackingNumber: `RET-${RUN}`,
      description: 'Picked up by carrier',
    });

    const freshReturn = await Return.findById(returnRequest._id);
    const freshTxn = await Transaction.findById(returnTxn._id);
    const freshOrder = await Order.findById(order._id);

    expect(freshReturn.status).toBe('shipped');
    expect(freshReturn.trackingStatus).toBe('picked_up');
    expect(freshTxn.status).toBe(orderStates.RETURN_IN_TRANSIT);
    expect(freshTxn.returnDetails.trackingStatus).toBe('picked_up');

    const parcel = freshOrder.shipments.find((shipment) => String(shipment.seller) === String(seller._id));
    expect(parcel.returnStatus).toBe('shipped');
    expect(parcel.returnTrackingStatus).toBe('picked_up');
    expect(parcel.returnTrackingNumber).toBe(`RET-${RUN}`);
    expect(parcel.returnShippedAt).toBeTruthy();
  });

  test('RTS.2 buyer and seller receive identical parcel return state from the order API', async () => {
    const asBuyer = await orderAs(buyerToken);
    const asSeller = await orderAs(sellerToken);

    const buyerParcel = asBuyer.shipments.find((shipment) => String(shipment.seller?._id || shipment.seller) === String(seller._id));
    const sellerParcel = asSeller.shipments.find((shipment) => String(shipment.seller?._id || shipment.seller) === String(seller._id));

    expect(buyerParcel.returnStatus).toBe('shipped');
    expect(buyerParcel.returnTrackingStatus).toBe('picked_up');
    expect(buyerParcel.returnTrackingNumber).toBe(`RET-${RUN}`);
    expect({
      returnStatus: sellerParcel.returnStatus,
      returnTrackingStatus: sellerParcel.returnTrackingStatus,
      returnTrackingNumber: sellerParcel.returnTrackingNumber,
      returnShippedAt: sellerParcel.returnShippedAt,
    }).toEqual({
      returnStatus: buyerParcel.returnStatus,
      returnTrackingStatus: buyerParcel.returnTrackingStatus,
      returnTrackingNumber: buyerParcel.returnTrackingNumber,
      returnShippedAt: buyerParcel.returnShippedAt,
    });
  });

  test('RTS.3 a delivery scan backfills every milestone and reaches both views', async () => {
    await recordReturnTrackingEvent({
      returnRequest,
      transaction: returnTxn,
      status: 'delivered',
      trackingNumber: `RET-${RUN}`,
      description: 'Delivered to seller',
    });

    const freshReturn = await Return.findById(returnRequest._id);
    const freshTxn = await Transaction.findById(returnTxn._id);
    const freshOrder = await Order.findById(order._id);

    expect(freshReturn.status).toBe('delivered');
    expect(freshReturn.trackingStatus).toBe('delivered');
    expect(freshReturn.trackingHistory.map((event) => event.status)).toEqual([
      'picked_up', 'in_transit', 'in_transit_local', 'out_for_delivery', 'delivered',
    ]);
    expect(freshTxn.status).toBe(orderStates.RETURN_DELIVERED);

    const parcel = freshOrder.shipments.find((shipment) => String(shipment.seller) === String(seller._id));
    expect(parcel.returnStatus).toBe('delivered');
    expect(parcel.returnDeliveredAt).toBeTruthy();
    expect(parcel.returnTrackingHistory.map((event) => event.status)).toEqual([
      'picked_up', 'in_transit', 'in_transit_local', 'out_for_delivery', 'delivered',
    ]);

    const asBuyer = await orderAs(buyerToken);
    const asSeller = await orderAs(sellerToken);
    expect(asBuyer.shipments.find((s) => String(s.seller?._id || s.seller) === String(seller._id)).returnStatus).toBe('delivered');
    expect(asSeller.shipments.find((s) => String(s.seller?._id || s.seller) === String(seller._id)).returnStatus).toBe('delivered');
  });

  test('RTS.4 a late out-of-order scan cannot move a delivered return backwards', async () => {
    await recordReturnTrackingEvent({
      returnRequest,
      transaction: returnTxn,
      status: 'in_transit',
      trackingNumber: `RET-${RUN}`,
    });

    const freshReturn = await Return.findById(returnRequest._id);
    const freshOrder = await Order.findById(order._id);
    const parcel = freshOrder.shipments.find((shipment) => String(shipment.seller) === String(seller._id));

    expect(freshReturn.trackingStatus).toBe('delivered');
    expect(freshReturn.trackingHistory).toHaveLength(5);
    expect(parcel.returnStatus).toBe('delivered');
    expect(parcel.returnTrackingHistory).toHaveLength(5);
  });

  test('RTS.5 the carrier webhook path mirrors the return onto every viewer parcel', async () => {
    const secondReturn = await Return.create({
      transaction: otherTxn._id,
      buyer: buyer._id,
      seller: seller2._id,
      listing: otherTxn.listing,
      reason: 'Changed mind',
      status: 'approved',
      trackingStatus: 'label_created',
      returnTrackingNumber: `RET2-${RUN}`,
      labelCarrier: 'UPS',
    });
    returnIds.push(secondReturn._id);
    otherTxn.returnDetails = {
      ...otherTxn.returnDetails,
      returnId: secondReturn._id,
      trackingNumber: `RET2-${RUN}`,
      buyerShippedAt: new Date(),
    };
    await otherTxn.save();

    const res = await request(app)
      .post('/api/shipping/tracking-event')
      .set('x-tracking-secret', WEBHOOK_SECRET)
      .send({
        returnId: secondReturn._id,
        status: 'out_for_delivery',
        trackingNumber: `RET2-${RUN}`,
        description: 'Out for delivery to seller',
      });
    expect(res.status).toBe(200);

    const freshOrder = await Order.findById(order._id);
    const parcel = freshOrder.shipments.find((shipment) => String(shipment.seller) === String(seller2._id));
    expect(parcel.returnStatus).toBe('out_for_delivery');
    expect(parcel.returnTrackingNumber).toBe(`RET2-${RUN}`);
    expect(parcel.returnTrackingHistory.map((event) => event.status)).toEqual([
      'picked_up', 'in_transit', 'in_transit_local', 'out_for_delivery',
    ]);

    const asBuyer = await orderAs(buyerToken);
    // The parcel belongs to seller 2, so seller 2 is the seller who must see the
    // same return status the buyer sees.
    const asOwningSeller = await orderAs(seller2Token);
    const buyerParcel = asBuyer.shipments.find((s) => String(s.seller?._id || s.seller) === String(seller2._id));
    const sellerParcel = asOwningSeller.shipments.find((s) => String(s.seller?._id || s.seller) === String(seller2._id));
    expect(buyerParcel.returnStatus).toBe('out_for_delivery');
    expect(sellerParcel.returnStatus).toBe(buyerParcel.returnStatus);
    expect(sellerParcel.returnTrackingStatus).toBe(buyerParcel.returnTrackingStatus);

    // The other seller on the order never receives seller 2's parcel, so its
    // outbound tracking and return tracking stay private to seller 2.
    const asOtherSeller = await orderAs(sellerToken);
    expect(asOtherSeller.shipments.some((s) => String(s.seller?._id || s.seller) === String(seller2._id))).toBe(false);
    expect(JSON.stringify(asOtherSeller.shipments)).not.toContain(`RET2-${RUN}`);
  });

  test('RTS.6 the daily reconciliation backfills parcels whose mirror write was missed', async () => {
    await Order.updateOne(
      { _id: order._id, 'shipments.seller': seller._id },
      {
        $set: {
          'shipments.$.returnStatus': '',
          'shipments.$.returnTrackingStatus': '',
          'shipments.$.returnTrackingNumber': '',
        },
      },
    );

    const summary = await syncActiveReturnShipments();
    expect(summary.scanned).toBeGreaterThanOrEqual(2);

    const freshOrder = await Order.findById(order._id);
    const parcel = freshOrder.shipments.find((shipment) => String(shipment.seller) === String(seller._id));
    expect(parcel.returnStatus).toBe('delivered');
    expect(parcel.returnTrackingNumber).toBe(`RET-${RUN}`);
  });
});
