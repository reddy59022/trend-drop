/**
 * R65 — order/ledger money correctness.
 *
 * O1 Every purchase path must build the same consolidated order, and its
 *    `payment` block describes the CARD CHARGE: the platform captures in USD, so
 *    the amount and its currency come from the same world on a euro sale too.
 *
 * O2 Guest checkout created a transaction and NO order, so the seller had money
 *    and nothing to ship from (the Orders flow ships a shipment on an order) and
 *    the buyer's purchase never appeared in order history.
 *
 * O3 A seller received their market-currency share of the order labelled with the
 *    card-charge currency: a €80 line of a €200 order arrived as "86.96" units of
 *    USD. The share is now taken from the held amount itself, preserving ratio,
 *    currency and the refunded figure.
 *
 * O4 `payment.refundAmount` accumulated market-currency refunds into a
 *    USD-denominated record, so a fully refunded euro order read as
 *    under-refunded forever. It is converted to the payment currency now, and a
 *    retried sync cannot count the same refund twice.
 *
 * O5 A deleted counterparty populates to null; reading `_id` off it threw a 500
 *    and the surviving party could not open their own order or receipt.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Order = require('../models/Order');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const { getJwtSecret } = require('../config/security');
const { toUsdAmount } = require('../config/currencies');
const { buildOrderForTransaction, createOrderForTransaction } = require('../utils/orderFromTransaction');
const { scopeOrderPaymentForViewer } = require('../utils/orderView');
const { syncOrderFromTransaction } = require('../routes/orderLifecycle');

const JWT_SECRET = getJwtSecret();
const RUN = `r65_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const round2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

const makeUser = async (label, extra = {}) => {
  const user = await User.create({
    name: `R65 ${label}`,
    email: `r65_${label}_${RUN}_${Math.random().toString(36).slice(2, 8)}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    ...extra,
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const fakeListing = (sellerId, extra = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  seller: sellerId,
  title: 'R65 wool coat',
  price: 100,
  currency: 'EUR',
  images: ['https://example.com/coat.jpg'],
  condition: 'Good',
  size: 'M',
  brand: 'R65',
  ...extra,
});

const fakeTransaction = (extra = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  itemPrice: 100,
  currency: 'EUR',
  paymentBreakdown: {
    subtotal: 100,
    shippingCost: 12,
    buyerProtectionFee: 5,
    totalPaid: 117,
    paymentIntentId: `pi_r65_${Date.now()}`,
  },
  ...extra,
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('O1 — the order records the card charge in USD, the sale in the market currency', () => {
  test('a euro purchase keeps euro totals and a USD payment record', async () => {
    const seller = await makeUser('o1seller');
    const listing = fakeListing(seller.user._id);
    const transaction = fakeTransaction();
    const buyerId = new mongoose.Types.ObjectId();

    const order = buildOrderForTransaction({
      transaction,
      listing,
      buyerId,
      buyerName: 'R65 Buyer',
      buyerCountry: 'DE',
      shippingAddress: { city: 'Berlin', postalCode: '10115', country: 'DE' },
    });

    expect(order.currency).toBe('EUR');
    expect(order.totals.total).toBe(117);
    expect(order.items[0].currency).toBe('EUR');
    expect(order.shipments[0].currency).toBe('EUR');

    // The card was captured in USD; the record must say so, with the converted
    // amount — not "117 USD" for a €117 charge.
    expect(order.payment.currency).toBe('USD');
    expect(order.payment.totalHeld).toBe(round2(toUsdAmount(117, 'EUR')));
    expect(order.payment.totalHeld).not.toBe(117);
    expect(order.payment.status).toBe('captured');
    expect(order.payment.paymentIntentId).toBe(transaction.paymentBreakdown.paymentIntentId);
  });
});

describe('O2 — every captured purchase gets a consolidated order', () => {
  test('the shared builder persists an order the seller can ship from', async () => {
    const seller = await makeUser('o2seller');
    const buyer = await makeUser('o2buyer');
    const listing = await Listing.create({
      title: `R65 guest ${RUN}`,
      description: 'r65',
      price: 50,
      currency: 'USD',
      category: 'Men',
      size: 'M',
      condition: 'Good',
      images: ['https://example.com/r65.jpg'],
      seller: seller.user._id,
      available: true,
      quantity: 5,
      shipsFrom: 'US',
    });
    const transaction = await Transaction.create({
      listing: listing._id,
      buyer: buyer.user._id,
      seller: seller.user._id,
      itemPrice: 50,
      currency: 'USD',
      status: 'paid',
      quantity: 1,
      paymentBreakdown: {
        subtotal: 50, shippingCost: 5, buyerProtectionFee: 3, totalPaid: 58,
        platformFee: 4, platformFeePercent: 8, sellerEarnings: 46, sellerCredit: 46,
        paymentIntentId: `pi_r65_guest_${Date.now()}`,
      },
    });

    const order = await createOrderForTransaction({
      transaction,
      listing,
      buyerId: buyer.user._id,
      buyerName: buyer.user.name,
      buyerCountry: 'US',
      shippingAddress: { fullName: buyer.user.name, street1: '1 R65 Way', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' },
    });

    expect(order).toBeTruthy();
    const stored = await Order.findById(order._id).lean();
    expect(String(stored.items[0].transaction)).toBe(String(transaction._id));
    expect(stored.shipments).toHaveLength(1);
    expect(String(stored.shipments[0].seller)).toBe(String(seller.user._id));
    expect(stored.shipments[0].status).toBe('pending');
    expect(stored.payment.totalHeld).toBe(58);
  });

  test('a grouping failure never throws at a captured sale', async () => {
    const seller = await makeUser('o2failseller');
    const transaction = fakeTransaction();

    // No listing: the order document cannot satisfy its schema. The money has
    // already moved, so the helper must report the failure and let the sale stand.
    const result = await createOrderForTransaction({
      transaction,
      listing: null,
      buyerId: new mongoose.Types.ObjectId(),
    });

    expect(result).toBeNull();
    expect(await Transaction.countDocuments({ _id: transaction._id })).toBe(0);
  });
});

describe('O3 — a seller payment share keeps the held currency and ratio', () => {
  const buildOrder = () => {
    const sellerA = new mongoose.Types.ObjectId();
    const sellerB = new mongoose.Types.ObjectId();
    const buyer = new mongoose.Types.ObjectId();
    return {
      sellerA,
      order: {
        buyer,
        sellers: [sellerA, sellerB],
        currency: 'EUR',
        items: [
          { listing: new mongoose.Types.ObjectId(), transaction: new mongoose.Types.ObjectId(), seller: sellerA, price: 80, quantity: 1, currency: 'EUR' },
          { listing: new mongoose.Types.ObjectId(), transaction: new mongoose.Types.ObjectId(), seller: sellerB, price: 120, quantity: 1, currency: 'EUR' },
        ],
        shipments: [
          { seller: sellerA, items: [], shippingCost: 4, currency: 'EUR' },
          { seller: sellerB, items: [], shippingCost: 6, currency: 'EUR' },
        ],
        totals: { subtotal: 200, shipping: 10, protectionFees: 7.40, discounts: 0, total: 217.40 },
        // €217.40 was captured as $236.30 (the platform charges USD).
        payment: { paymentIntentId: 'pi_r65_scope', status: 'captured', currency: 'USD', totalHeld: 236.30, refundAmount: 108.70 },
      },
    };
  };

  test('the seller receives their share of the hold, in the hold currency', () => {
    const { order, sellerA } = buildOrder();
    const scoped = scopeOrderPaymentForViewer(order, 'seller', String(sellerA));

    expect(scoped.currency).toBe('USD');
    // The seller's scoped total is €86.96 of the order's €217.40, so they hold
    // 40% of the captured $236.30 — the same money, not a euro amount printed
    // next to a USD label.
    const share = 86.96 / 217.40;
    expect(scoped.totalHeld).toBeCloseTo(round2(236.30 * share), 2);
    expect(scoped.refundAmount).toBeCloseTo(round2(108.70 * share), 2);
    expect(scoped.paymentIntentId).toBeUndefined();
  });

  test('the buyer keeps the whole hold', () => {
    const { order } = buildOrder();
    const scoped = scopeOrderPaymentForViewer(order, 'buyer', 'someone');
    expect(scoped.totalHeld).toBe(236.30);
    expect(scoped.refundAmount).toBe(108.70);
    expect(scoped.paymentIntentId).toBe('pi_r65_scope');
  });

  test('an order with no total grants the seller no phantom hold', () => {
    const { order, sellerA } = buildOrder();
    order.totals = { subtotal: 0, shipping: 0, protectionFees: 0, discounts: 0, total: 0 };
    const scoped = scopeOrderPaymentForViewer(order, 'seller', String(sellerA));
    expect(scoped.totalHeld).toBe(0);
    expect(scoped.refundAmount).toBe(0);
  });
});

describe('O4 — the refunded amount reconciles to the USD hold', () => {
  const buildEuroOrder = async () => {
    const seller = await makeUser('o4seller');
    const buyer = await makeUser('o4buyer');
    const listing = await Listing.create({
      title: `R65 refund ${RUN}`,
      description: 'r65',
      price: 100,
      currency: 'EUR',
      category: 'Men',
      size: 'M',
      condition: 'Good',
      images: ['https://example.com/r65r.jpg'],
      seller: seller.user._id,
      available: true,
      quantity: 1,
      shipsFrom: 'DE',
    });
    const txn = await Transaction.create({
      listing: listing._id,
      buyer: buyer.user._id,
      seller: seller.user._id,
      itemPrice: 100,
      currency: 'EUR',
      status: 'refunded',
      quantity: 1,
      paymentBreakdown: {
        subtotal: 100, shippingCost: 12, buyerProtectionFee: 5, totalPaid: 117,
        platformFee: 8, platformFeePercent: 8, sellerEarnings: 92, sellerCredit: 92,
      },
      cancellation: { cancelledBy: 'buyer', reason: 'changed mind', cancelledAt: new Date() },
    });
    const order = await Order.create({
      buyer: buyer.user._id,
      sellers: [seller.user._id],
      currency: 'EUR',
      items: [{ listing: listing._id, transaction: txn._id, seller: seller.user._id, title: 'R65 refund', price: 117, quantity: 1, currency: 'EUR' }],
      shipments: [{ seller: seller.user._id, items: [txn._id], shippingCost: 12, currency: 'EUR', status: 'pending' }],
      totals: { subtotal: 100, shipping: 12, protectionFees: 5, discounts: 0, total: 117 },
      payment: { paymentIntentId: 'pi_r65_refund', status: 'captured', currency: 'USD', totalHeld: round2(toUsdAmount(117, 'EUR')) },
    });
    return { order, txn };
  };

  test('a euro refund is recorded in USD in the payment block', async () => {
    const { order, txn } = await buildEuroOrder();

    await syncOrderFromTransaction(txn, 'refunded', 117);

    const stored = await Order.findById(order._id).lean();
    expect(stored.status).toBe('refunded');
    expect(stored.payment.status).toBe('refunded');
    // The audit trail stays in the sale currency…
    expect(stored.cancellation.refundAmount).toBe(117);
    expect(stored.cancellation.currency).toBe('EUR');
    // …while the payment record reconciles to the USD hold it describes.
    expect(stored.payment.refundAmount).toBe(round2(toUsdAmount(117, 'EUR')));
    expect(stored.payment.refundAmount).toBeCloseTo(stored.payment.totalHeld, 2);
  });

  test('a retried sync cannot count the same refund twice', async () => {
    const { order, txn } = await buildEuroOrder();

    await syncOrderFromTransaction(txn, 'refunded', 117);
    await syncOrderFromTransaction(txn, 'refunded', 117);

    const stored = await Order.findById(order._id).lean();
    expect(stored.payment.refundAmount).toBe(round2(toUsdAmount(117, 'EUR')));
    expect(stored.cancellation.refundAmount).toBe(117);
  });
});

describe('O5 — a deleted counterparty does not break the survivor’s view', () => {
  test('the seller can still list and open an order whose buyer account is gone', async () => {
    const seller = await makeUser('o5seller');
    const ghostBuyer = new mongoose.Types.ObjectId();
    const order = await Order.create({
      buyer: ghostBuyer,
      sellers: [seller.user._id],
      currency: 'USD',
      items: [{ listing: new mongoose.Types.ObjectId(), transaction: new mongoose.Types.ObjectId(), seller: seller.user._id, title: 'Orphan order', price: 40, quantity: 1, currency: 'USD' }],
      shipments: [{ seller: seller.user._id, items: [], shippingCost: 0, currency: 'USD', status: 'pending' }],
      totals: { subtotal: 40, shipping: 0, protectionFees: 0, discounts: 0, total: 40 },
      payment: { paymentIntentId: 'pi_r65_ghost', status: 'captured', currency: 'USD', totalHeld: 40 },
    });

    const list = await request(app).get('/api/orders')
      .set('Authorization', `Bearer ${seller.token}`);
    expect(list.status).toBe(200);
    const row = list.body.orders.find((o) => String(o._id) === String(order._id));
    expect(row).toBeTruthy();
    expect(row.role).toBe('seller');
    expect(row.payment.totalHeld).toBe(40);
    expect(row.buyer).toBeFalsy();

    const detail = await request(app).get(`/api/orders/${order._id}`)
      .set('Authorization', `Bearer ${seller.token}`);
    expect(detail.status).toBe(200);
    expect(detail.body.order.role).toBe('seller');
  });

  test('the seller can still open a receipt whose buyer account is gone', async () => {
    const seller = await makeUser('o5receipt');
    const txn = await Transaction.create({
      listing: new mongoose.Types.ObjectId(),
      buyer: new mongoose.Types.ObjectId(),
      seller: seller.user._id,
      itemPrice: 30,
      currency: 'USD',
      status: 'paid',
      quantity: 1,
      paymentBreakdown: {
        subtotal: 30, shippingCost: 0, buyerProtectionFee: 0, totalPaid: 30,
        platformFee: 2.4, platformFeePercent: 8, sellerEarnings: 27.6, sellerCredit: 27.6,
      },
    });

    const res = await request(app).get(`/api/transactions/${txn._id}`)
      .set('Authorization', `Bearer ${seller.token}`);

    expect(res.status).toBe(200);
    expect(res.body._id).toBe(String(txn._id));
  });
});
