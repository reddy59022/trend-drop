/**
 * R66 — return hardening: money, evidence and settlement gaps.
 *
 * Each of R66.1–R66.10 fails against the code before this round (the pair under
 * R66.3 also pins the boundary: no payout row means nothing left to pay):
 *
 * R66.1 A buyer-remorse refund returned the item's LIST price. On a discounted
 *   sale (promo, free shipping) that is more than the buyer ever paid, so
 *   "changed mind" became a small profit at the platform's expense.
 * R66.2 Eligibility required a delivered STATUS or parcel. A carrier delivery
 *   scan (or the buyer's own confirmation) that reached the item before the
 *   lifecycle mirror left a delivered item refused as "not delivered".
 * R66.3 The settlement audit proved the payout step from the transaction's own
 *   `payout.status`, which the receive route sets to `refunded` BEFORE it calls
 *   the provider. A crash there left the Payout row payable, yet the audit
 *   backfilled the step and the sale was refunded AND released to the seller.
 * R66.4 A return label declared the listing's price as its USD customs value, so
 *   a €200 item was insured and declared as $200 — under-insured, and a wrong
 *   customs declaration on every cross-border return.
 * R66.5 Return creation was not atomic with the transaction's transition: a
 *   purchase that moved out of a returnable state between the read and the write
 *   left a pending Return that blocked every future request.
 * R66.6 A failure in the seller-probation bookkeeping 500'd a request whose
 *   Return had already been created, so the buyer's retry was refused forever.
 * R66.7 The daily return reconciliation mirrored the order parcel but never
 *   advanced the transaction lifecycle, so the item stayed "return accepted"
 *   while its parcel was already back.
 * R66.8 Buyer-funded postage was recorded in a SECOND write after the label was
 *   bought; a failure there returned 500 with an already-paid label and no
 *   postage record, so the buyer was refunded in full and the platform paid.
 * R66.9 Receiving a return whose transaction no longer exists claimed the
 *   return as 'received' and then answered 404, leaving it un-receivable and
 *   un-refundable forever.
 * R66.10 Approval bought the prepaid label before checking that the purchase
 *   still exists, paying for postage on a sale that can never be settled.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => ({
      trackingNumber: 'R66-RETURN-LABEL',
      carrier: 'USPS',
      carrierCode: 'USPS',
      service: 'Ground Advantage',
      label: 'USPS Ground Advantage',
      labelUrl: 'https://easypost.test/r66-label.pdf',
      cost: 9.5,
      provider: 'easypost',
      shipmentId: `shp_r66_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      trackerId: 'trk_r66',
      status: 'label_created',
      statusHistory: [],
    })),
    refundShippingLabel: jest.fn(async () => ({ refunded: true, status: 'submitted' })),
  };
});

jest.mock('../utils/sellerProbation', () => {
  const actual = jest.requireActual('../utils/sellerProbation');
  return { ...actual, handleBuyerIssue: jest.fn(async () => null) };
});

const app = require('../server');
const easypost = require('../services/easypostService');
const sellerProbation = require('../utils/sellerProbation');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Return = require('../models/Return');
const Payout = require('../models/Payout');
const { getJwtSecret } = require('../config/security');
const { toUsdAmount } = require('../config/currencies');
const { refundFor, evaluateReturnItem } = require('../services/returnPolicy');
const { generateReturnLabel } = require('../services/returnLabelService');
const { auditReturnSettlement, verdicts } = require('../utils/returnSettlementAudit');
const { syncActiveReturnShipments } = require('../services/returnShipmentSync');
const { createReturnWithEvidence } = require('../test-support/returnEvidenceTestKit');

const JWT_SECRET = getJwtSecret();
const DAY = 24 * 60 * 60 * 1000;
const RUN = `r66_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const tokenFor = (id) => jwt.sign({ id: String(id) }, JWT_SECRET, { expiresIn: '30d' });
const SHIPPING = {
  fullName: 'R66 Buyer', street1: '1 Return Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550123',
};

let seller;
let buyer;
let sellerToken;
let buyerToken;
let listing;

const mkUser = (label) => User.create({
  name: `R66 ${label}`,
  email: `r66_${label}_${RUN}_${Math.random().toString(36).slice(2, 7)}@test.com`,
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
  shippingAddress: { ...SHIPPING, fullName: `R66 ${label}` },
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

const mkListing = (extra = {}) => Listing.create({
  seller: seller._id,
  title: `R66 item ${RUN} ${Math.random().toString(36).slice(2, 6)}`,
  description: 'r66',
  price: 100,
  currency: 'USD',
  category: 'Men',
  condition: 'New with tags',
  quantity: 2,
  available: true,
  sold: false,
  status: 'active',
  shipsFrom: 'US',
  weight: 1,
  ...extra,
});

const mkTxn = async ({ status = 'delivered', extra = {} } = {}) => Transaction.create({
  buyer: buyer._id,
  seller: seller._id,
  listing: listing._id,
  itemPrice: 100,
  currency: 'USD',
  status,
  quantity: 1,
  shippingAddress: { ...SHIPPING, country: 'US' },
  paymentBreakdown: {
    subtotal: 100,
    shippingCost: 8,
    buyerProtectionFee: 5,
    tax: 0,
    totalPaid: 113,
    platformFee: 8,
    platformFeePercent: 8,
    sellerEarnings: 105,
    sellerCredit: 105,
  },
  payout: { status: 'pending' },
  ...extra,
});

const mkReturn = (transactionId, extra = {}) => Return.create({
  transaction: transactionId,
  buyer: buyer._id,
  seller: seller._id,
  listing: listing._id,
  reason: 'Defective',
  status: 'pending',
  refundAmount: 113,
  returnShippingResponsibility: 'seller',
  ...extra,
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await mkUser('Seller');
  buyer = await mkUser('Buyer');
  sellerToken = tokenFor(seller._id);
  buyerToken = tokenFor(buyer._id);
  listing = await mkListing();
});

beforeEach(() => {
  jest.clearAllMocks();
  sellerProbation.handleBuyerIssue.mockResolvedValue(null);
});

describe('R66.1 — a discounted sale cannot refund more than the buyer paid', () => {
  test('buyer remorse refunds the amount paid, not the pre-discount list price', () => {
    // €100 item with a €15 promo: the buyer paid €85 and then changed their mind.
    const capped = refundFor({ responsibility: 'buyer', totalPaid: 85, itemPrice: 100, labelCost: 0 });
    expect(capped.refundAmount).toBe(85);

    // The return label still comes out of that capped amount.
    expect(refundFor({
      responsibility: 'buyer', totalPaid: 85, itemPrice: 100, labelCost: 6,
    }).refundAmount).toBe(79);

    // An undiscounted sale is unchanged, and seller-fault still refunds the payment.
    expect(refundFor({
      responsibility: 'buyer', totalPaid: 140, itemPrice: 100, labelCost: 5,
    }).refundAmount).toBe(95);
    expect(refundFor({
      responsibility: 'seller', totalPaid: 85, itemPrice: 100,
    }).refundAmount).toBe(85);
  });
});

describe('R66.2 — a delivery scan is proof the item arrived', () => {
  test('a carrier delivery that reached the item before the status mirror is returnable', () => {
    const deliveredAt = new Date(Date.now() - 2 * DAY);
    const verdict = evaluateReturnItem({
      transaction: {
        _id: new mongoose.Types.ObjectId(),
        status: 'shipped',
        updatedAt: deliveredAt,
        shipping: { actualDelivery: deliveredAt },
        shippingAddress: { country: 'US' },
      },
    });

    expect(verdict.deliveryBasis).toBe('carrier');
    expect(verdict.code).toBe('eligible');
    expect(verdict.eligible).toBe(true);
  });

  test("the buyer's own delivery confirmation is proof too", () => {
    const confirmedAt = new Date(Date.now() - DAY);
    const verdict = evaluateReturnItem({
      transaction: {
        _id: new mongoose.Types.ObjectId(),
        status: 'in_transit',
        updatedAt: confirmedAt,
        buyerConfirmed: { confirmedAt },
        shipping: {},
        shippingAddress: { country: 'US' },
      },
    });

    expect(verdict.eligible).toBe(true);
    expect(verdict.code).toBe('eligible');
  });
});

describe('R66.3 — only a payout row can prove the payout was refunded', () => {
  test('the pre-refund claim on the transaction is not proof and stays a stall', async () => {
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const txn = await mkTxn({
      status: 'refunded',
      extra: {
        // The receive route marks the transaction before calling the provider…
        payout: { status: 'refunded' },
        returnSettlement: {
          payoutRefundedAt: claimedAt,
          confirmed: ['payoutRefundedAt'],
        },
      },
    });
    // …while the payout row the release job reads is still payable.
    const payable = await Payout.create({
      seller: seller._id,
      transaction: txn._id,
      listing: listing._id,
      salePrice: 100,
      commissionAmount: 8,
      payoutAmount: 92,
      amount: 92,
      currency: 'USD',
      status: 'pending',
    });

    const audit = auditReturnSettlement({
      txn: await Transaction.findById(txn._id).lean(),
      payoutRefunded: false,
      payoutRowExists: true,
      now: Date.now(),
    });
    // A stall is reported (and therefore never backfilled as applied), because
    // the claim alone cannot prove the payout row was refunded.
    expect(audit.verdict).toBe(verdicts.STALLED);
    expect(audit.unapplied.find((entry) => entry.step === 'payoutRefundedAt').proved).toBe(false);
    expect(audit.blockers.join(',')).toMatch(/claimed_not_applied/);
    // No money moved: the row is still payable and needs a human.
    expect((await Payout.findById(payable._id).lean()).status).toBe('pending');
  });

  test('a sale with no payout row has nothing left to pay, so the step is provable', async () => {
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const txn = await mkTxn({
      status: 'refunded',
      extra: {
        payout: { status: 'refunded' },
        returnSettlement: {
          payoutRefundedAt: claimedAt,
          confirmed: ['payoutRefundedAt'],
        },
      },
    });

    const audit = auditReturnSettlement({
      txn: await Transaction.findById(txn._id).lean(),
      payoutRefunded: false,
      payoutRowExists: false,
      now: Date.now(),
    });
    expect(audit.verdict).toBe(verdicts.APPLIED_UNSTAMPED);
    expect(audit.unapplied[0].proved).toBe(true);
  });
});

describe('R66.4 — a return label is insured and declared in USD', () => {
  test('a euro listing is declared at the USD value the platform actually covers', async () => {
    const euroListing = await mkListing({ price: 200, currency: 'EUR' });
    const txn = await mkTxn();
    const returnRequest = await mkReturn(txn._id, { listing: euroListing._id });

    await generateReturnLabel(returnRequest);

    const args = easypost.createShippingLabel.mock.calls[0][0];
    expect(toUsdAmount(200, 'EUR')).not.toBe(200);
    expect(args.declaredValue).toBeCloseTo(toUsdAmount(200, 'EUR'), 2);
  });
});

describe('R66.5 — a return is created atomically with its purchase transition', () => {
  test('a purchase that moved out of a returnable state leaves no blocking Return', async () => {
    const txn = await mkTxn();
    // The transition loses the race: the purchase is no longer returnable when
    // the guarded write runs.
    const spy = jest.spyOn(Transaction, 'findOneAndUpdate').mockResolvedValueOnce(null);

    const res = await createReturnWithEvidence(app, {
      token: buyerToken,
      transactionId: txn._id,
      reason: 'Defective',
    });
    spy.mockRestore();

    expect(res.status).toBe(409);
    expect(await Return.countDocuments({ transaction: txn._id })).toBe(0);
  });
});

describe('R66.6 — probation bookkeeping cannot fail a created return', () => {
  test('the buyer still gets the return even when the seller-issue write fails', async () => {
    const txn = await mkTxn();
    sellerProbation.handleBuyerIssue.mockRejectedValueOnce(new Error('bookkeeping down'));

    const res = await createReturnWithEvidence(app, {
      token: buyerToken,
      transactionId: txn._id,
      reason: 'Defective',
    });

    expect(res.status).toBe(201);
    expect(await Return.countDocuments({ transaction: txn._id })).toBe(1);
  });
});

describe('R66.7 — the daily reconciliation advances the item lifecycle', () => {
  test('a parcel that moved while the item status lagged is repaired', async () => {
    const txn = await mkTxn({ status: 'return_accepted' });
    const returnRequest = await mkReturn(txn._id, {
      status: 'in_transit',
      trackingNumber: `R66RET${Date.now()}`,
      trackingStatus: 'in_transit',
    });

    await syncActiveReturnShipments({ limit: 5000 });

    const stored = await Transaction.findById(txn._id).lean();
    expect(stored.status).toBe('return_in_transit');
    expect((await Return.findById(returnRequest._id).lean()).status).toBe('in_transit');
  });
});

describe('R66.8 — buyer-funded postage is recorded with the label', () => {
  test('one write stores the label, the status and the postage the buyer owes', async () => {
    const txn = await mkTxn({ status: 'return_requested' });
    const returnRequest = await mkReturn(txn._id, {
      reason: 'Changed mind',
      returnShippingResponsibility: 'buyer',
    });

    const original = Return.prototype.save;
    let writes = 0;
    const spy = jest.spyOn(Return.prototype, 'save').mockImplementation(function patchedSave(...args) {
      writes += 1;
      // A second write after the label was bought is exactly the failure this
      // pins: the platform has paid for postage nobody recorded.
      if (writes > 1) return Promise.reject(new Error('second return write failed'));
      return original.apply(this, args);
    });

    const res = await request(app)
      .put(`/api/returns/${returnRequest._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({});
    spy.mockRestore();

    expect(res.status).toBe(200);
    expect(writes).toBe(1);
    expect(Number(res.body.postageChargedToBuyer)).toBe(9.5);

    const stored = await Return.findById(returnRequest._id).lean();
    expect(stored.status).toBe('approved');
    expect(stored.labelCost).toBe(9.5);
    expect(Number(stored.postageChargedToBuyer)).toBe(9.5);
  });
});

describe('R66.9 — a missing purchase does not strand a claimed return', () => {
  test('answering 404 leaves the return retryable instead of stuck at received', async () => {
    const returnRequest = await mkReturn(new mongoose.Types.ObjectId(), { status: 'shipped' });

    const res = await request(app)
      .put(`/api/returns/${returnRequest._id}/receive`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({});

    expect(res.status).toBe(404);
    const stored = await Return.findById(returnRequest._id).lean();
    expect(stored.status).toBe('shipped');
  });
});

describe('R66.10 — no label is bought for a purchase that no longer exists', () => {
  test('approval refuses before paying for postage', async () => {
    const returnRequest = await mkReturn(new mongoose.Types.ObjectId());

    const res = await request(app)
      .put(`/api/returns/${returnRequest._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({});

    expect(res.status).toBe(409);
    expect(easypost.createShippingLabel).not.toHaveBeenCalled();
    const stored = await Return.findById(returnRequest._id).lean();
    expect(stored.status).toBe('pending');
  });
});
