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
const Payout = require('../models/Payout');
const ShippingInsurance = require('../models/ShippingInsurance');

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
let payoutA;
let payoutB;
let policyA;
let policyB;
let txnBCompleted;

const ADDRESS = {
  fullName: 'Isolation Buyer',
  street1: '9 Parcel Way',
  street2: 'Apt 2',
  city: 'Testville',
  state: 'CA',
  postalCode: '90211',
  country: 'US',
  phone: '+15550002222',
};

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
  shippingAddress: { ...ADDRESS },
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
    shippingAddress: { ...ADDRESS },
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

  // One payout and one insurance policy per seller: each is that seller's own
  // money, and neither may appear in the other seller's endpoints.
  payoutA = await Payout.create({
    seller: sellerA._id,
    transaction: txnA._id,
    listing: listingA._id,
    salePrice: 40,
    commissionAmount: 5,
    payoutAmount: 35,
    status: 'completed',
    currency: 'USD',
  });
  payoutB = await Payout.create({
    seller: sellerB._id,
    transaction: txnB._id,
    listing: listingB._id,
    salePrice: 80,
    commissionAmount: 5,
    payoutAmount: 75,
    status: 'pending',
    currency: 'USD',
  });
  policyA = await ShippingInsurance.create({
    transaction: txnA._id,
    seller: sellerA._id,
    itemValue: 40,
    premium: 2,
    currency: 'USD',
    status: 'active',
  });
  policyB = await ShippingInsurance.create({
    transaction: txnB._id,
    seller: sellerB._id,
    itemValue: 80,
    premium: 2,
    currency: 'USD',
    status: 'active',
  });

  // A completed sale for the OTHER seller, used to prove the payout-processing
  // endpoint refuses a seller acting on someone else's money.
  txnBCompleted = await Transaction.create({
    listing: listingB._id,
    buyer: buyer._id,
    seller: sellerB._id,
    itemPrice: 80,
    currency: 'USD',
    paymentBreakdown: {
      subtotal: 80, shippingCost: 5, buyerProtectionFee: 2, totalPaid: 87, platformFee: 5, sellerEarnings: 75,
    },
    status: 'completed',
    payout: { status: 'pending', transactionId: `pi_${RUN}_b_completed` },
  });

  // Each seller has their own sale notification; seller B's names B's listing.
  sellerA.notifications.push({ type: 'sale', listing: listingA._id, transaction: txnA._id, message: 'Your sale shipped', read: false });
  await sellerA.save();
  sellerB.notifications.push({ type: 'sale', listing: listingB._id, transaction: txnB._id, message: 'Your sale shipped', read: false });
  await sellerB.save();
});

const asSellerA = (path) => request(app).get(path).set('Authorization', `Bearer ${sellerAToken}`);
const asSellerAPost = (path, body) => request(app).post(path)
  .set('Authorization', `Bearer ${sellerAToken}`)
  .send(body || {});

/** No response body may carry seller B's item, parcel, return parcel or amount. */
const expectNoSellerBData = (body, label) => {
  const json = JSON.stringify(body);
  expect({ label, leak: json.includes(MARKERS.listingB) }).toEqual({ label, leak: false });
  expect({ label, leak: json.includes(MARKERS.txnB) }).toEqual({ label, leak: false });
  expect({ label, leak: json.includes(MARKERS.titleB) }).toEqual({ label, leak: false });
  expect({ label, leak: json.includes(MARKERS.outboundB) }).toEqual({ label, leak: false });
  expect({ label, leak: json.includes(MARKERS.returnB) }).toEqual({ label, leak: false });
};

/**
 * SELLER PAYLOAD CONTRACT (path-based)
 *
 * The isolation tests above prove today's fields are scoped. This guard keeps
 * it true as the API grows: every object a seller receives is described here,
 * field by field, all the way down. A field added anywhere — including inside
 * paymentBreakdown, shipping, payout, returnDetails, escrow, the addresses or a
 * tracking event — FAILS this test until it is consciously reviewed and added
 * to the spec, so a future cross-seller field cannot quietly ride along.
 *
 * The walker is exhaustive: an object it has no spec for is reported too, so a
 * brand-new nested object cannot slip through unaudited either.
 *
 * `cancellation`, `confirmation`, `buyer.email`, `buyer.avatar`,
 * `shippingAddress.phone` (order, transaction and every tracking address) and
 * `paymentIntentId` (order payment and transaction paymentBreakdown) are
 * deliberately absent: they are buyer-only and are stripped for sellers.
 */
