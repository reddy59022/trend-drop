/**
 * R66 — defects in the order / payment / escrow money paths.
 *
 * D1  POST /api/transactions/offer/:offerId cast a malformed offer id straight
 *     into findById(), so a hostile id produced a CastError -> 500 instead of a
 *     400 (every sibling purchase route validates first).
 *
 * D2  POST /api/transactions/guest did the same with listingId: the guest path
 *     is unauthenticated, so any caller could turn a bad id into a 500.
 *
 * D3  POST /api/payments/cancel-payment failed OPEN when an intent carried
 *     neither metadata.buyerId nor metadata.guestEmail: `intentBuyerId ?
 *     mismatch : isGuestIntent` evaluated to false and ANY authenticated user
 *     could release a hold that was not theirs. Ownership must be proven, not
 *     assumed.
 *
 * D4  POST /api/escrow/initiate only refused an `active` escrow. A transaction
 *     whose escrow was already released/resolved could be re-opened, wiping the
 *     release conditions and creating a second settlement/refund path for money
 *     that had already moved.
 *
 * D5  POST /api/escrow/resolve-dispute had no claim: it read escrow.status,
 *     refunded at the provider, then wrote. Two concurrent admin resolutions
 *     both refunded the buyer and both restocked the listing. The dispute is now
 *     claimed atomically before any money moves, and released on failure so a
 *     provider outage stays retryable.
 *
 * D6  POST /api/payments/confirm never validated listingId, so a malformed one
 *     reached Listing.findById() -> CastError -> 500 while the buyer's
 *     authorization stayed stranded on their card.
 *
 * D7  POST /api/orders/:id/ship swallowed a failure from the transaction sync
 *     (`Transaction.updateMany`) and still answered 200 "shipped": the parcel
 *     read as dispatched while the sale stayed 'paid', so the buyer could cancel
 *     (and be refunded) an order that was already on its way.
 *
 * D8  Order.calculateBundleShipping([]) returned shippingCost -Infinity
 *     (Math.max() of an empty list), poisoning any empty-bundle quote.
 *
 * D9  createOrderForTransaction gave up on the first duplicate orderNumber
 *     (random 6-digit, unique index) and returned null, so a paid sale silently
 *     produced no order for the seller to ship from.
 *
 * D10 GET /api/orders was unbounded: every order a buyer/seller ever placed was
 *     loaded and fully populated into one response.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../config/payments', () => {
  const actual = jest.requireActual('../config/payments');
  return {
    ...actual,
    issueRefund: jest.fn(async () => ({ id: 're_r66_mock', status: 'succeeded' })),
    releaseAuthorization: jest.fn(async (id) => ({ id, status: 'canceled', released: true })),
  };
});

const app = require('../server');
const payments = require('../config/payments');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const { createOrderForTransaction } = require('../utils/orderFromTransaction');
const { getJwtSecret } = require('../config/security');
const { sellerReadyFields } = require('./support/sellerReady');

const JWT_SECRET = getJwtSecret();
const RUN = `r66_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const tokenFor = (user) => jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
const created = { users: [], listings: [], transactions: [], orders: [] };

const makeUser = async (label, extra = {}) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name: `R66 ${label}`,
    email: `r66_${label}_${RUN}_${Math.random().toString(36).slice(2, 8)}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    stats: { totalSales: 5, totalPurchases: 0, strikes: 0 },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    ...extra,
  });
  created.users.push(user._id);
  return { user, token: tokenFor(user) };
};

const makeListing = async (sellerId, extra = {}) => {
  const listing = await Listing.create({
    title: `R66 item ${RUN} ${Math.random().toString(36).slice(2, 6)}`,
    description: 'R66 fixture',
    price: 600,
    currency: 'USD',
    category: 'Men',
    condition: 'Good',
    images: ['https://example.com/r66.jpg'],
    seller: sellerId,
    shipsFrom: 'US',
    quantity: 0,
    quantitySold: 1,
    available: false,
    sold: true,
    status: 'active',
    ...extra,
  });
  created.listings.push(listing._id);
  return listing;
};

const makeTransaction = async ({ buyerId, sellerId, listingId, status = 'delivered', extra = {} }) => {
  const txn = await Transaction.create({
    listing: listingId,
    buyer: buyerId,
    seller: sellerId,
    itemPrice: 600,
    currency: 'USD',
    paymentBreakdown: { subtotal: 600, totalPaid: 600, sellerEarnings: 540 },
    status,
    ...extra,
  });
  created.transactions.push(txn._id);
  return txn;
};

const mockIntent = (id, metadata, status = 'requires_capture', amount = 60000) => {
  if (!global.__mockPaymentIntents) global.__mockPaymentIntents = {};
  global.__mockPaymentIntents[id] = { id, status, amount, currency: 'usd', client_secret: 'cs_r66', metadata };
  return id;
};

const waitUntil = async (predicate, timeoutMs = 4000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  await Order.deleteMany({ _id: { $in: created.orders } });
  await Transaction.deleteMany({ _id: { $in: created.transactions } });
  await Listing.deleteMany({ _id: { $in: created.listings } });
  await User.deleteMany({ _id: { $in: created.users } });
});

describe('R66 defects', () => {
  test('D1 offer purchase rejects a malformed offer id with 400, not a 500', async () => {
    const buyer = await makeUser('d1_buyer');
    const res = await request(app)
      .post('/api/transactions/offer/not-an-object-id')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid offer ID');
  });

  test('D2 guest checkout rejects a malformed listingId with 400', async () => {
    const res = await request(app)
      .post('/api/transactions/guest')
      .send({
        listingId: 'not-an-object-id',
        buyerEmail: `guest_${RUN}@test.com`,
        buyerName: 'Guest Buyer',
        shippingAddress: {
          fullName: 'Guest Buyer',
          street1: '1 Main St',
          city: 'Austin',
          state: 'TX',
          postalCode: '78701',
          country: 'US',
        },
      });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid listingId');
  });

  test('D3 cancel-payment refuses an intent whose owner cannot be proven', async () => {
    const buyer = await makeUser('d3_buyer');
    const intentId = mockIntent(`pi_r66_noowner_${RUN}`, {}, 'requires_capture', 5000);

    const res = await request(app)
      .post('/api/payments/cancel-payment')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: intentId });

    expect(res.status).toBe(403);
    expect(res.body.message).toBe('You are not authorized to cancel this payment');
    // The hold is untouched: nobody released money they could not prove was theirs.
    expect(global.__mockPaymentIntents[intentId].status).toBe('requires_capture');
  });

  test('D4 escrow cannot be re-opened once it has been released', async () => {
    const buyer = await makeUser('d4_buyer');
    const seller = await makeUser('d4_seller');
    const listing = await makeListing(seller.user._id);
    const txn = await makeTransaction({
      buyerId: buyer.user._id,
      sellerId: seller.user._id,
      listingId: listing._id,
      extra: { escrow: { status: 'released', amount: 600, releasedAt: new Date() } },
    });

    const res = await request(app)
      .post('/api/escrow/initiate')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ transactionId: String(txn._id), amount: 600 });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('already been settled');
    const fresh = await Transaction.findById(txn._id).lean();
    expect(fresh.escrow.status).toBe('released');
  });

  test('D5 concurrent escrow resolutions refund and restock exactly once', async () => {
    const admin = await makeUser('d5_admin', { role: 'admin' });
    const buyer = await makeUser('d5_buyer');
    const seller = await makeUser('d5_seller');
    const listing = await makeListing(seller.user._id);
    const intentId = mockIntent(`pi_r66_escrow_${RUN}`, {}, 'succeeded', 60000);
    const txn = await makeTransaction({
      buyerId: buyer.user._id,
      sellerId: seller.user._id,
      listingId: listing._id,
      extra: {
        paymentBreakdown: { subtotal: 600, totalPaid: 600, sellerEarnings: 540, paymentIntentId: intentId },
        escrow: { status: 'disputed', amount: 600, releaseConditions: { buyerConfirmed: false, sellerConfirmed: false } },
      },
    });

    payments.issueRefund.mockClear();
    // Hold the provider refund open so both requests are inside the route at
    // the same time: without a claim, both refund. (With the claim, the loser
    // is refused before it ever reaches the provider.)
    let releaseRefund;
    payments.issueRefund.mockImplementationOnce(() => new Promise((resolve) => {
      releaseRefund = () => resolve({ id: 're_r66_escrow', status: 'succeeded' });
    }));

    const resolve = () => request(app)
      .post('/api/escrow/resolve-dispute')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ transactionId: String(txn._id), resolution: 'release_to_buyer' });

    // `.then()` starts the request (supertest is lazy); keep both in flight.
    const first = resolve().then((r) => r);
    const second = resolve().then((r) => r);
    await waitUntil(() => Boolean(releaseRefund));
    if (releaseRefund) releaseRefund();
    const [a, b] = await Promise.all([first, second]);

    const statuses = [a.status, b.status];
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    // The loser sees either the claim conflict (409) or, if it read the
    // transaction after the claim, the closed state (400) — never a second 200.
    expect(statuses.filter((s) => s === 400 || s === 409)).toHaveLength(1);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    const fresh = await Listing.findById(listing._id).lean();
    expect(fresh.quantity).toBe(1);
  });

  test('D6 confirm rejects a malformed listingId and returns the stranded hold', async () => {
    const buyer = await makeUser('d6_buyer');
    const intentId = mockIntent(
      `pi_r66_confirm_${RUN}`,
      { buyerId: String(buyer.user._id), itemIds: 'not-an-object-id', totalUnits: '1' },
      'requires_capture',
      4700,
    );
    payments.releaseAuthorization.mockClear();

    const res = await request(app)
      .post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: intentId, listingId: 'not-an-object-id' });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid listingId');
    expect(res.body.paymentReleased).toBe(true);
    expect(payments.releaseAuthorization).toHaveBeenCalledWith(intentId);
  });

  test('D7 shipping is refused (and not recorded) when the ledger sync fails', async () => {
    const buyer = await makeUser('d7_buyer');
    const seller = await makeUser('d7_seller');
    const listing = await makeListing(seller.user._id);
    const txn = await makeTransaction({
      buyerId: buyer.user._id,
      sellerId: seller.user._id,
      listingId: listing._id,
      status: 'paid',
      extra: { shipping: { trackingNumber: 'TD-R66-TRACK', carrier: 'USPS' } },
    });
    const order = await Order.create({
      buyer: buyer.user._id,
      sellers: [seller.user._id],
      currency: 'USD',
      items: [{ listing: listing._id, transaction: txn._id, seller: seller.user._id, title: 'R66 item', price: 600, quantity: 1, currency: 'USD' }],
      shipments: [{ seller: seller.user._id, items: [txn._id], shippingCost: 5, currency: 'USD', labelStatus: 'created', status: 'pending' }],
      totals: { subtotal: 600, shipping: 5, protectionFees: 12, discounts: 0, total: 617 },
      payment: { paymentIntentId: `pi_r66_ship_${RUN}`, status: 'captured', currency: 'USD', totalHeld: 617 },
    });
    created.orders.push(order._id);

    const spy = jest.spyOn(Transaction, 'updateMany').mockRejectedValueOnce(new Error('ledger unavailable'));
    let res;
    try {
      res = await request(app)
        .post(`/api/orders/${order._id}/ship`)
        .set('Authorization', `Bearer ${seller.token}`)
        .send({ shipmentIndex: 0 });
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(502);
    const fresh = await Order.findById(order._id);
    expect(fresh.shipments[0].status).toBe('pending');
    expect(fresh.shipments[0].trackingNumber).toBe('');
    expect(fresh.status).not.toBe('shipped');
    const freshTxn = await Transaction.findById(txn._id).lean();
    expect(freshTxn.status).toBe('paid');
  });

  test('D8 an empty bundle quotes zero shipping instead of -Infinity', () => {
    const bundle = Order.calculateBundleShipping([]);
    expect(bundle.shippingCost).toBe(0);
    expect(bundle.savings).toBe(0);
    expect(bundle.perItemOriginal).toBe(0);
    expect(Number.isFinite(bundle.shippingCost)).toBe(true);
    expect(bundle.currency).toBe('USD');
  });

  test('D9 a duplicate order number retries instead of dropping the paid order', async () => {
    const buyer = await makeUser('d9_buyer');
    const seller = await makeUser('d9_seller');
    const listing = await makeListing(seller.user._id);
    const txn = await makeTransaction({
      buyerId: buyer.user._id,
      sellerId: seller.user._id,
      listingId: listing._id,
      status: 'paid',
    });

    const realCreate = Order.create.bind(Order);
    let attempts = 0;
    const spy = jest.spyOn(Order, 'create').mockImplementation((doc) => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(Object.assign(new Error('E11000 duplicate key error'), {
          code: 11000,
          keyPattern: { orderNumber: 1 },
        }));
      }
      return realCreate(doc);
    });

    let order;
    try {
      order = await createOrderForTransaction({
        transaction: txn,
        listing,
        buyerId: buyer.user._id,
        buyerName: 'R66 Buyer',
        buyerCountry: 'US',
        shippingAddress: { fullName: 'R66 Buyer', street1: '1 Main St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' },
      });
    } finally {
      spy.mockRestore();
    }

    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(order).toBeTruthy();
    expect(order.orderNumber).toMatch(/^TD-\d{6}$/);
    created.orders.push(order._id);
  });

  test('D10 the order list honours a bounded limit', async () => {
    const buyer = await makeUser('d10_buyer');
    const seller = await makeUser('d10_seller');
    const listing = await makeListing(seller.user._id);
    for (let i = 0; i < 3; i += 1) {
      const txn = await makeTransaction({
        buyerId: buyer.user._id,
        sellerId: seller.user._id,
        listingId: listing._id,
        status: 'paid',
      });
      const order = await Order.create({
        buyer: buyer.user._id,
        sellers: [seller.user._id],
        currency: 'USD',
        items: [{ listing: listing._id, transaction: txn._id, seller: seller.user._id, title: 'R66 item', price: 600, quantity: 1, currency: 'USD' }],
        shipments: [{ seller: seller.user._id, items: [txn._id], shippingCost: 5, currency: 'USD', status: 'pending' }],
        totals: { subtotal: 600, shipping: 5, protectionFees: 12, discounts: 0, total: 617 },
        payment: { paymentIntentId: `pi_r66_list_${RUN}_${i}`, status: 'captured', currency: 'USD', totalHeld: 617 },
      });
      created.orders.push(order._id);
    }

    const res = await request(app)
      .get('/api/orders?limit=2')
      .set('Authorization', `Bearer ${buyer.token}`);

    expect(res.status).toBe(200);
    expect(res.body.orders).toHaveLength(2);
  });
});
