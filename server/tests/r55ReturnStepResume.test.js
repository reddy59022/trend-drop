/**
 * R55 — a retried return settlement resumes at the failed step.
 *
 * R54 stopped the card from being refunded twice. The local unwind was still
 * all-or-nothing: inventory, the boost reversal, the payout row, the seller
 * clawback and seller-fault postage ran again from the top on every retry. A
 * failure after the ledger had moved therefore restored stock twice and clawed
 * the seller back twice.
 *
 * These tests let the whole local unwind succeed and then fail the final
 * transaction write, which is exactly the "money moved, status not persisted"
 * crash the retry has to survive. The retry must finish the settlement without
 * changing inventory or seller balances again. They fail against the old code.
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

const app = require('../server');
const payments = require('../config/payments');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Return = require('../models/Return');
const { autoProcessReturns } = require('../config/cron');
const { getJwtSecret } = require('../config/security');
const { orderStates } = require('../config/orderLifecycle');

const JWT_SECRET = getJwtSecret();
const PI = 'pi_r55_resume';
const TOTAL = 105;
const CREDIT = 40;
const CASH = TOTAL - CREDIT;
const SELLER_EARNINGS = 92;

const mkEmail = (tag) => `${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;

const makeUser = async (name) => {
  const user = await User.create({
    name, email: mkEmail(name.replace(/\s/g, '')), password: 'password123',
    country: 'DE', currency: 'EUR', emailVerified: true, authProvider: 'email',
    balance: { available: 10, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'EUR' },
    shippingAddress: {
      fullName: name, street1: '1 Test St', city: 'Berlin', state: 'BE',
      postalCode: '10115', country: 'DE', phone: '+4930000000',
    },
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makeListing = async (seller) => Listing.create({
  title: `R55 listing ${Date.now()}${Math.random()}`, description: 'r55',
  price: 100, currency: 'EUR', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 1, quantitySold: 0, shipsFrom: 'DE', status: 'active',
});

const makeTransaction = async ({ buyer, seller, listing, status = 'paid' }) => Transaction.create({
  buyer: buyer._id, seller: seller._id, listing: listing._id,
  itemPrice: 100, currency: 'EUR', status, quantity: 1,
  paymentBreakdown: {
    subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
    totalPaid: TOTAL, platformFee: 8, shippingPayout: 0, sellerEarnings: SELLER_EARNINGS,
    paymentIntentId: PI, accountCredit: CREDIT,
  },
  payout: { status: 'pending' },
});

const makeOrder = async ({ buyer, seller, listing, txn }) => Order.create({
  buyer: buyer._id, sellers: [seller._id], currency: 'EUR',
  items: [{ listing: listing._id, transaction: txn._id, seller: seller._id, title: 'r55', price: 100, quantity: 1, currency: 'EUR' }],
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

const listingState = (listingId) => Listing.findById(listingId).lean();
const sellerState = (sellerId) => User.findById(sellerId).lean();

// Fail the transaction write that persists the settled status, i.e. after the
// whole local unwind has already happened.
const failSettledTxnWriteOnce = () => {
  const realSave = Transaction.prototype.save;
  let failed = false;
  return jest.spyOn(Transaction.prototype, 'save').mockImplementation(async function save(...args) {
    if (!failed && this.status === orderStates.REFUNDED) {
      failed = true;
      throw new Error('transaction write unavailable');
    }
    return realSave.apply(this, args);
  });
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  payments.issueRefund.mockResolvedValue({ id: 're_r55', status: 'succeeded', amount: CASH * 100 });
  payments.releaseAuthorization.mockResolvedValue({ id: PI, status: 'canceled' });
  payments.retrievePaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded' });
  payments.findPaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded' });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('R55 — return settlement resumes instead of repeating local steps', () => {
  test('R55.1 confirm-return-received restores stock and claws back exactly once', async () => {
    const { seller, buyer, listing, txn } = await returnFixture('R55.1');
    await makeOrder({ buyer: buyer.user, seller: seller.user, listing, txn });
    failSettledTxnWriteOnce();

    const first = await request(app)
      .post(`/api/orders/${txn._id}/confirm-return-received`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(first.status).toBe(500);

    const listingAfterFirst = await listingState(listing._id);
    const sellerAfterFirst = await sellerState(seller.user._id);
    expect(listingAfterFirst.quantity).toBe(2);
    expect(listingAfterFirst.quantitySold).toBe(-1);
    // available 10 drained first, the rest lands on pending as a receivable.
    expect(sellerAfterFirst.balance.available).toBe(0);
    expect(sellerAfterFirst.balance.pending).toBe(-82);

    const parked = await Transaction.findById(txn._id).lean();
    expect(parked.returnSettlement.inventoryRestoredAt).toBeTruthy();
    expect(parked.returnSettlement.sellerClawedBackAt).toBeTruthy();
    expect(parked.returnSettlement.completedAt).toBeNull();

    const second = await request(app)
      .post(`/api/orders/${txn._id}/confirm-return-received`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(second.status).toBe(200);

    const listingAfterSecond = await listingState(listing._id);
    const sellerAfterSecond = await sellerState(seller.user._id);
    expect(listingAfterSecond.quantity).toBe(2);
    expect(listingAfterSecond.quantitySold).toBe(-1);
    expect(sellerAfterSecond.balance.available).toBe(0);
    expect(sellerAfterSecond.balance.pending).toBe(-82);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);

    const after = await Transaction.findById(txn._id).lean();
    expect(after.status).toBe(orderStates.REFUNDED);
    expect(after.returnSettlement.completedAt).toBeTruthy();
    expect((await User.findById(buyer.user._id).lean()).balance.available).toBe(10 + CREDIT);
  });

  test('R55.2 process-return resumes at the ledger step', async () => {
    const { seller, buyer, listing, txn } = await returnFixture('R55.2');
    await makeOrder({ buyer: buyer.user, seller: seller.user, listing, txn });
    failSettledTxnWriteOnce();

    const first = await request(app)
      .post(`/api/orders/${txn._id}/process-return`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(first.status).toBe(500);
    expect((await listingState(listing._id)).quantity).toBe(2);

    const second = await request(app)
      .post(`/api/orders/${txn._id}/process-return`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(second.status).toBe(200);

    const listingAfter = await listingState(listing._id);
    const sellerAfter = await sellerState(seller.user._id);
    expect(listingAfter.quantity).toBe(2);
    expect(listingAfter.quantitySold).toBe(-1);
    expect(sellerAfter.balance.available).toBe(0);
    expect(sellerAfter.balance.pending).toBe(-82);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    expect((await Transaction.findById(txn._id).lean()).status).toBe(orderStates.REFUNDED);
  });

  test('R55.3 Returns Center receive resumes at the ledger step', async () => {
    const { seller, buyer, listing, txn } = await returnFixture('R55.3');
    const returnRequest = await Return.create({
      transaction: txn._id, buyer: buyer.user._id, seller: seller.user._id,
      listing: listing._id, reason: 'Defective', status: 'shipped',
      refundAmount: TOTAL, returnShippingResponsibility: 'seller',
    });

    // Fail the final Return write (the first is the tracking mirror), after the
    // provider refund and the whole local unwind have run.
    const realSave = Return.prototype.save;
    let saves = 0;
    jest.spyOn(Return.prototype, 'save').mockImplementation(async function save(...args) {
      saves += 1;
      if (saves === 2) throw new Error('return write unavailable');
      return realSave.apply(this, args);
    });

    const first = await request(app)
      .put(`/api/returns/${returnRequest._id}/receive`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(first.status).toBe(500);

    const listingAfterFirst = await listingState(listing._id);
    const sellerAfterFirst = await sellerState(seller.user._id);
    expect(listingAfterFirst.quantity).toBe(2);
    expect(listingAfterFirst.quantitySold).toBe(-1);
    expect(sellerAfterFirst.balance.available).toBe(0);
    expect(sellerAfterFirst.balance.pending).toBe(-82);
    expect((await Transaction.findById(txn._id).lean()).returnSettlement.inventoryRestoredAt).toBeTruthy();

    const second = await request(app)
      .put(`/api/returns/${returnRequest._id}/receive`)
      .set('Authorization', `Bearer ${seller.token}`).send({});
    expect(second.status).toBe(200);

    const listingAfter = await listingState(listing._id);
    const sellerAfter = await sellerState(seller.user._id);
    expect(listingAfter.quantity).toBe(2);
    expect(listingAfter.quantitySold).toBe(-1);
    expect(sellerAfter.balance.available).toBe(0);
    expect(sellerAfter.balance.pending).toBe(-82);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    expect((await Return.findById(returnRequest._id).lean()).status).toBe('refunded');
    expect((await Transaction.findById(txn._id).lean()).returnSettlement.completedAt).toBeTruthy();
  });

  test('R55.4 the auto-return cron resumes at the ledger step', async () => {
    const { seller, buyer, listing, txn } = await returnFixture('R55.4');
    // Fund the seller so a duplicated clawback is visible in `available`
    // (the legacy cron floors `pending` at zero, hiding a second withdrawal).
    await User.collection.updateOne(
      { _id: seller.user._id },
      { $set: { 'balance.available': 200 } },
    );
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
    failSettledTxnWriteOnce();

    await autoProcessReturns();
    const listingAfterFirst = await listingState(listing._id);
    const sellerAfterFirst = await sellerState(seller.user._id);
    expect(listingAfterFirst.quantity).toBe(2);
    expect(listingAfterFirst.quantitySold).toBe(-1);
    expect(sellerAfterFirst.balance.available).toBe(108);
    expect(sellerAfterFirst.balance.pending).toBe(0);
    expect((await Transaction.findById(txn._id).lean()).status).toBe(orderStates.RETURN_IN_TRANSIT);

    await autoProcessReturns();
    const listingAfter = await listingState(listing._id);
    const sellerAfter = await sellerState(seller.user._id);
    const after = await Transaction.findById(txn._id).lean();
    expect(listingAfter.quantity).toBe(2);
    expect(listingAfter.quantitySold).toBe(-1);
    expect(sellerAfter.balance.available).toBe(108);
    expect(sellerAfter.balance.pending).toBe(0);
    expect(after.status).toBe(orderStates.REFUNDED);
    expect(after.returnSettlement.completedAt).toBeTruthy();
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    expect((await User.findById(buyer.user._id).lean()).balance.available).toBe(10 + CREDIT);
  });
});

describe('R55 — the settlement ledger stays internal', () => {
  test('R55.5 seller payloads do not expose per-step markers', async () => {
    const { sanitizeTransactionForViewer } = require('../utils/transactionView');
    const txn = {
      _id: 'txn_r55',
      buyer: 'buyer_r55',
      seller: 'seller_r55',
      status: 'refunded',
      currency: 'EUR',
      returnSettlement: {
        inventoryRestoredAt: new Date(),
        boostReversedAt: new Date(),
        payoutRefundedAt: new Date(),
        sellerClawedBackAt: new Date(),
        postageChargedAt: new Date(),
        completedAt: new Date(),
      },
      paymentBreakdown: {
        subtotal: 100,
        totalPaid: TOTAL,
        sellerEarnings: SELLER_EARNINGS,
        paymentIntentId: PI,
        accountCredit: CREDIT,
      },
    };

    const view = sanitizeTransactionForViewer(txn, 'seller_r55');
    expect(view.returnSettlement).toBeUndefined();
    expect(JSON.stringify(view).includes('inventoryRestoredAt')).toBe(false);
    expect(view.paymentBreakdown.totalPaid).toBe(TOTAL);
  });
});
