//
// Batch 6 — payments, cart, postage and provider-settlement defects.
//
// Each test encodes behaviour the code did NOT have when it was written
// (every one was red first). Defects were found by reading the real handlers.
///
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  return {
    ...actual,
    refundShippingLabel: jest.fn(),
  };
});

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Cart = require('../models/Cart');
const LabelRefund = require('../models/LabelRefund');
const { refundShippingLabel } = require('../services/easypostService');
const { createPurchaseRollback } = require('../utils/purchaseRollback');
const { reverseSellerCredits } = require('../utils/balances');
const { calculatePaymentBreakdown } = require('../config/payments');
const { toUsdCents } = require('../config/currencies');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const RUN = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const tokenFor = (user) => jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
const emailFor = (tag) => `batch6-${tag}-${RUN}@batch6.invalid`;

const createdUserIds = [];
const createdListingIds = [];

const makeUser = async (tag, overrides = {}) => {
  const user = await User.create({
    name: `Batch6 ${tag}`,
    email: emailFor(tag),
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    ...overrides,
  });
  createdUserIds.push(user._id);
  return user;
};

const makeSeller = (tag) => makeUser(tag, {
  shippingAddress: {
    fullName: `Batch6 ${tag}`,
    street1: '1 Seller Way',
    city: 'Los Angeles',
    state: 'CA',
    postalCode: '90001',
    country: 'US',
    phone: '+15555550111',
  },
});

const makeListing = async (seller, overrides = {}) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `Batch6 listing ${Date.now()} ${Math.random().toString(36).slice(2, 6)}`,
    description: 'batch6 fixture',
    price: 50,
    currency: 'USD',
    category: 'Women',
    condition: 'Good',
    quantity: 5,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'US',
    weight: 1,
    shipping: { domestic: true, international: false },
    ...overrides,
  });
  createdListingIds.push(listing._id);
  return listing;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

beforeEach(() => {
  refundShippingLabel.mockResolvedValue({ refunded: true, status: 'submitted' });
  process.env.INTERNATIONAL_SHOPPING_ENABLED = 'true';
});

afterAll(async () => {
  delete process.env.INTERNATIONAL_SHOPPING_ENABLED;
  await Transaction.deleteMany({ buyer: { $in: createdUserIds } });
  await Transaction.deleteMany({ 'paymentBreakdown.paymentIntentId': { $in: ['pi_leak_b6', 'pi_batch6_jpy_full'] } });
  await LabelRefund.deleteMany({ shipmentId: /^shp_b6_/ });
  await Cart.deleteMany({ user: { $in: createdUserIds } });
  await Listing.deleteMany({ _id: { $in: createdListingIds } });
  await User.deleteMany({ _id: { $in: createdUserIds } });
  await mongoose.connection.close();
});

// ---------------------------------------------------------------------------
// 1. confirm-batch's idempotent reply runs before intent binding, so any
//    authenticated user presenting someone else's paymentIntentId receives
//    that buyer's transaction ids and order id with a 200. Binding must gate
//    the payload.
// ---------------------------------------------------------------------------
test('B6PAY.1 confirm-batch does not disclose another buyer\'s order for a foreign intent', async () => {
  const seller = await makeSeller('leak-seller');
  const buyerA = await makeUser('leak-buyer-a');
  const buyerB = await makeUser('leak-buyer-b');
  const listing = await makeListing(seller);

  const txn = await Transaction.create({
    seller: seller._id,
    buyer: buyerA._id,
    listing: listing._id,
    itemPrice: 50,
    currency: 'USD',
    status: 'paid',
    quantity: 1,
    paymentBreakdown: { subtotal: 50, totalPaid: 56, sellerEarnings: 46, paymentIntentId: 'pi_leak_b6' },
  });

  const res = await request(app)
    .post('/api/payments/confirm-batch')
    .set('Authorization', `Bearer ${tokenFor(buyerB)}`)
    .send({
      paymentIntentId: 'pi_leak_b6',
      items: [{ listingId: String(listing._id), quantity: 1 }],
      shippingAddress: {
        fullName: 'B', street1: '2 St', city: 'Austin', state: 'TX',
        postalCode: '78701', country: 'US', phone: '+15555550123',
      },
    });

  expect(res.status).toBe(403);
  expect(res.body.transactionIds).toBeUndefined();
  expect(String(res.body.orderId || '')).toBe('');
  expect(await Transaction.findById(txn._id)).not.toBeNull();
});