const ADDRESS_WITHOUT_PHONE = ['fullName', 'street1', 'street2', 'city', 'state', 'postalCode', 'country'];
const ADDRESS_WITH_PHONE = [...ADDRESS_WITHOUT_PHONE, 'phone'];
const TRACKING_EVENT = ['_id', 'status', 'label', 'description', 'timestamp', 'location'];

// spec node: { fields, children } — `children` describes every nested object.
const fields = (list, children = {}) => ({ fields: list, children });
const collection = (spec) => ({ ...spec, array: true });

const SELLER_ORDER_SPEC = fields(
  [
    '_id', 'id', 'orderNumber', 'auction', 'buyer', 'sellers', 'currency',
    'items', 'shipments', 'totals', 'payment', 'status', 'shippingAddress',
    'createdAt', 'updatedAt', '__v', 'totalAmount', 'role', 'allowedActions',
  ],
  {
    buyer: fields(['_id', 'id', 'name']),
    shippingAddress: fields(ADDRESS_WITHOUT_PHONE),
    payment: fields(['status', 'currency', 'totalHeld', 'refundAmount']),
    totals: fields(['subtotal', 'shipping', 'protectionFees', 'discounts', 'total']),
    sellers: collection(fields(['_id', 'id', 'name', 'avatar'])),
    items: collection(fields(
      [
        '_id', 'listing', 'transaction', 'seller', 'title', 'price',
        'quantity', 'currency', 'image', 'condition', 'size', 'brand',
      ],
      {
        listing: fields(['_id', 'title', 'images', 'price', 'currency', 'brand', 'condition', 'size']),
        transaction: fields(
          [
            '_id', 'auction', 'autoTracking', 'buyer', 'buyerConfirmed', 'cancellation',
            'completionClaimedAt', 'completionProcessing', 'createdAt', 'currency',
            'dispute', 'disputeInfo', 'escrow', 'fraudFlag', 'isNegotiated', 'itemPrice',
            'listing', 'negotiatedPrice', 'offer', 'paymentBreakdown', 'payout', 'promoId',
            'quantity', 'refundClaimedAt', 'refundProcessing', 'refundReconciliationPending', 'returnClaimedAt',
            'returnDetails', 'returnProcessing', 'seller', 'sellerAddress', 'settlementAudit',
            'settlementHold', 'shipping', 'shippingAddress', 'status',
            'stripePaymentIntentId', 'updatedAt', 'vendorSplits', '__v', 'viewerRole',
            'sellerBreakdown',
          ],
          {
            autoTracking: fields(['attempts', 'enabled', 'lastChecked', 'nextCheck']),
            buyerConfirmed: fields(['confirmedAt', 'received']),
            fraudFlag: fields(['flagged', 'flaggedAt', 'flaggedBy', 'notes', 'reason']),
            sellerBreakdown: fields([
              'currency', 'itemPrice', 'platformFee', 'platformFeePercent', 'boostFee',
              'boostTier', 'boostTierLabel', 'shippingPayout', 'sellerPostageSubsidy',
              'shippingIncludedInEarnings', 'sellerEarnings', 'expectedEarnings',
              'residual', 'reconciled',
            ]),
            paymentBreakdown: fields([
              'accountCredit', 'accountCreditRestoredAt', 'accountCreditRestoredAmount',
              'accountCreditRestoredReason',
              'boostFee', 'boostTier', 'bundleDiscount', 'buyerProtectionFee',
              'buyerProtectionPercent', 'cashPaid', 'discountAmount', 'discountCurrency',
              'labelCost', 'originalSubtotal', 'platformFee', 'platformFeePercent',
              'postageVariance', 'promoCode', 'promoDiscount', 'refundedAt',
              'refundedCash', 'refundedCurrency', 'sellerCredit',
              'sellerEarnings', 'sellerPostageSubsidy', 'shippingCost', 'shippingPayout',
              'shippingQuoteAmount', 'shippingQuoteCarrier', 'shippingQuoteService',
              'shippingQuoteSource', 'subtotal', 'tax', 'totalPaid',
            ]),
            shipping: fields(
              [
                'actualDelivery', 'carrier', 'estimatedDelivery', 'labelCost',
                'labelCreated', 'labelCreatedDate', 'labelRefundPending',
                'labelRefundRequestedAt', 'labelRefundStatus', 'labelRefunded', 'labelUrl',
                'provider', 'rateId', 'service', 'shipmentId', 'trackerId',
                'trackingHistory', 'trackingNumber', 'trackingUrl', 'voided', 'voidedAt',
                'voidedBy', 'weight',
              ],
              { trackingHistory: collection(fields(TRACKING_EVENT)) },
            ),
            payout: fields(['method', 'processedAt', 'status', 'transactionId']),
            returnDetails: fields(
              [
                'acceptedAt', 'approvedAt', 'autoExpired', 'autoExpiredAt',
                'autoRefundReason', 'autoRefunded', 'autoRefundedAt', 'autoRejected',
                'autoRejectedAt', 'buyerPackingProof', 'buyerShippedAt', 'condition',
                'deadline', 'deliveredAt', 'description', 'inspectionNotes', 'reason',
                'receivedAt', 'refundAmount', 'rejectionReason', 'requestedAt', 'returnId',
                'returnShipDeadline', 'sellerInspectionProof', 'shippedAt', 'trackerId',
                'trackingHistory', 'trackingNumber', 'trackingStatus',
              ],
              { trackingHistory: collection(fields(TRACKING_EVENT)) },
            ),
            dispute: fields([
              'evidence', 'filedAt', 'filedBy', 'reason', 'resolution', 'resolvedAt',
              'responseDeadline',
            ]),
            disputeInfo: fields(
              [
                'closedAt', 'evidenceDueBy', 'feeAmount', 'feeCurrency', 'lostSettlement',
                'openedAt', 'reason', 'status', 'stripeDisputeId', 'wasReleased',
              ],
              { lostSettlement: fields(['earnings', 'refundAmount', 'released']) },
            ),
            settlementHold: fields(['reason', 'releaseAfter', 'releasedAt']),
            settlementAudit: fields(['blockers', 'earnings', 'evidence', 'reconciledAt', 'verdict']),
            escrow: fields(
              [
                'amount', 'dispute', 'initiatedAt', 'releaseConditions', 'releasedAt',
                'resolution', 'resolvedAt', 'resolvedBy', 'status',
              ],
              {
                dispute: fields(['disputedAt', 'disputedBy', 'evidence', 'reason']),
                releaseConditions: fields(['buyerConfirmed', 'inspectionPeriodDays', 'sellerConfirmed']),
              },
            ),
            shippingAddress: fields(ADDRESS_WITHOUT_PHONE),
            sellerAddress: fields(ADDRESS_WITH_PHONE),
            vendorSplits: collection(fields(['_id', 'seller', 'amount', 'commissionPercent', 'isPrimary'])),
          },
        ),
      },
    )),
    shipments: collection(fields(
      [
        '_id', 'seller', 'items', 'shipFromCountry', 'shippingCost',
        'quotedShippingCost', 'labelCost', 'postageVariance', 'currency',
        'labelStatus', 'status', 'trackingNumber', 'carrier', 'trackingUrl',
        'shippedAt', 'deliveredAt', 'labelUrl', 'returnStatus', 'returnTrackingStatus',
        'returnTrackingNumber', 'returnCarrier', 'returnTrackingUrl',
        'returnRequestedAt', 'returnShippedAt', 'returnDeliveredAt', 'returnTrackingHistory',
      ],
      { returnTrackingHistory: collection(fields(TRACKING_EVENT)) },
    )),
  },
);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Every path in the payload that the seller contract does not describe:
 * a field outside the spec, or an object/array-of-objects with no spec at all.
 */
