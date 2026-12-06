/**
 * R53 — the remaining money/lifecycle holes from the audit, fixed in one batch.
 *
 * Every test here failed against the code as it stood:
 *  R53.1  a partial refund restored the transaction's WHOLE account credit
 *  R53.2  a return settlement refunded the credit portion to the card too
 *  R53.3  a return settlement recorded 0 as the order's refunded amount
 *  R53.4  a cancel that failed after the provider refund reported 0 on retry
 *  R53.5  the auto-cancel cron reopened a REFUNDED order when its local
 *         unwind failed (the seller could then ship goods nobody paid for)
 *  R53.6  a dispute kept its resolution claim after the provider refunded,
 *         so the half-applied resolution could never be retried
 *  R53.7  a losing auction hold whose release failed was never retried
 *  R53.8  a failed winner charge was never retried
 *  R53.9  every stream poll counted as a new viewer
 *  R53.10 one failing hold update aborted the release of the others
 *  R53.11 the auto-return cron marked an order refunded even when the
 *         provider refund FAILED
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
jest.mock('../services/auctionPayment', () => ({ collectAuctionPayment: jest.fn() }));

const app = require('../server');
const payments = require('../config/payments');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Auction = require('../models/Auction');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const restoreListingInventory = require('../utils/restoreListingInventory');
const { collectAuctionPayment } = require('../services/auctionPayment');
const { restoreTransactionCredit } = require('../utils/accountCredit');
const { releaseLosingAuthorizations } = require('../services/auctionSettlement');
const {
  autoCancelUnshippedOrders,
  autoProcessReturns,
  retryAuctionAuthorizationReleases,
  retryFailedAuctionCharges,
} = require('../config/cron');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const PI = 'pi_r53_credit';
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

const makeListing = async (seller, overrides = {}) => Listing.create({
  title: `R53 listing ${Date.now()}${Math.random()}`, description: 'r53',
  price: 100, currency: 'EUR', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 1, shipsFrom: 'DE', status: 'active',
  ...overrides,
});

const makeTransaction = async ({ buyer, seller, listing, overrides = {} }) => Transaction.create({
  buyer: buyer._id, seller: seller._id, listing: listing._id,
  itemPrice: 100, currency: 'EUR', status: 'paid', quantity: 1,
  paymentBreakdown: {
    subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
    totalPaid: TOTAL, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
    paymentIntentId: PI, accountCredit: CREDIT,
  },
  ...overrides,
});

const makeOrder = async ({ buyer, seller, listing, txn }) => Order.create({
  buyer: buyer._id, sellers: [seller._id], currency: 'EUR',
  items: [{ listing: listing._id, transaction: txn._id, seller: seller._id, title: 'r53', price: 100, quantity: 1, currency: 'EUR' }],
  shipments: [{ seller: seller._id, items: [txn._id], shippingCost: 0, currency: 'EUR', status: 'pending' }],
  totals: { subtotal: 100, shipping: 0, protectionFees: 5, discounts: 0, total: TOTAL },
  payment: { paymentIntentId: PI, status: 'captured', currency: 'EUR', totalHeld: TOTAL },
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  payments.issueRefund.mockResolvedValue({ id: 're_r53', status: 'succeeded' });
  payments.releaseAuthorization.mockResolvedValue({ id: PI, status: 'canceled' });
  payments.retrievePaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded' });
  payments.findPaymentIntent.mockResolvedValue({ id: PI, status: 'succeeded' });
  restoreListingInventory.mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('R53 — refund reconciliation', () => {
  test('R53.1 a partial refund restores only its share of the account credit', async () => {
    const seller = await makeUser('R53 p-seller');
    const buyer = await makeUser('R53 p-buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });

    const restored = await restoreTransactionCredit(txn, { reason: 'partial', amount: 15 });
    expect(restored).toBe(15);

    const buyerAfter = await User.findById(buyer.user._id).lean();
    expect(buyerAfter.balance.available).toBe(10 + 15);
    const stored = await Transaction.findById(txn._id).lean();
    expect(stored.paymentBreakdown.accountCreditRestoredAmount).toBe(15);
    // The un-refunded credit stays spendable on the balance, not re-credited.
    expect(await restoreTransactionCredit(txn, { reason: 'partial', amount: 15 })).toBe(0);
  });

  test('R53.2 a return settlement refunds the card and restores the credit', async () => {
    const seller = await makeUser('R53 r-seller');
    const buyer = await makeUser('R53 r-buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      overrides: { status: 'return_in_transit', payout: { status: 'pending' } },
    });
    const order = await makeOrder({ buyer: buyer.user, seller: seller.user, listing, txn });

    const res = await request(app).post(`/api/orders/${txn._id}/confirm-return-received`)
      .set('Authorization', `Bearer ${seller.token}`).send({});

    expect(res.status).toBe(200);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    const [, amount, currency] = payments.issueRefund.mock.calls[0];
    expect(amount).toBe(CASH);
    expect(currency).toBe('EUR');

    const buyerAfter = await User.findById(buyer.user._id).lean();
    expect(buyerAfter.balance.available).toBe(10 + CREDIT);

    // R53.3 — the consolidated order must record what was refunded.
    const orderAfter = await Order.findById(order._id).lean();
    expect(orderAfter.cancellation.refundAmount).toBe(TOTAL);
    expect(orderAfter.payment.refundAmount).toBe(TOTAL);
  });

  test('R53.4 a cancel that failed after the provider refund still reports it on retry', async () => {
    const buyer = await makeUser('R53 c-buyer');
    const seller = await makeUser('R53 c-seller');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });

    const saveSpy = jest.spyOn(Transaction.prototype, 'save').mockRejectedValueOnce(new Error('db down'));
    const first = await request(app).post(`/api/orders/${txn._id}/cancel`)
      .set('Authorization', `Bearer ${buyer.token}`).send({ reason: 'changed mind' });
    saveSpy.mockRestore();
    expect(first.status).toBe(500);

    const second = await request(app).post(`/api/orders/${txn._id}/cancel`)
      .set('Authorization', `Bearer ${buyer.token}`).send({ reason: 'changed mind' });
    expect(second.status).toBe(200);
    expect(second.body.alreadyCancelled).toBe(true);
    expect(second.body.refundAmount).toBe(TOTAL);
    // The provider was called once: a retry of the acknowledgement must never
    // issue a second refund.
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
  });

  test('R53.5 the auto-cancel cron never reopens an order it already refunded', async () => {
    const seller = await makeUser('R53 ac-seller');
    const buyer = await makeUser('R53 ac-buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      overrides: {
        status: 'paid', shipping: {},
        createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      },
    });

    // Defect batch 14: the restock became a guarded pipeline update (a
    // cancellation must not revive a soft-deleted listing, and quantitySold is
    // clamped at zero), so the same local-unwind failure is injected at the
    // write that performs it now. Every assertion below is unchanged.
    const listingSpy = jest.spyOn(Listing, 'findOneAndUpdate').mockRejectedValueOnce(new Error('db down'));
    await autoCancelUnshippedOrders(Date.now());
    listingSpy.mockRestore();

    const after = await Transaction.findById(txn._id).lean();
    // Money already went back to the buyer; the order must never sit in a
    // shippable state again.
    expect(after.status).not.toBe('paid');
    expect(after.status).toBe('auto_cancelled');
    expect(after.paymentBreakdown.refundedCash).toBe(CASH);
    expect(after.refundReconciliationPending).toBe(true);
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
  });

  test('R53.6 a dispute whose settlement fails after the refund is retryable and refunds once', async () => {
    const seller = await makeUser('R53 d-seller');
    const buyer = await makeUser('R53 d-buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      overrides: { status: 'disputed' },
    });

    restoreListingInventory.mockRejectedValueOnce(new Error('inventory down'));
    const first = await request(app).post(`/api/orders/${txn._id}/resolve-dispute`)
      .set('Authorization', `Bearer ${seller.token}`).send({ resolution: 'refund' });
    expect(first.status).toBe(502);

    const claimed = await Transaction.collection.findOne({ _id: txn._id });
    expect(claimed.disputeResolutionClaimedAt).toBeUndefined();
    expect(claimed.status).toBe('disputed');

    const second = await request(app).post(`/api/orders/${txn._id}/resolve-dispute`)
      .set('Authorization', `Bearer ${seller.token}`).send({ resolution: 'refund' });
    expect(second.status).toBe(200);
    // The provider refund already happened before the failure; the retry only
    // finishes the local unwind.
    expect(payments.issueRefund).toHaveBeenCalledTimes(1);
    const buyerAfter = await User.findById(buyer.user._id).lean();
    expect(buyerAfter.balance.available).toBe(10 + CREDIT);
  });

  test('R53.11 the auto-return cron never marks an order refunded when the provider failed', async () => {
    const seller = await makeUser('R53 ar-seller');
    const buyer = await makeUser('R53 ar-buyer');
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
    payments.issueRefund.mockRejectedValueOnce(new Error('stripe down'));

    await autoProcessReturns();

    const after = await Transaction.findById(txn._id).lean();
    expect(after.status).toBe('return_in_transit');
    const buyerAfter = await User.findById(buyer.user._id).lean();
    expect(buyerAfter.balance.available).toBe(10);
  });
});

describe('R53 — auctions', () => {
  const makeAuction = async ({ seller, listing, overrides = {} }) => Auction.create({
    listing: listing._id, seller: seller._id,
    startTime: new Date(Date.now() - 60 * 60 * 1000),
    endTime: new Date(Date.now() - 60 * 1000),
    status: 'closed', closeFinalized: true, currency: 'EUR',
    reservePrice: 100, currentBid: 100, winningBid: 100,
    ...overrides,
  });

  test('R53.7 losing auction holds are retried after a provider failure', async () => {
    const seller = await makeUser('R53 au-seller');
    const winner = await makeUser('R53 au-winner');
    const loser = await makeUser('R53 au-loser');
    const listing = await makeListing(seller.user, { sold: true, available: false, quantity: 0 });
    const auction = await makeAuction({ seller: seller.user, listing, overrides: { winner: winner.user._id } });
    const hold = await AuctionBidAuthorization.create({
      auction: auction._id, bidder: loser.user._id, paymentIntentId: 'pi_r53_loser',
      bidAmount: 90, totalAmount: 95, currency: 'EUR', status: 'authorized',
    });

    const released = await retryAuctionAuthorizationReleases();

    expect(released).toBe(1);
    expect(payments.releaseAuthorization).toHaveBeenCalledWith('pi_r53_loser');
    const after = await AuctionBidAuthorization.findById(hold._id).lean();
    expect(after.status).toBe('released');
    expect(after.releasedAt).toBeTruthy();
  });

  test('R53.8 a failed winner charge is retried', async () => {
    const seller = await makeUser('R53 aw-seller');
    const winner = await makeUser('R53 aw-winner');
    const listing = await makeListing(seller.user, { sold: true, available: false, quantity: 0 });
    const auction = await makeAuction({ seller: seller.user, listing, overrides: { winner: winner.user._id } });
    const hold = await AuctionBidAuthorization.create({
      auction: auction._id, bidder: winner.user._id, paymentIntentId: 'pi_r53_winner',
      bidAmount: 100, totalAmount: 105, currency: 'EUR', status: 'authorized',
    });
    const txn = await makeTransaction({
      buyer: winner.user, seller: seller.user, listing,
      overrides: {
        auction: auction._id, status: 'pending', paymentIntentId: '',
        paymentBreakdown: {
          subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
          totalPaid: TOTAL, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
          paymentIntentId: '',
        },
      },
    });
    collectAuctionPayment.mockResolvedValue({ transaction: txn });

    const retried = await retryFailedAuctionCharges();

    expect(retried).toBe(1);
    expect(collectAuctionPayment).toHaveBeenCalledTimes(1);
    const args = collectAuctionPayment.mock.calls[0][0];
    expect(args.paymentIntentId).toBe('pi_r53_winner');
    expect(String(args.buyerId)).toBe(String(winner.user._id));
    const after = await Auction.findById(auction._id).lean();
    expect(after.chargeRetriedAt).toBeTruthy();
    expect(String(hold.auction)).toBe(String(auction._id));
  });

  test('R53.9 polling the stream does not inflate the viewer count', async () => {
    const seller = await makeUser('R53 s-seller');
    const viewer = await makeUser('R53 s-viewer');
    const listing = await makeListing(seller.user);
    const auction = await Auction.create({
      listing: listing._id, seller: seller.user._id,
      startTime: new Date(Date.now() - 1000), endTime: new Date(Date.now() + 60 * 60 * 1000),
      status: 'active', currency: 'EUR',
      streamInfo: { streamId: 'stream-r53', isLive: true, startedAt: new Date() },
    });

    const view = (viewerId) => request(app).get(`/api/auctions/${auction._id}/stream`)
      .set('x-viewer-id', viewerId);

    expect((await view(String(viewer.user._id))).status).toBe(200);
    const second = await view(String(viewer.user._id));
    expect(second.status).toBe(200);
    expect(second.body.streamInfo.viewerCount).toBe(1);

    const other = await view('another-viewer');
    expect(other.status).toBe(200);
    expect(other.body.streamInfo.viewerCount).toBe(2);
  });

  test('R53.10 one failing hold update does not abort the remaining releases', async () => {
    const seller = await makeUser('R53 l-seller');
    const listing = await makeListing(seller.user, { sold: true, available: false, quantity: 0 });
    const auction = await makeAuction({ seller: seller.user, listing });
    const bidders = await Promise.all([makeUser('R53 l-a'), makeUser('R53 l-b')]);
    const holds = await Promise.all(bidders.map((b, i) => AuctionBidAuthorization.create({
      auction: auction._id, bidder: b.user._id, paymentIntentId: `pi_r53_hold_${i}`,
      bidAmount: 50, totalAmount: 55, currency: 'EUR', status: 'authorized',
    })));

    jest.spyOn(AuctionBidAuthorization, 'updateOne').mockRejectedValueOnce(new Error('db down'));
    await releaseLosingAuthorizations(auction._id, null);

    const rows = await AuctionBidAuthorization.find({ _id: { $in: holds.map((h) => h._id) } }).lean();
    expect(rows.filter((row) => row.status === 'released')).toHaveLength(1);
    expect(payments.releaseAuthorization).toHaveBeenCalledTimes(2);
  });
});
