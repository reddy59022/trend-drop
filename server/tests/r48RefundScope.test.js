/**
 * R48 — refunds must refund ONE transaction, in ITS currency.
 *
 * A batch checkout funds several sellers' transactions from a single payment
 * intent. Every one of these call sites passed no amount, so Stripe refunded
 * the whole basket while only the disputed/returned line was unwound locally:
 * the buyer got the other sellers' money back and those sellers stayed paid.
 * The cron path passed an amount but no currency, so a EUR refund was sent as
 * USD.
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
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const mkEmail = (tag) => `${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;
const PI = 'pi_r48_batch_intent';

const makeUser = async (name, role = 'user') => {
  const user = await User.create({
    name, email: mkEmail(name.replace(/\s/g, '')), password: 'password123',
    country: 'DE', currency: 'EUR', emailVerified: true, authProvider: 'email', role,
    shippingAddress: {
      fullName: name, street1: '1 Test St', city: 'Berlin', state: 'BE',
      postalCode: '10115', country: 'DE', phone: '+4930000000',
    },
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makeListing = async (seller) => Listing.create({
  title: `R48 listing ${Date.now()}`, description: 'r48',
  price: 100, currency: 'EUR', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 1, shipsFrom: 'DE', status: 'active',
});

const makeTransaction = async ({ buyer, seller, listing, overrides = {} }) => Transaction.create({
  buyer: buyer._id, seller: seller._id, listing: listing._id,
  itemPrice: 100, currency: 'EUR', status: 'delivered', quantity: 1,
  paymentBreakdown: {
    subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
    totalPaid: 105, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
    paymentIntentId: PI,
  },
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  payments.issueRefund.mockResolvedValue({ id: 're_r48', status: 'succeeded' });
  payments.releaseAuthorization.mockResolvedValue({ id: PI, status: 'canceled' });
  payments.retrievePaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded', amount: 21000 });
  payments.findPaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded', amount: 21000 });
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('R48 — dispute resolution', () => {
  test('R48.1 resolving one disputed order line refunds that line, in its currency', async () => {
    const seller = await makeUser('R48 seller');
    const buyer = await makeUser('R48 buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing, overrides: { status: 'disputed' } });

    const res = await request(app).post(`/api/orders/${txn._id}/resolve-dispute`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ resolution: 'refund' });

    expect(res.status).toBe(200);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    const [intentId, amount, currency] = payments.issueRefund.mock.calls[0];
    expect(intentId).toBe(PI);
    expect(amount).toBe(105);
    expect(currency).toBe('EUR');
  });

  test('R48.2 a provider failure is reported and the dispute stays resolvable', async () => {
    const seller = await makeUser('R48 seller2');
    const buyer = await makeUser('R48 buyer2');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing, overrides: { status: 'disputed' } });
    payments.issueRefund.mockRejectedValue(new Error('card_declined'));

    const res = await request(app).post(`/api/orders/${txn._id}/resolve-dispute`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ resolution: 'refund' });

    expect(res.status).toBe(502);
    const after = await Transaction.findById(txn._id);
    expect(after.status).toBe('disputed');
  });
});

describe('R48 — admin and escrow refunds', () => {
  test('R48.3 an admin force-refund refunds that transaction, not the whole intent', async () => {
    const admin = await makeUser('R48 admin', 'admin');
    const seller = await makeUser('R48 seller3');
    const buyer = await makeUser('R48 buyer3');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing, overrides: { status: 'completed' } });

    const res = await request(app).post(`/api/admin/transactions/${txn._id}/refund`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({});

    expect(res.status).toBe(200);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    const [, amount, currency] = payments.issueRefund.mock.calls[0];
    expect(amount).toBe(105);
    expect(currency).toBe('EUR');
  });

  test('R48.4 an escrow dispute released to the buyer refunds that transaction only', async () => {
    const admin = await makeUser('R48 admin2', 'admin');
    const seller = await makeUser('R48 seller4');
    const buyer = await makeUser('R48 buyer4');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      overrides: { status: 'completed', escrow: { status: 'disputed' } },
    });

    const res = await request(app).post('/api/escrow/resolve-dispute')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ transactionId: String(txn._id), resolution: 'release_to_buyer' });

    expect(res.status).toBe(200);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    const [, amount, currency] = payments.issueRefund.mock.calls[0];
    expect(amount).toBe(105);
    expect(currency).toBe('EUR');
  });
});

describe('R48 — cron refunds', () => {
  test('R48.5 the auto-cancel refund is issued in the order currency', async () => {
    const seller = await makeUser('R48 seller5');
    const buyer = await makeUser('R48 buyer5');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      overrides: {
        status: 'paid',
        createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
        shipping: {},
      },
    });

    await autoCancelUnshippedOrders(Date.now());

    const call = payments.issueRefund.mock.calls.find(([id]) => id === PI);
    expect(call).toBeTruthy();
    expect(call[1]).toBe(105);
    expect(call[2]).toBe('EUR');
    const after = await Transaction.findById(txn._id).lean();
    expect(after.status).toBe('auto_cancelled');
  });

  test('R48.6 the auto-return refund uses the amount it computed, not the whole intent', async () => {
    const seller = await makeUser('R48 seller6');
    const buyer = await makeUser('R48 buyer6');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      overrides: {
        status: 'return_in_transit',
        payout: { status: 'pending' },
        returnDetails: { buyerShippedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
      },
    });
    // The legacy path measures the window from buyerShippedAt, falling back to
    // updatedAt; the sub-path is not in the schema, so age the document.
    await Transaction.collection.updateOne(
      { _id: txn._id },
      {
        $set: { updatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
        // The schema defaults returnId to null; this legacy job is limited to
        // rows that never had a Return document.
        $unset: { 'returnDetails.returnId': '' },
      },
    );

    const { autoProcessReturns } = require('../config/cron');
    await autoProcessReturns();

    const call = payments.issueRefund.mock.calls.find(([id]) => id === PI);
    expect(call).toBeTruthy();
    expect(call[1]).toBe(105);
    expect(call[2]).toBe('EUR');
    const after = await Transaction.findById(txn._id).lean();
    expect(after.payout?.status).toBe('refunded');
  });
});