// ---------------------------------------------------------------------------
// 2. create-intent accepts an unbounded item list. Each line becomes a DB
//    lookup and the joined id list is written into one intent metadata value
//    (Stripe caps it at 500 chars), so a large cart fails with a 500 after
//    authorizing work instead of a deterministic 400.
// ---------------------------------------------------------------------------
test('B6PAY.2 create-intent rejects more than 50 items with a 400', async () => {
  const buyer = await makeUser('cap-buyer');
  const items = Array.from({ length: 51 }, () => ({
    listingId: String(new mongoose.Types.ObjectId()),
    quantity: 1,
  }));

  const res = await request(app)
    .post('/api/payments/create-intent')
    .set('Authorization', `Bearer ${tokenFor(buyer)}`)
    .send({ items });

  expect(res.status).toBe(400);
  expect(String(res.body.message)).toMatch(/at most 50/i);
});

// ---------------------------------------------------------------------------
// 3. The same listing can appear twice in one checkout. Each line passes the
//    per-line stock check independently, so the pair is authorized even when
//    the combined quantity exceeds stock; the order then dies at the atomic
//    inventory claim and the buyer's hold is released late.
// ---------------------------------------------------------------------------
test('B6PAY.3 create-intent rejects duplicate listing lines', async () => {
  const buyer = await makeUser('dup-buyer');
  const listingId = String(new mongoose.Types.ObjectId());

  const res = await request(app)
    .post('/api/payments/create-intent')
    .set('Authorization', `Bearer ${tokenFor(buyer)}`)
    .send({
      items: [
        { listingId, quantity: 1 },
        { listingId, quantity: 1 },
      ],
    });

  expect(res.status).toBe(400);
  expect(String(res.body.message)).toMatch(/duplicate/i);
});

// ---------------------------------------------------------------------------
// 4. Guest pricing prefers the seller's profile country over the listing's
//    registered ship-from origin. A seller who ships from CA with a US profile
//    is quoted (and authorized) at US domestic rates, which then disagrees
//    with /api/transactions/guest's own origin-based amount gate.
// ---------------------------------------------------------------------------
test('B6PAY.4 guest-intent prices from the listing ship-from origin', async () => {
  const seller = await makeSeller('guest-seller');
  const listing = await makeListing(seller, { shipsFrom: 'CA', price: 100, weight: 2 });
  const expectedBreakdown = calculatePaymentBreakdown(100, 'CA', 'US', 2, 1, { freeShipping: false });
  const expectedAmount = toUsdCents(expectedBreakdown.buyer.totalPaid, 'USD') / 100;

  const res = await request(app)
    .post('/api/payments/guest-intent')
    .send({
      listingId: String(listing._id),
      buyerEmail: emailFor('guest-buyer'),
      buyerCountry: 'US',
      shippingAddress: {
        fullName: 'Guest', street1: '9 Guest Rd', city: 'Seattle', state: 'WA',
        postalCode: '98101', country: 'US', phone: '+15555550199',
      },
    });

  expect(res.status).toBe(200);
  expect(res.body.amount).toBe(expectedAmount);
});

// ---------------------------------------------------------------------------
// 5. A purchase rollback retries a postage refund twice in memory and then
//    gives up. When the provider is down the platform silently absorbs the
//    label because no LabelRefund row is written for the cron to drain —
//    unlike every other refund site, which queues durably.
// ---------------------------------------------------------------------------
test('B6PAY.5 purchase rollback queues a failed postage refund durably', async () => {
  const shipmentId = `shp_b6_rollback_${RUN}`;
  refundShippingLabel.mockRejectedValue(new Error('carrier unavailable'));

  const rollback = createPurchaseRollback();
  rollback.track.addLabel(shipmentId);
  await rollback.run();

  const queued = await LabelRefund.findOne({ shipmentId });
  expect(queued).not.toBeNull();
  expect(queued.status).toBe('pending');
});