const unlistedPayloadPaths = (order) => {
  const found = [];
  const walk = (node, spec, path) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      if (!spec || !spec.array) {
        if (node.some(isPlainObject)) found.push(`${path}[]`);
        return;
      }
      node.forEach((entry) => walk(entry, spec, `${path}[]`));
      return;
    }
    if (!isPlainObject(node)) return;
    if (!spec) {
      found.push(path);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const child = spec.children && spec.children[key];
      if (!spec.fields.includes(key)) found.push(`${path}.${key}`);
      walk(value, child, `${path}.${key}`);
    }
  };
  walk(order, SELLER_ORDER_SPEC, 'order');
  return [...new Set(found)].sort();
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

  test('ISO.11 payout dashboard, balance and processing stay inside the seller own money', async () => {
    const dash = await asSellerA('/api/payouts/dashboard');
    expect(dash.status).toBe(200);
    expectNoSellerBData(dash.body, 'payout dashboard');
    expect(dash.body.recentTransactions.map((p) => String(p._id))).toEqual([String(payoutA._id)]);
    expect(dash.body.payoutHistory.map((p) => String(p._id))).toEqual([String(payoutA._id)]);
    expect(dash.body.totalSalesCount).toBe(1);
    // Seller A's own money only: 40 sale = 5 platform + 35 payout (seller B
    // sold 80 with a 75 payout; none of that may reach these totals).
    expect(dash.body.totalSales).toBe(40);
    expect(dash.body.totalCommission).toBe(5);
    expect(dash.body.totalPayouts).toBe(35);

    const balance = await asSellerA('/api/payouts/balance');
    expect(balance.status).toBe(200);
    expectNoSellerBData(balance.body, 'payout balance');

    // A seller cannot cash out (or even read) another seller's completed sale.
    const processed = await asSellerAPost(`/api/payouts/process/${txnBCompleted._id}`);
    expect(processed.status).toBe(403);
    expectNoSellerBData(processed.body, 'foreign payout process');
  });

  test('ISO.12 insurance policies are per seller and cannot be claimed by another', async () => {
    const mine = await asSellerA('/api/shipping-insurance/my');
    expect(mine.status).toBe(200);
    expectNoSellerBData(mine.body, 'insurance my');
    expect(mine.body.policies.map((p) => String(p._id))).toEqual([String(policyA._id)]);

    const claim = await asSellerAPost(`/api/shipping-insurance/${policyB._id}/claim`, {
      reason: 'Item lost in transit',
      description: 'another seller policy',
    });
    expect(claim.status).toBe(403);
    expectNoSellerBData(claim.body, 'foreign insurance claim');

    const refund = await asSellerAPost(`/api/shipping-insurance/${policyB._id}/refund`, {});
    expect(refund.status).toBe(403);
    expectNoSellerBData(refund.body, 'foreign insurance refund');

    // The admin claim queue is not a seller surface.
    const queue = await asSellerA('/api/shipping-insurance/admin/claims');
    expect([401, 403]).toContain(queue.status);
  });

  test('ISO.13 escrow actions refuse a seller acting on another seller sale', async () => {
    const initiate = await asSellerAPost('/api/escrow/initiate', { transactionId: txnB._id, amount: 87 });
    expect(initiate.status).toBe(403);
    expectNoSellerBData(initiate.body, 'foreign escrow initiate');

    const confirmSeller = await asSellerAPost('/api/escrow/confirm-seller', { transactionId: txnB._id });
    expect(confirmSeller.status).toBe(403);
    expectNoSellerBData(confirmSeller.body, 'foreign escrow confirm-seller');

    const dispute = await asSellerAPost('/api/escrow/dispute', { transactionId: txnB._id, reason: 'not mine' });
    expect(dispute.status).toBe(403);
    expectNoSellerBData(dispute.body, 'foreign escrow dispute');

    const resolve = await asSellerAPost('/api/escrow/resolve-dispute', { transactionId: txnB._id, resolution: 'release_to_seller' });
    expect(resolve.status).toBe(403);
    expectNoSellerBData(resolve.body, 'foreign escrow resolve');
  });

  test('ISO.14 analytics and seller dashboards aggregate only the seller own sales', async () => {
    const analytics = await asSellerA('/api/analytics/dashboard');
    expect(analytics.status).toBe(200);
    expectNoSellerBData(analytics.body, 'analytics dashboard');
    expect(analytics.body.totalTransactions).toBe(1);
    expect(analytics.body.recentTransactions.map((t) => String(t._id))).toEqual([String(txnA._id)]);

    const sales = await asSellerA('/api/analytics/sales');
    expect(sales.status).toBe(200);
    expectNoSellerBData(sales.body, 'analytics sales');

    const meDashboard = await asSellerA('/api/users/me/dashboard');
    expect(meDashboard.status).toBe(200);
    expectNoSellerBData(meDashboard.body, 'users/me dashboard');

    const sellerStatus = await asSellerA('/api/seller/status');
    expect(sellerStatus.status).toBe(200);
    expectNoSellerBData(sellerStatus.body, 'seller status');
  });

  test('ISO.15 sellers get the buyer name but never the buyer email', async () => {
    const sellerOrder = await asSellerA(`/api/orders/${order._id}`);
    expect(sellerOrder.status).toBe(200);
    expect(sellerOrder.body.order.buyer.name).toBe('Isolation Buyer');
    expect(sellerOrder.body.order.buyer.email).toBeUndefined();
    expect(JSON.stringify(sellerOrder.body)).not.toContain(buyer.email);

    const sellerList = await asSellerA('/api/orders');
    const listed = sellerList.body.orders.find((o) => String(o._id) === String(order._id));
    expect(listed.buyer.name).toBe('Isolation Buyer');
    expect(listed.buyer.email).toBeUndefined();

    const sellerTxn = await asSellerA(`/api/transactions/${txnA._id}`);
    expect(sellerTxn.status).toBe(200);
    expect(sellerTxn.body.buyer.name).toBe('Isolation Buyer');
    expect(sellerTxn.body.buyer.email).toBeUndefined();

    // The buyer keeps their own contact details on their own payloads.
    const buyerOrder = await request(app).get(`/api/orders/${order._id}`).set('Authorization', `Bearer ${buyerToken}`);
    expect(buyerOrder.body.order.buyer.email).toBe(buyer.email);

    const buyerTxn = await request(app).get(`/api/transactions/${txnA._id}`).set('Authorization', `Bearer ${buyerToken}`);
    expect(buyerTxn.body.buyer.email).toBe(buyer.email);
  });

  test('ISO.16 seller payloads carry only the fields a seller genuinely needs', async () => {
    const detail = await asSellerA(`/api/orders/${order._id}`);
    expect(detail.status).toBe(200);
    const body = detail.body.order;

    // Membership: the seller list exists for "am I a seller on this order", so
    // a seller gets their own entry — never the other sellers' names or ids.
    expect(body.sellers).toHaveLength(1);
    expect(String(body.sellers[0]._id)).toBe(String(sellerA._id));
    expect(JSON.stringify(body)).not.toContain(String(sellerB._id));
    expect(JSON.stringify(body)).not.toContain('Isolation Seller B');

    // Buyer: the name is the counterparty identity every seller sale view shows;
    // email and avatar are not read by any seller screen.
    expect(body.buyer.name).toBe('Isolation Buyer');
    expect(String(body.buyer._id)).toBe(String(buyer._id));
    expect(body.buyer.email).toBeUndefined();
    expect(body.buyer.avatar).toBeUndefined();

    // Delivery address: needed to ship the parcel, so it stays...
    expect(body.shippingAddress.fullName).toBe(ADDRESS.fullName);
    expect(body.shippingAddress.street1).toBe(ADDRESS.street1);
    expect(body.shippingAddress.street2).toBe(ADDRESS.street2);
    expect(body.shippingAddress.postalCode).toBe(ADDRESS.postalCode);
    expect(body.shippingAddress.country).toBe(ADDRESS.country);
    // ...but the buyer's phone number is not (the platform buys the label).
    expect(body.shippingAddress.phone).toBeUndefined();

    // Buyer-facing confirmation bookkeeping is not a seller field.
    expect(body.confirmation).toBeUndefined();

    // The order list applies the identical scoping.
    const list = await asSellerA('/api/orders');
    const listed = list.body.orders.find((o) => String(o._id) === String(order._id));
    expect(listed.sellers).toHaveLength(1);
    expect(String(listed.sellers[0]._id)).toBe(String(sellerA._id));
    expect(listed.buyer.avatar).toBeUndefined();
    expect(listed.shippingAddress.phone).toBeUndefined();
    expect(listed.confirmation).toBeUndefined();

    // Seller B is the mirror image.
    const asB = await request(app).get(`/api/orders/${order._id}`).set('Authorization', `Bearer ${sellerBToken}`);
    expect(asB.body.order.sellers).toHaveLength(1);
    expect(String(asB.body.order.sellers[0]._id)).toBe(String(sellerB._id));
    expect(JSON.stringify(asB.body.order)).not.toContain(String(sellerA._id));
  });

  test('ISO.17 the buyer keeps the roster, own contact details and delivery phone', async () => {
    const res = await request(app).get(`/api/orders/${order._id}`).set('Authorization', `Bearer ${buyerToken}`);
    expect(res.status).toBe(200);
    const body = res.body.order;
    // The buyer needs to know who fulfilled the order.
    expect(body.sellers.map((s) => String(s._id)).sort())
      .toEqual([String(sellerA._id), String(sellerB._id)].sort());
    expect(body.sellers.map((s) => s.name)).toEqual(expect.arrayContaining(['Isolation Seller A', 'Isolation Seller B']));
    // ...and keeps their own contact details and delivery phone.
    expect(body.buyer.email).toBe(buyer.email);
    expect(body.shippingAddress.phone).toBe(ADDRESS.phone);
    expect(body.confirmation).toBeDefined();
  });

  test('ISO.18 a new order payload field fails the seller contract until allowlisted', async () => {
    if (process.env.DUMP_SELLER_PAYLOAD_KEYS) {
      const res = await asSellerA(`/api/orders/${order._id}`);
      const o = res.body.order;
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({
        order: Object.keys(o),
        buyer: Object.keys(o.buyer || {}),
        shippingAddress: Object.keys(o.shippingAddress || {}),
        payment: Object.keys(o.payment || {}),
        totals: Object.keys(o.totals || {}),
        seller: Object.keys((o.sellers || [])[0] || {}),
        item: Object.keys((o.items || [])[0] || {}),
        itemListing: Object.keys(((o.items || [])[0] || {}).listing || {}),
        shipment: Object.keys((o.shipments || [])[0] || {}),
        transaction: Object.keys(((o.items || [])[0] || {}).transaction || {}),
      }, null, 2));
    }

    const detail = await asSellerA(`/api/orders/${order._id}`);
    expect(detail.status).toBe(200);
    expect(unlistedPayloadPaths(detail.body.order)).toEqual([]);

    const list = await asSellerA('/api/orders');
    const listed = list.body.orders.find((o2) => String(o2._id) === String(order._id));
    expect(unlistedPayloadPaths(listed)).toEqual([]);

    // The guard has teeth at every depth: a field that is not described is
    // reported with its full path, which is what makes a future cross-seller
    // field fail this suite — including one nested inside a money envelope.
    const grown = JSON.parse(JSON.stringify(detail.body.order));
    grown.buyer.phone = '+15550001111';
    grown.items[0].listing.sellerAddress = 'leak';
    const txn = grown.items[0].transaction;
    txn.paymentBreakdown = txn.paymentBreakdown || {};
    txn.payout = txn.payout || {};
    txn.returnDetails = txn.returnDetails || {};
    txn.shippingAddress.phone = '+15550001111';
    txn.paymentBreakdown.platformFeeLeak = 1;
    txn.payout.sellerLeak = 'leak';
    txn.returnDetails.trackingHistory = [{ status: 'in_transit', internalNote: 'leak' }];
    txn.surpriseEnvelope = { anything: true };
    expect(unlistedPayloadPaths(grown)).toEqual([
      'order.buyer.phone',
      'order.items[].listing.sellerAddress',
      'order.items[].transaction.paymentBreakdown.platformFeeLeak',
      'order.items[].transaction.payout.sellerLeak',
      'order.items[].transaction.returnDetails.trackingHistory[].internalNote',
      'order.items[].transaction.shippingAddress.phone',
      'order.items[].transaction.surpriseEnvelope',
    ]);

    // Fields the buyer proves are hidden at every level for a seller, while the
    // seller's own money breakdown survives intact.
    expect(detail.body.order.items[0].transaction.shippingAddress.phone).toBeUndefined();
    expect(detail.body.order.items[0].transaction.shippingAddress.street1).toBe(ADDRESS.street1);
    expect(detail.body.order.items[0].transaction.paymentBreakdown.paymentIntentId).toBeUndefined();
    expect(detail.body.order.items[0].transaction.paymentBreakdown.sellerEarnings).toBeDefined();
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
