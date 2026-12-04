/**
 * R51 — account credit must come back as credit, not as cash.
 *
 * A checkout can pay part of its total from the buyer's account balance
 * (paymentBreakdown.accountCredit). Every refund site refunded the whole
 * totalPaid to the card, so the buyer was paid twice for the credit portion
 * (once as cash, once as the still-reserved balance) and the platform ate the
 * difference. The card refund must be totalPaid minus the credit, and the
 * reserved credit must be restored exactly once (the transaction carries the
 * idempotency marker, as returns.js already does).
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../config/payments', () => {
  const actual = jest.requireActual('../config/payments');
  return {
    ...actual,
    issueRefund: jest.fn(),
    releaseAuthorization: jest.fn(),
    retrievePaymentIntent: jest.fn(),
    findPaymentIntent: jest.fn(),
  };
});

const app = require('../server');
const payments = require('../config/payments');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const { autoCancelUnshippedOrders } = require('../config/cron');
const { restoreTransactionCredit } = require('../utils/accountCredit');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const mkEmail = (tag) => `${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;
const PI = 'pi_r51_credit';
const TOTAL = 105;
const CREDIT = 40;
const CASH = TOTAL - CREDIT;

const makeUser = async (name, role = 'user') => {
  const user = await User.create({
    name, email: mkEmail(name.replace(/\s/g, '')), password: 'password123',
    country: 'DE', currency: 'EUR', emailVerified: true, authProvider: 'email', role,
    balance: { available: 10, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'EUR' },
    shippingAddress: {
      fullName: name, street1: '1 Test St', city: 'Berlin', state: 'BE',
      postalCode: '10115', country: 'DE', phone: '+4930000000',
    },
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makeListing = async (seller) => Listing.create({
  title: `R51 listing ${Date.now()}`, description: 'r51',
  price: 100, currency: 'EUR', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 1, shipsFrom: 'DE', status: 'active',
});

const makeTransaction = async ({ buyer, seller, listing, overrides = {} }) => Transaction.create({
  buyer: buyer._id, seller: seller._id, listing: listing._id,
  itemPrice: 100, currency: 'EUR', status: 'disputed', quantity: 1,
  paymentBreakdown: {
    subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
    totalPaid: TOTAL, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
    paymentIntentId: PI,
    accountCredit: CREDIT,
  },
  ...overrides,
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  payments.issueRefund.mockResolvedValue({ id: 're_r51', status: 'succeeded' });
  payments.releaseAuthorization.mockResolvedValue({ id: PI, status: 'canceled' });
  payments.retrievePaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded' });
  payments.findPaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded' });
});

const expectCashAndCredit = async (buyerId) => {
  expect(payments.issueRefund).toHaveBeenCalledTimes(1);
  const [, amount, currency] = payments.issueRefund.mock.calls[0];
  expect(amount).toBe(CASH);
  expect(currency).toBe('EUR');
  const buyer = await User.findById(buyerId).lean();
  expect(buyer.balance.available).toBe(10 + CREDIT);
  const txn = await Transaction.findOne({ 'paymentBreakdown.paymentIntentId': PI }).lean();
  expect(txn.paymentBreakdown.accountCreditRestoredAt).toBeTruthy();
};

describe('R51 — account credit is restored as credit, never as cash', () => {
  test('R51.1 order dispute resolution splits the refund', async () => {
    const seller = await makeUser('R51 d-seller');
    const buyer = await makeUser('R51 d-buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });

    const res = await request(app).post(`/api/orders/${txn._id}/resolve-dispute`)
      .set('Authorization', `Bearer ${seller.token}`).send({ resolution: 'refund' });

    expect(res.status).toBe(200);
    await expectCashAndCredit(buyer.user._id);
  });

  test('R51.2 admin force-refund splits the refund', async () => {
    const admin = await makeUser('R51 admin', 'admin');
    const seller = await makeUser('R51 a-seller');
    const buyer = await makeUser('R51 a-buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing, overrides: { status: 'completed' },
    });

    const res = await request(app).post(`/api/admin/transactions/${txn._id}/refund`)
      .set('Authorization', `Bearer ${admin.token}`).send({});

    expect(res.status).toBe(200);
    await expectCashAndCredit(buyer.user._id);
  });

  test('R51.3 escrow dispute resolution splits the refund', async () => {
    const admin = await makeUser('R51 admin2', 'admin');
    const seller = await makeUser('R51 e-seller');
    const buyer = await makeUser('R51 e-buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      overrides: { status: 'completed', escrow: { status: 'disputed' } },
    });

    const res = await request(app).post('/api/escrow/resolve-dispute')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ transactionId: String(txn._id), resolution: 'release_to_buyer' });

    expect(res.status).toBe(200);
    await expectCashAndCredit(buyer.user._id);
  });

  test('R51.4 cron auto-cancel splits the refund', async () => {
    const seller = await makeUser('R51 c-seller');
    const buyer = await makeUser('R51 c-buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      overrides: {
        status: 'paid', shipping: {},
        createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      },
    });

    await autoCancelUnshippedOrders(Date.now());

    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    const [, amount, currency] = payments.issueRefund.mock.calls[0];
    expect(amount).toBe(CASH);
    expect(currency).toBe('EUR');
    const freshBuyer = await User.findById(buyer.user._id).lean();
    expect(freshBuyer.balance.available).toBe(10 + CREDIT);
    const after = await Transaction.findById(txn._id).lean();
    expect(after.paymentBreakdown.accountCreditRestoredAt).toBeTruthy();
  });

  test('R51.5 cron auto-return splits the refund', async () => {
    const seller = await makeUser('R51 r-seller');
    const buyer = await makeUser('R51 r-buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      overrides: {
        status: 'return_in_transit',
        payout: { status: 'pending' },
        returnDetails: { buyerShippedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
      },
    });
    await Transaction.collection.updateOne(
      { _id: txn._id },
      {
        $set: { updatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
        $unset: { 'returnDetails.returnId': '' },
      },
    );

    const { autoProcessReturns } = require('../config/cron');
    await autoProcessReturns();

    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    const [, amount, currency] = payments.issueRefund.mock.calls[0];
    expect(amount).toBe(CASH);
    expect(currency).toBe('EUR');
    const freshBuyer = await User.findById(buyer.user._id).lean();
    expect(freshBuyer.balance.available).toBe(10 + CREDIT);
  });

  test('R51.6 the credit restoration marker makes a retry idempotent', async () => {
    const seller = await makeUser('R51 i-seller');
    const buyer = await makeUser('R51 i-buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });

    const first = await restoreTransactionCredit(txn, { reason: 'test' });
    const second = await restoreTransactionCredit(txn, { reason: 'test' });

    expect(first).toBe(CREDIT);
    expect(second).toBe(0);
    const freshBuyer = await User.findById(buyer.user._id).lean();
    expect(freshBuyer.balance.available).toBe(10 + CREDIT);
  });
});
