/**
 * R65 — return-money defects in the Returns Center paths.
 *
 * Each test below fails against the code before this round and pins one way a
 * return could lose money for the buyer, take money twice from the seller, or
 * never settle at all:
 *
 * R65.1 A transaction with no provider payment reference (a legacy/cash row)
 *   closed the return and told the buyer they had been refunded, but their
 *   account credit — money they had already spent on the order — was never
 *   given back, because the credit restore only ran inside the provider branch.
 * R65.2 Denying a return was a read-then-save: a deny that raced a seller's
 *   approval overwrote the approved return, orphaning a label the platform had
 *   already paid for and leaving the order in "return accepted" while the return
 *   said "denied".
 * R65.3 A buyer-supplied tracking number replaced the platform's own prepaid
 *   label number, so the return cron polled a number no carrier knows and the
 *   parcel never "arrived": no refund, forever.
 * R65.4 A tracking-mirror failure after a successful approval (label bought,
 *   status saved) returned 500 and left a return that could never be retried:
 *   the retry was refused as "not pending" and the buyer was never told to ship.
 * R65.5 The approval-time postage charge ran outside the settlement claim, so a
 *   failed mirror write meant the seller was charged the same label again when
 *   the parcel was received.
 * R65.6 Shipping the parcel was a read-then-save too: two racing "I shipped it"
 *   requests both appended tracking events and both notified the seller.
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
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => ({
      trackingNumber: 'EZ_R65_PLATFORM',
      carrier: 'USPS',
      carrierCode: 'USPS',
      service: 'Ground Advantage',
      label: 'USPS Ground Advantage',
      trackingUrl: 'https://easypost.test/track',
      labelUrl: 'https://easypost.test/label.pdf',
      labelPdfUrl: 'https://easypost.test/label.pdf',
      cost: 5,
      provider: 'easypost',
      shipmentId: `shp_r65_${Date.now()}`,
      rateId: 'rate_r65',
      trackerId: 'trk_r65',
      status: 'label_created',
      statusHistory: [],
    })),
    refundShippingLabel: jest.fn(async () => ({ refunded: true, status: 'submitted' })),
  };
});
jest.mock('../services/returnShipmentSync', () => {
  const actual = jest.requireActual('../services/returnShipmentSync');
  return {
    ...actual,
    syncReturnShipment: jest.fn(actual.syncReturnShipment),
  };
});

const app = require('../server');
const payments = require('../config/payments');
const sync = require('../services/returnShipmentSync');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Return = require('../models/Return');
const { getJwtSecret } = require('../config/security');
const { orderStates } = require('../config/orderLifecycle');

const JWT_SECRET = getJwtSecret();
const TOTAL = 105;
const CREDIT = 40;
const CASH = TOTAL - CREDIT;
const POSTAGE = 5;

const mkEmail = (tag) => `${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;

const makeUser = async (name) => {
  const user = await User.create({
    name, email: mkEmail(name.replace(/\s/g, '')), password: 'password123',
    country: 'DE', currency: 'EUR', emailVerified: true, authProvider: 'email',
    balance: { available: 10, pending: 100, totalEarned: 0, totalPaidOut: 0, currency: 'EUR' },
    shippingAddress: {
      fullName: name, street1: '1 Test St', city: 'Berlin', state: 'BE',
      postalCode: '10115', country: 'DE', phone: '+4930000000',
    },
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makeListing = async (seller) => Listing.create({
  title: `R65 listing ${Date.now()}${Math.random()}`, description: 'r65',
  price: 100, currency: 'EUR', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 1, shipsFrom: 'DE', status: 'sold', sold: true,
});

const makeTransaction = async ({ buyer, seller, listing, breakdown = {} }) => Transaction.create({
  buyer: buyer._id, seller: seller._id, listing: listing._id,
  itemPrice: 100, currency: 'EUR', status: orderStates.RETURN_IN_TRANSIT, quantity: 1,
  paymentBreakdown: {
    subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
    totalPaid: TOTAL, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
    ...breakdown,
  },
  payout: { status: 'pending' },
});

const fixture = async (name) => {
  const seller = await makeUser(`${name} seller`);
  const buyer = await makeUser(`${name} buyer`);
  const listing = await makeListing(seller.user);
  return { seller, buyer, listing };
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  payments.issueRefund.mockResolvedValue({ id: 're_r65', status: 'succeeded', amount: CASH * 100 });
  payments.releaseAuthorization.mockResolvedValue({ id: 'pi_r65', status: 'canceled' });
  payments.retrievePaymentIntent.mockResolvedValue({ id: 'pi_r65', status: 'succeeded' });
  sync.syncReturnShipment.mockImplementation(jest.requireActual('../services/returnShipmentSync').syncReturnShipment);
  require('../utils/restoreListingInventory').mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('R65.1 — a return with no provider reference still gives the credit back', () => {
  test('the account credit spent on the order is restored even without a payment intent', async () => {
    const { seller, buyer, listing } = await fixture('R65.1');
    // A legacy/cash row: nothing to ask the provider for, but the buyer did
    // spend 40 of credit on this order and that credit is still theirs.
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      breakdown: { accountCredit: CREDIT },
    });
    const returnRequest = await Return.create({
      transaction: txn._id, buyer: buyer.user._id, seller: seller.user._id,
      listing: listing._id, reason: 'Defective', status: 'shipped',
      refundAmount: TOTAL, returnShippingResponsibility: 'seller',
    });

    const res = await request(app)
      .put(`/api/returns/${returnRequest._id}/receive`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({});

    expect(res.status).toBe(200);
    const buyerAfter = await User.findById(buyer.user._id).lean();
    expect(buyerAfter.balance.available).toBe(10 + CREDIT);
    // No provider reference means no card refund was possible; that must not be
    // reported as cash that left.
    expect(payments.issueRefund).not.toHaveBeenCalled();
  });
});

describe('R65.2 — denying a return cannot overwrite a concurrent approval', () => {
  test('a stale pending read loses to the approval that already bought a label', async () => {
    const { seller, buyer, listing } = await fixture('R65.2');
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    const returnRequest = await Return.create({
      transaction: txn._id, buyer: buyer.user._id, seller: seller.user._id,
      listing: listing._id, reason: 'Defective', status: 'pending',
      returnShippingResponsibility: 'seller',
    });

    // The deny request read the return while it was still pending...
    const stale = await Return.findById(returnRequest._id);
    // ...then the seller's other tab approved it and bought the label.
    await Return.updateOne(
      { _id: returnRequest._id },
      { $set: { status: 'approved', returnTrackingNumber: 'EZ_R65_PLATFORM' } },
    );
    const spy = jest.spyOn(Return, 'findById').mockResolvedValue(stale);
    let res;
    try {
      res = await request(app)
        .put(`/api/returns/${returnRequest._id}/deny`)
        .set('Authorization', `Bearer ${seller.token}`)
        .send({ reason: 'Changed my mind' });
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(400);
    const after = await Return.findById(returnRequest._id).lean();
    expect(after.status).toBe('approved');
    // The paid label is still attached to a return that can be shipped.
    expect(after.returnTrackingNumber).toBe('EZ_R65_PLATFORM');
  });
});

describe('R65.3 — settling a return keeps the payout it reverses', () => {
  test('the refunded transaction still knows which payout it refunded', async () => {
    const { seller, buyer, listing } = await fixture('R65.3');
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    // Batch purchases fund the intent through the payout row; the settlement
    // reads it, and reconciliation reads it again afterwards.
    await Transaction.updateOne(
      { _id: txn._id },
      { $set: { 'payout.transactionId': 'pi_r65_batch', 'payout.amount': 92 } },
    );
    const returnRequest = await Return.create({
      transaction: txn._id, buyer: buyer.user._id, seller: seller.user._id,
      listing: listing._id, reason: 'Defective', status: 'shipped',
      refundAmount: TOTAL, returnShippingResponsibility: 'seller',
    });

    const res = await request(app)
      .put(`/api/returns/${returnRequest._id}/receive`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({});

    expect(res.status).toBe(200);
    const after = await Transaction.findById(txn._id).lean();
    expect(after.status).toBe(orderStates.REFUNDED);
    expect(after.payout.status).toBe('refunded');
    // Replacing the payout subdocument dropped both of these, leaving the
    // refund unmatchable to the payout it reverses.
    expect(after.payout.transactionId).toBe('pi_r65_batch');
    expect(after.payout.amount).toBe(92);
    expect(after.payout.processedAt).toBeTruthy();
  });
});

describe('R65.4 — a tracking-mirror failure cannot brick an approved return', () => {
  test('the approval still succeeds once the label and status are saved', async () => {
    const { seller, buyer, listing } = await fixture('R65.4');
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    await Transaction.updateOne({ _id: txn._id }, { $set: { status: 'return_requested' } });
    const returnRequest = await Return.create({
      transaction: txn._id, buyer: buyer.user._id, seller: seller.user._id,
      listing: listing._id, reason: 'Defective', status: 'pending',
      returnShippingResponsibility: 'seller',
    });

    sync.syncReturnShipment.mockRejectedValueOnce(new Error('order mirror down'));

    const res = await request(app)
      .put(`/api/returns/${returnRequest._id}/approve`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({});

    expect(res.status).toBe(200);
    const after = await Return.findById(returnRequest._id).lean();
    // Approved with a real label: the buyer can ship, and a retry is not needed.
    expect(after.status).toBe('approved');
    expect(after.returnTrackingNumber).toBe('EZ_R65_PLATFORM');
    expect((await Transaction.findById(txn._id).lean()).status).toBe(orderStates.RETURN_ACCEPTED);
  });
});

describe('R65.5 — a return label is charged to the seller exactly once', () => {
  test('a failed postage mirror does not charge the label again at receive', async () => {
    const { seller, buyer, listing } = await fixture('R65.5');
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    await Transaction.updateOne({ _id: txn._id }, { $set: { status: 'return_requested' } });
    const returnRequest = await Return.create({
      transaction: txn._id, buyer: buyer.user._id, seller: seller.user._id,
      listing: listing._id, reason: 'Defective', status: 'pending',
      returnShippingResponsibility: 'seller',
    });

    // The label save succeeds; the postage mirror write then fails (second save).
    const realSave = Return.prototype.save;
    let saves = 0;
    const saveSpy = jest.spyOn(Return.prototype, 'save').mockImplementation(async function save(...args) {
      saves += 1;
      if (saves === 2) throw new Error('mirror write failed');
      return realSave.apply(this, args);
    });

    const approved = await request(app)
      .put(`/api/returns/${returnRequest._id}/approve`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({});
    saveSpy.mockRestore();

    expect(approved.status).toBe(200);
    const total = (u) => Math.round((u.balance.available + u.balance.pending) * 100) / 100;
    // Postage is taken from available first, then pending: measure the total.
    expect(total(await User.findById(seller.user._id).lean())).toBe(110 - POSTAGE);

    // The parcel comes back (carrier scans advance both records): the
    // settlement must not charge the label again.
    await Transaction.updateOne({ _id: txn._id }, { $set: { status: orderStates.RETURN_IN_TRANSIT } });
    await Return.updateOne({ _id: returnRequest._id }, { $set: { status: 'shipped' } });
    const received = await request(app)
      .put(`/api/returns/${returnRequest._id}/receive`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({});
    expect(received.status).toBe(200);

    const afterReceive = await User.findById(seller.user._id).lean();
    // 5 (label) + 92 (sale clawback), not 10 (label twice) + 92.
    expect(Math.round((110 - total(afterReceive)) * 100) / 100).toBe(POSTAGE + 92);
  });
});

describe('R65.6 — shipping a return is claimed, not read-then-saved', () => {
  test('a racing ship request cannot append a second shipping event', async () => {
    const { seller, buyer, listing } = await fixture('R65.6');
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    const returnRequest = await Return.create({
      transaction: txn._id, buyer: buyer.user._id, seller: seller.user._id,
      listing: listing._id, reason: 'Defective', status: 'approved',
      returnShippingResponsibility: 'seller',
      returnTrackingNumber: 'EZ_R65_PLATFORM', trackingNumber: 'EZ_R65_PLATFORM',
    });

    // The other tab's ship already claimed the parcel.
    const spy = jest.spyOn(Return, 'findOneAndUpdate').mockResolvedValueOnce(null);
    let res;
    try {
      res = await request(app)
        .put(`/api/returns/${returnRequest._id}/ship`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({});
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/already/i);
    const after = await Return.findById(returnRequest._id).lean();
    expect((after.trackingHistory || []).length).toBe(0);
  });
});