// ---------------------------------------------------------------------------
// 6. The payout amount is coerced with Number(). `true` becomes 1, so a
//    malformed JSON body performs a real $1 cash-out instead of a 400.
// ---------------------------------------------------------------------------
test('B6PAY.6 payout rejects a non-numeric amount instead of coercing it', async () => {
  const seller = await makeUser('payout-seller', {
    balance: { available: 10, pending: 0, totalEarned: 10, totalPaidOut: 0, currency: 'USD' },
    payoutMethod: { type: 'paypal', details: { email: emailFor('payout') } },
  });

  const res = await request(app)
    .post('/api/payments/payout')
    .set('Authorization', `Bearer ${tokenFor(seller)}`)
    .send({ amount: true });

  expect(res.status).toBe(400);
  const fresh = await User.findById(seller._id).lean();
  expect(fresh.balance.available).toBe(10);
});

// ---------------------------------------------------------------------------
// 7. reverseSellerCredits floors the pending balance at zero, so a credit that
//    was already released to `available` before a failed checkout is rolled
//    back cannot be recovered — the seller keeps money for an order that never
//    existed. The documented contract drains available first.
// ---------------------------------------------------------------------------
test('B6PAY.7 reverseSellerCredits recovers a credit already released to available', async () => {
  const seller = await makeUser('reverse-seller', {
    balance: { available: 100, pending: 0, totalEarned: 100, totalPaidOut: 0, currency: 'USD' },
  });

  await reverseSellerCredits([{ sellerId: seller._id, amount: 40 }]);

  const fresh = await User.findById(seller._id).lean();
  expect(fresh.balance.available).toBe(60);
  expect(fresh.balance.pending).toBe(0);
});

// ---------------------------------------------------------------------------
// 8. Cart quantity is coerced with Number() and then checked with
//    Number.isInteger, so `true` (JSON boolean) is accepted as quantity 1.
// ---------------------------------------------------------------------------
test('B6PAY.8 cart rejects a boolean quantity instead of coercing it', async () => {
  const seller = await makeSeller('cart-seller');
  const buyer = await makeUser('cart-buyer');
  const listing = await makeListing(seller, { price: 20, quantity: 5 });

  const res = await request(app)
    .post('/api/cart/items')
    .set('Authorization', `Bearer ${tokenFor(buyer)}`)
    .send({ listingId: String(listing._id), quantity: true });

  expect(res.status).toBe(400);
  const cart = await Cart.findOne({ user: buyer._id, status: 'active' });
  expect(cart?.items?.length || 0).toBe(0);
});

// ---------------------------------------------------------------------------
// 9. Full-refund detection divides Stripe's minor units by 100 and compares
//    them with the transaction total. For a zero-decimal currency (JPY) that
//    is off by 100x, so a full provider refund is read as partial: the buyer's
//    account credit is never restored and loyalty points are under-reversed.
// ---------------------------------------------------------------------------
test('B6PAY.9 charge.refunded restores account credit on a fully refunded JPY sale', async () => {
  const seller = await makeSeller('jpy-seller');
  const buyer = await makeUser('jpy-buyer', {
    country: 'JP',
    currency: 'JPY',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'JPY' },
  });
  const listing = await makeListing(seller, { price: 15000, currency: 'JPY', shipsFrom: 'JP', weight: 1 });

  const txn = await Transaction.create({
    seller: seller._id,
    buyer: buyer._id,
    listing: listing._id,
    itemPrice: 15000,
    currency: 'JPY',
    status: 'paid',
    quantity: 1,
    paymentBreakdown: {
      subtotal: 15000,
      totalPaid: 15000,
      sellerEarnings: 14000,
      accountCredit: 40,
      paymentIntentId: 'pi_batch6_jpy_full',
    },
  });

  const res = await request(app)
    .post('/api/payments/webhook')
    .set('stripe-signature', 'whsec_test_sig')
    .send({
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_batch6_jpy',
          payment_intent: 'pi_batch6_jpy_full',
          amount: 15000,
          amount_refunded: 15000,
          refunded: true,
          currency: 'jpy',
        },
      },
    });

  expect(res.status).toBe(200);
  const freshBuyer = await User.findById(buyer._id).lean();
  expect(freshBuyer.balance.available).toBe(40);
  const freshTxn = await Transaction.findById(txn._id).lean();
  expect(freshTxn.status).toBe('refunded');
});
