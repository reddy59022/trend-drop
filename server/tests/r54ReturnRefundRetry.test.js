/**
 * R54 — retried return settlements must not refund the card twice.
 *
 * Every return settlement (order confirm-return, process-return alias, the
 * Returns Center receive route and the auto-return cron) settles with the
 * provider first and unwinds locally afterwards. The batch that added the cash
 * refund marker covered cancel, dispute and auto-cancel, but not the return
 * paths: after a local failure the row was left retryable and the retry issued
 * a SECOND provider refund for money that had already left. These tests fail
 * against that code and pin the retry to the local unwind only.
 *
 * The last test pins the privacy rule for the same batch: the reconciliation
 * markers it added are internal ledger state and must never reach a seller
 * payload.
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
    capturePaymentIntent: jest.fn(),
  };
});
jest.mock('../utils/restoreListingInventory', () => jest.fn());

const app = require('../server');
const payments = require('../config/payments');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Return = require('../models/Return');
const restoreListingInventory = require('../utils/restoreListingInventory');
const { autoProcessReturns } = require('../config/cron');
const { getJwtSecret } = require('../config/security');
const { orderStates } = require('../config/orderLifecycle');

const JWT_SECRET = getJwtSecret();
const PI = 'pi_r54_retry';
const TOTAL = 105;
const CREDIT = 40;
const CASH = TOTAL - CREDIT;

const mkEmail = (tag) => `${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;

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
  title: `R54 listing ${Date.now()}${Math.random()}`, description: 'r54',
  price: 100, currency: 'EUR', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 1, shipsFrom: 'DE', status: 'active',
});

const makeTransaction = async ({ buyer, seller, listing, status = 'paid' }) => Transaction.create({
  buyer: buyer._id, seller: seller._id, listing: listing._id,
  itemPrice: 100, currency: 'EUR', status, quantity: 1,
  paymentBreakdown: {
    subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
    totalPaid: TOTAL, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
    paymentIntentId: PI, accountCredit: CREDIT,
  },
  payout: { status: 'pending' },
});

const makeOrder = async ({ buyer, seller, listing, txn }) => Order.create({
  buyer: buyer._id, sellers: [seller._id], currency: 'EUR',
  items: [{ listing: listing._id, transaction: txn._id, seller: seller._id, title: 'r54', price: 100, quantity: 1, currency: 'EUR' }],
  shipments: [{ seller: seller._id, items: [txn._id], shippingCost: 0, currency: 'EUR', status: 'pending' }],
  totals: { subtotal: 100, shipping: 0, protectionFees: 5, discounts: 0, total: TOTAL },
  payment: { paymentIntentId: PI, status: 'captured', currency: 'EUR', totalHeld: TOTAL },
});

const returnFixture = async (name) => {
  const seller = await makeUser(`${name} seller`);
  const buyer = await makeUser(`${name} buyer`);
  const listing = await makeListing(seller.user);
  const txn = await makeTransaction({
    buyer: buyer.user, seller: seller.user, listing, status: orderStates.RETURN_IN_TRANSIT,
  });
  return { seller, buyer, listing, txn };
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  payments.issueRefund.mockResolvedValue({ id: 're_r54', status: 'succeeded', amount: CASH * 100 });
  payments.releaseAuthorization.mockResolvedValue({ id: PI, status: 'canceled' });
  payments.retrievePaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded' });
  payments.findPaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded' });
  restoreListingInventory.mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('R54 — a retried return settlement refunds the card exactly once', () => {
  test('R54.1 confirm-return-received finishes the unwind without a second refund', async () => {
    const { seller, buyer, listing, txn } = await returnFixture('R54.1');
    await makeOrder({ buyer: buyer.user, seller: seller.user, listing, txn });

    // The provider refund succeeds; the first local unwind step then fails, so
    // the seller retries the settlement.
    restoreListingInventory.mockRejectedValueOnce(new Error('inventory down'));
    const first = await request(app)
      .post(`/api/orders/${txn._id}/confirm-return-received`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(first.status).toBe(500);

    const parked = await Transaction.findById(txn._id).lean();
    expect(parked.paymentBreakdown.refundedCash).toBe(CASH);

    const second = await request(app)
      .post(`/api/orders/${txn._id}/confirm-return-received`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(second.status).toBe(200);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);

    const after = await Transaction.findById(txn._id).lean();
    expect(after.status).toBe(orderStates.REFUNDED);
    const buyerAfter = await User.findById(buyer.user._id).lean();
    expect(buyerAfter.balance.available).toBe(10 + CREDIT);
  });

  test('R54.2 the process-return alias finishes the unwind without a second refund', async () => {
    const { seller, buyer, listing, txn } = await returnFixture('R54.2');
    await makeOrder({ buyer: buyer.user, seller: seller.user, listing, txn });

    restoreListingInventory.mockRejectedValueOnce(new Error('inventory down'));
    const first = await request(app)
      .post(`/api/orders/${txn._id}/process-return`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(first.status).toBe(500);

    const second = await request(app)
      .post(`/api/orders/${txn._id}/process-return`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(second.status).toBe(200);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);

    const buyerAfter = await User.findById(buyer.user._id).lean();
    expect(buyerAfter.balance.available).toBe(10 + CREDIT);
  });

  test('R54.3 Returns Center receive finishes the unwind without a second refund', async () => {
    const { seller, buyer, listing, txn } = await returnFixture('R54.3');
    const returnRequest = await Return.create({
      transaction: txn._id, buyer: buyer.user._id, seller: seller.user._id,
      listing: listing._id, reason: 'Defective', status: 'shipped',
      refundAmount: TOTAL, returnShippingResponsibility: 'seller',
    });

    // Fail the final Return write (the first is the tracking mirror), i.e.
    // after the provider refund and the credit restore have run.
    const realSave = Return.prototype.save;
    let saves = 0;
    jest.spyOn(Return.prototype, 'save').mockImplementation(async function save(...args) {
      saves += 1;
      if (saves === 2) throw new Error('db unavailable');
      return realSave.apply(this, args);
    });

    const first = await request(app)
      .put(`/api/returns/${returnRequest._id}/receive`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(first.status).toBe(500);

    const parked = await Return.findById(returnRequest._id).lean();
    expect(parked.status).toBe('shipped');
    const parkedTxn = await Transaction.findById(txn._id).lean();
    expect(parkedTxn.paymentBreakdown.refundedCash).toBe(CASH);

    const second = await request(app)
      .put(`/api/returns/${returnRequest._id}/receive`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(second.status).toBe(200);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    const buyerAfter = await User.findById(buyer.user._id).lean();
    expect(buyerAfter.balance.available).toBe(10 + CREDIT);
  });

  test('R54.4 the auto-return cron retries the local unwind without a second refund', async () => {
    const { seller, buyer, listing, txn } = await returnFixture('R54.4');
    await Transaction.collection.updateOne(
      { _id: txn._id },
      {
        $set: {
          updatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
          'returnDetails.buyerShippedAt': new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
        },
        $unset: { 'returnDetails.returnId': '' },
      },
    );

    // Provider refund succeeds, then the buyer notice write fails; the next
    // hourly run must finish the job without paying the buyer twice.
    const realSave = User.prototype.save;
    let fired = false;
    jest.spyOn(User.prototype, 'save').mockImplementation(async function save(...args) {
      if (!fired && String(this._id) === String(buyer.user._id)) {
        fired = true;
        throw new Error('buyer notice down');
      }
      return realSave.apply(this, args);
    });
    await autoProcessReturns();

    const parked = await Transaction.findById(txn._id).lean();
    expect(parked.status).toBe(orderStates.RETURN_IN_TRANSIT);
    expect(parked.paymentBreakdown.refundedCash).toBe(CASH);

    await autoProcessReturns();
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);

    const after = await Transaction.findById(txn._id).lean();
    expect(after.status).toBe(orderStates.REFUNDED);
    expect(after.paymentBreakdown.refundedCash).toBe(CASH);
    expect(String(seller.user._id)).toBe(String(listing.seller));
  });
});

describe('R54 — internal reconciliation state stays internal', () => {
  test('R54.6 an order action response to a seller carries no internal markers', async () => {
    const { seller, buyer, listing, txn } = await returnFixture('R54.6');
    await makeOrder({ buyer: buyer.user, seller: seller.user, listing, txn });

    const res = await request(app)
      .post(`/api/orders/${txn._id}/confirm-return-received`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(res.status).toBe(200);

    const payload = JSON.stringify(res.body.transaction);
    for (const field of [
      'refundReconciliationPending', 'refundProcessing', 'returnProcessing',
      'completionProcessing', 'refundClaimedAt', 'returnClaimedAt',
      'completionClaimedAt', 'settlementAudit', 'refundedCash',
      'accountCreditRestoredAmount', 'paymentIntentId',
    ]) {
      expect({ field, leak: payload.includes(field) }).toEqual({ field, leak: false });
    }
    expect(res.body.transaction.status).toBe(orderStates.REFUNDED);
  });

  test('R54.5 a seller payload carries no refund/claim reconciliation markers', async () => {
    const { sanitizeTransactionForViewer } = require('../utils/transactionView');
    const now = new Date();
    const txn = {
      _id: 'txn_r54',
      buyer: 'buyer_r54',
      seller: 'seller_r54',
      status: 'refunded',
      currency: 'EUR',
      refundReconciliationPending: true,
      refundProcessing: true,
      returnProcessing: true,
      completionProcessing: true,
      refundClaimedAt: now,
      returnClaimedAt: now,
      completionClaimedAt: now,
      disputeResolutionClaimedAt: now,
      settlementAudit: { verdict: 'held', evidence: ['internal'], blockers: [], earnings: 92 },
      paymentBreakdown: {
        subtotal: 100,
        totalPaid: TOTAL,
        sellerEarnings: 92,
        paymentIntentId: PI,
        accountCredit: CREDIT,
        refundedCash: CASH,
        refundedAt: now,
        refundedCurrency: 'EUR',
        accountCreditRestoredAt: now,
        accountCreditRestoredAmount: CREDIT,
        accountCreditRestoredReason: 'return_refund',
      },
    };

    const view = sanitizeTransactionForViewer(txn, 'seller_r54');
    expect(view.viewerRole).toBe('seller');
    expect(view.sellerBreakdown).toBeTruthy();
    for (const field of [
      'refundReconciliationPending', 'refundProcessing', 'returnProcessing',
      'completionProcessing', 'refundClaimedAt', 'returnClaimedAt',
      'completionClaimedAt', 'disputeResolutionClaimedAt', 'settlementAudit',
    ]) {
      expect({ field, value: view[field] }).toEqual({ field, value: undefined });
    }
    for (const field of [
      'refundedCash', 'refundedAt', 'refundedCurrency',
      'accountCreditRestoredAt', 'accountCreditRestoredAmount',
      'accountCreditRestoredReason',
    ]) {
      expect({ field, value: view.paymentBreakdown[field] }).toEqual({ field, value: undefined });
    }
    // The facts a seller legitimately reconciles their own sale with remain.
    expect(view.paymentBreakdown.totalPaid).toBe(TOTAL);
    expect(view.paymentBreakdown.accountCredit).toBe(CREDIT);
  });
});
