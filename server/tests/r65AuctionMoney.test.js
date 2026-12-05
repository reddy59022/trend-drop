/**
 * R65 — auction money paths: holds that leak, wins that cannot be collected,
 * and sales that are not accounted for.
 *
 * A1  A superseded bid's hold was recorded `released` even when the provider
 *     refused to release it. The release-retry job only looks at `authorized`
 *     rows, so that bidder's money stayed frozen until their bank dropped it
 *     and nothing in the system could free it.
 * A1b Same leak on the bid-intent path, which swaps a bidder's hold every time
 *     they open the authorization sheet again.
 * A2  At close the winning hold was found only through the intent id stored on
 *     the bid document. When that id was stale (an older hold), the lookup found
 *     nothing and the code released EVERY authorized hold — including the
 *     winner's real, binding one. The win then had no hold to charge and could
 *     never be paid through the normal path.
 * A3  The winning hold was used without checking it was authorized for the
 *     winning bid. A hold for a lower amount settled the sale: the card was
 *     captured for the smaller total while the seller was credited the larger
 *     bid, so the platform paid the difference.
 * A4  When the capture failed (declined card, provider outage) the shipping
 *     label had already been bought and was never refunded, and every retry
 *     bought another label for the same parcel.
 * A5  A won auction wrote no payout ledger row. The sale existed as a
 *     transaction and a seller balance credit only, so payout/refund/report
 *     paths that key off `Payout` could not see it.
 * A6  A transaction that was captured but whose Order write failed was never
 *     repaired: every retry returned "already paid" with no order, leaving a
 *     charged buyer with no order, shipment or tracking record.
 * A7  The label's insurance declared value was passed in the market currency,
 *     so a euro lot was insured for its euro number of dollars.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../config/payments', () => {
  const actual = jest.requireActual('../config/payments');
  return {
    ...actual,
    releaseAuthorization: jest.fn(actual.releaseAuthorization),
    capturePaymentIntent: jest.fn(actual.capturePaymentIntent),
  };
});

jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  let labels = 0;
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => {
      labels += 1;
      return {
        shipmentId: `shp_r65_${labels}_${Date.now()}`,
        carrier: 'USPS',
        carrierCode: 'USPS',
        service: 'Ground Advantage',
        trackingNumber: `EZR65${String(labels).padStart(4, '0')}`,
        trackingUrl: 'https://easypost.test/track',
        labelUrl: 'https://easypost.test/label.pdf',
        labelPdfUrl: 'https://easypost.test/label.pdf',
        cost: 4,
        provider: 'easypost',
        rateId: 'rate_r65',
        trackerId: 'trk_r65',
        estimatedDelivery: new Date(Date.now() + 5 * 86400000),
        status: 'label_created',
        statusHistory: [],
      };
    }),
    refundShippingLabel: jest.fn(async () => ({ refunded: true, status: 'submitted' })),
  };
});

const app = require('../server');
const payments = require('../config/payments');
const easypost = require('../services/easypostService');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Auction = require('../models/Auction');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const Order = require('../models/Order');
const Payout = require('../models/Payout');
const { finalizeAuction } = require('../services/auctionSettlement');
const { collectAuctionPayment } = require('../services/auctionPayment');
const { calculatePaymentBreakdown } = require('../config/payments');
const { toUsdCents, toUsdAmount } = require('../config/currencies');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const RUN = `r65_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const mkEmail = (tag) => `${tag}_${RUN}@test.com`;

const US = {
  fullName: 'R65 Bidder', street1: '65 Auction Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550651',
};
const DE = {
  fullName: 'R65 Bieter', street1: 'Auktionstrasse 65', city: 'Berlin',
  state: 'BE', postalCode: '10115', country: 'DE', phone: '+49306565',
};

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const makeUser = async (name, { currency = 'USD', country = 'US', address = US } = {}) => {
  const user = await User.create({
    name,
    email: mkEmail(name.replace(/\s/g, '')),
    password: 'password123',
    country,
    currency,
    emailVerified: true,
    authProvider: 'email',
    shippingAddress: { ...address },
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makeListing = (seller, price = 100, { currency = 'USD', shipsFrom = 'US' } = {}) => Listing.create({
  title: `R65 ${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  description: 'r65 auction lot',
  price,
  currency,
  category: 'Men',
  size: 'M',
  condition: 'Good',
  images: ['https://example.com/r65.jpg'],
  seller: seller._id,
  available: true,
  quantity: 1,
  shipsFrom,
  weight: 0.5,
});

const makeAuction = (seller, listing, {
  currency = 'USD', currentBid = 100, reservePrice = 0, bids = [],
  status = 'active', endTime = new Date(Date.now() - 1000),
} = {}) => Auction.create({
  listing: listing._id,
  seller: seller._id,
  startTime: new Date(Date.now() - 3600 * 1000),
  endTime,
  status,
  currency,
  currentBid,
  reservePrice,
  minBidIncrement: 5,
  bids,
});

/** Register a manual-capture intent in the test harness registry. */
const registerIntent = (id, { amountCents, buyerId, listingId, auctionId, status = 'requires_capture' }) => {
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  global.__mockPaymentIntents[id] = {
    id,
    status,
    amount: amountCents,
    currency: 'usd',
    metadata: {
      buyerId: String(buyerId),
      itemIds: String(listingId),
      auctionId: String(auctionId),
    },
  };
  return id;
};

const registryHas = (id) => (global.__mockPaymentIntents || {})[id];

const quote = (amount, { currency = 'USD', sellerCountry = 'US', buyerCountry = 'US' } = {}) => {
  void currency;
  return calculatePaymentBreakdown(amount, sellerCountry, buyerCountry, 0.5, 1, {
    platformFeePercent: 8,
    freeShipping: false,
  });
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(() => {
  // Keep the real harness behaviour as the default; individual tests override
  // one call to simulate a provider failure.
  jest.clearAllMocks();
  global.__mockPaymentIntents = {};
});

const bidDoc = (bidder, amount, paymentIntentId, currency = 'USD') => {
  const bd = quote(amount);
  return {
    bidder: bidder._id,
    amount,
    currency,
    paymentIntentId,
    authorizationTotal: bd.buyer.totalPaid,
    shippingCost: bd.buyer.shippingCost,
    buyerProtectionFee: bd.buyer.buyerProtectionFee,
    shippingAddress: US,
    timestamp: new Date(Date.now() - 60 * 1000),
  };
};

describe('A1 — a hold the provider refused to release is not recorded as released', () => {
  test('a superseded bid keeps its hold retryable when the provider release fails', async () => {
    const seller = await makeUser('A1 seller');
    const bidder = await makeUser('A1 bidder');
    const listing = await makeListing(seller.user, 100);
    const auction = await makeAuction(seller.user, listing, {
      currentBid: 100,
      endTime: new Date(Date.now() + 3600 * 1000),
    });

    const oldQuote = quote(110);
    const old = await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: bidder.user._id,
      paymentIntentId: `pi_r65_a1_old_${RUN}`,
      bidAmount: 110,
      shippingCost: oldQuote.buyer.shippingCost,
      buyerProtectionFee: oldQuote.buyer.buyerProtectionFee,
      totalAmount: oldQuote.buyer.totalPaid,
      currency: 'USD',
      shippingAddress: US,
    });
    const freshQuote = quote(115);
    const fresh = await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: bidder.user._id,
      paymentIntentId: `pi_r65_a1_new_${RUN}`,
      bidAmount: 115,
      shippingCost: freshQuote.buyer.shippingCost,
      buyerProtectionFee: freshQuote.buyer.buyerProtectionFee,
      totalAmount: freshQuote.buyer.totalPaid,
      currency: 'USD',
      shippingAddress: US,
    });
    registerIntent(fresh.paymentIntentId, {
      amountCents: toUsdCents(fresh.totalAmount, 'USD'),
      buyerId: bidder.user._id,
      listingId: listing._id,
      auctionId: auction._id,
    });

    // The provider does not free the old hold.
    payments.releaseAuthorization.mockRejectedValueOnce(new Error('provider unavailable'));

    const res = await request(app).post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${bidder.token}`)
      .send({ amount: 115, currency: 'USD', paymentIntentId: fresh.paymentIntentId, consent: true, shippingAddress: { ...US } });

    expect(res.status).toBe(200);
    const stored = await AuctionBidAuthorization.findById(old._id).lean();
    // Still live at the provider, so it must stay retryable.
    expect(stored.status).toBe('authorized');
  });
});

describe('A1b — the bid-intent hold swap follows the same rule', () => {
  test('a failed release of the previous authorization leaves it authorized', async () => {
    const seller = await makeUser('A1b seller');
    const bidder = await makeUser('A1b bidder');
    const listing = await makeListing(seller.user, 100);
    const auction = await makeAuction(seller.user, listing, {
      currentBid: 0,
      endTime: new Date(Date.now() + 3600 * 1000),
    });

    const first = await request(app).post(`/api/auctions/${auction._id}/bid-intent`)
      .set('Authorization', `Bearer ${bidder.token}`)
      .send({ amount: 100, shippingAddress: { ...US } });
    expect(first.status).toBe(200);

    payments.releaseAuthorization.mockRejectedValueOnce(new Error('provider unavailable'));

    const second = await request(app).post(`/api/auctions/${auction._id}/bid-intent`)
      .set('Authorization', `Bearer ${bidder.token}`)
      .send({ amount: 120, shippingAddress: { ...US } });
    expect(second.status).toBe(200);

    const stale = await AuctionBidAuthorization.findOne({ paymentIntentId: first.body.paymentIntentId }).lean();
    expect(stale.status).toBe('authorized');
  });
});

describe('A2 — close charges the winner\'s real hold, never releases it as a loser', () => {
  test('a stale intent id on the bid does not turn the winner\'s live hold into a loser hold', async () => {
    const seller = await makeUser('A2 seller');
    const winner = await makeUser('A2 winner');
    const loser = await makeUser('A2 loser');
    const listing = await makeListing(seller.user, 100);
    const auction = await makeAuction(seller.user, listing, {
      currentBid: 100,
      // The bid document points at an intent that no longer exists.
      bids: [bidDoc(winner.user, 100, `pi_r65_a2_stale_${RUN}`)],
    });

    const winQuote = quote(100);
    const liveHold = await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: winner.user._id,
      paymentIntentId: `pi_r65_a2_win_${RUN}`,
      bidAmount: 100,
      shippingCost: winQuote.buyer.shippingCost,
      buyerProtectionFee: winQuote.buyer.buyerProtectionFee,
      totalAmount: winQuote.buyer.totalPaid,
      currency: 'USD',
      shippingAddress: US,
    });
    registerIntent(liveHold.paymentIntentId, {
      amountCents: toUsdCents(liveHold.totalAmount, 'USD'),
      buyerId: winner.user._id,
      listingId: listing._id,
      auctionId: auction._id,
    });
    const loseQuote = quote(95);
    const loserHold = await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: loser.user._id,
      paymentIntentId: `pi_r65_a2_lose_${RUN}`,
      bidAmount: 95,
      shippingCost: loseQuote.buyer.shippingCost,
      buyerProtectionFee: loseQuote.buyer.buyerProtectionFee,
      totalAmount: loseQuote.buyer.totalPaid,
      currency: 'USD',
      shippingAddress: US,
    });
    registerIntent(loserHold.paymentIntentId, {
      amountCents: toUsdCents(loserHold.totalAmount, 'USD'),
      buyerId: loser.user._id,
      listingId: listing._id,
      auctionId: auction._id,
    });

    const result = await finalizeAuction(auction._id);

    // The winner's binding hold is the one that settles the sale...
    expect(result.transaction.status).toBe('paid');
    expect(registryHas(liveHold.paymentIntentId).status).toBe('succeeded');
  // ...and the losing bidder's money is freed.
    expect(registryHas(loserHold.paymentIntentId).status).toBe('canceled');
    expect((await AuctionBidAuthorization.findById(loserHold._id).lean()).status).toBe('released');
    // The platform charged the full winner total, not the bid alone.
    expect(round2(result.transaction.paymentBreakdown.totalPaid)).toBe(round2(winQuote.buyer.totalPaid));
  });
});

describe('A3 — a hold for another amount never settles the winning bid', () => {
  test('an authorization for a lower bid is ignored instead of under-charging the winner', async () => {
    const seller = await makeUser('A3 seller');
    const winner = await makeUser('A3 winner');
    const listing = await makeListing(seller.user, 100);
    const auction = await makeAuction(seller.user, listing, {
      currentBid: 100,
      bids: [bidDoc(winner.user, 100, `pi_r65_a3_${RUN}`)],
    });

    // The row named by the bid was authorized for 50, not the winning 100.
    const cheapQuote = quote(50);
    const cheap = await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: winner.user._id,
      paymentIntentId: `pi_r65_a3_${RUN}`,
      bidAmount: 50,
      shippingCost: cheapQuote.buyer.shippingCost,
      buyerProtectionFee: cheapQuote.buyer.buyerProtectionFee,
      totalAmount: cheapQuote.buyer.totalPaid,
      currency: 'USD',
      shippingAddress: US,
    });
    registerIntent(cheap.paymentIntentId, {
      amountCents: toUsdCents(cheap.totalAmount, 'USD'),
      buyerId: winner.user._id,
      listingId: listing._id,
      auctionId: auction._id,
    });

    const honest = quote(100);
    const result = await finalizeAuction(auction._id);

    // The order is quoted for the real winning bid...
    expect(round2(result.transaction.paymentBreakdown.totalPaid)).toBe(round2(honest.buyer.totalPaid));
    expect(result.transaction.paymentBreakdown.sellerEarnings).toBe(honest.seller.sellerEarnings);
    // ...and the cheaper hold was NOT captured to pay for it.
    expect(registryHas(cheap.paymentIntentId).status).toBe('requires_capture');
    expect(result.transaction.status).toBe('pending');
  });
});

describe('A4 — a failed capture does not strand the label it bought', () => {
  test('the label is refunded and nothing is opened when the card cannot be charged', async () => {
    const seller = await makeUser('A4 seller');
    const buyer = await makeUser('A4 buyer');
    const listing = await makeListing(seller.user, 100);
    const auction = await makeAuction(seller.user, listing, { currentBid: 100, status: 'closed' });
    const totals = quote(100);
    const transaction = await Transaction.create({
      buyer: buyer.user._id,
      seller: seller.user._id,
      listing: listing._id,
      auction: auction._id,
      quantity: 1,
      itemPrice: 100,
      currency: 'USD',
      amount: 100,
      status: 'pending',
      shippingAddress: { ...US },
      paymentBreakdown: {
        subtotal: 100,
        shippingCost: totals.buyer.shippingCost,
        buyerProtectionFee: totals.buyer.buyerProtectionFee,
        tax: 0,
        totalPaid: totals.buyer.totalPaid,
        platformFee: totals.seller.platformFee,
        platformFeePercent: 8,
        sellerEarnings: totals.seller.sellerEarnings,
      },
    });
    const pi = registerIntent(`pi_r65_a4_${RUN}`, {
      amountCents: toUsdCents(totals.buyer.totalPaid, 'USD'),
      buyerId: buyer.user._id,
      listingId: listing._id,
      auctionId: auction._id,
    });

    easypost.createShippingLabel.mockClear();
    easypost.refundShippingLabel.mockClear();
    payments.capturePaymentIntent.mockRejectedValueOnce(Object.assign(new Error('card declined'), { code: 'card_declined' }));

    await expect(collectAuctionPayment({
      auction,
      transaction,
      paymentIntentId: pi,
      shippingAddress: { ...US },
      buyerId: buyer.user._id,
    })).rejects.toMatchObject({ status: 502 });

    const label = easypost.createShippingLabel.mock.results[0].value
      ? await easypost.createShippingLabel.mock.results[0].value
      : null;
    expect(label).toBeTruthy();
    expect(easypost.refundShippingLabel).toHaveBeenCalledWith(label.shipmentId);
    // No order, no capture, and the transaction is still payable.
    expect(await Order.countDocuments({ auction: auction._id })).toBe(0);
    expect((await Transaction.findById(transaction._id).lean()).status).toBe('pending');
    expect(registryHas(pi).amount_captured).toBeFalsy();
  });
});

describe('A5 — a won auction writes the payout ledger row', () => {
  test('capture records a pending payout for the seller', async () => {
    const seller = await makeUser('A5 seller');
    const buyer = await makeUser('A5 buyer');
    const listing = await makeListing(seller.user, 100);
    const auction = await makeAuction(seller.user, listing, { currentBid: 100, status: 'closed' });
    const totals = quote(100);
    const transaction = await Transaction.create({
      buyer: buyer.user._id,
      seller: seller.user._id,
      listing: listing._id,
      auction: auction._id,
      quantity: 1,
      itemPrice: 100,
      currency: 'USD',
      amount: 100,
      status: 'pending',
      shippingAddress: { ...US },
      paymentBreakdown: {
        subtotal: 100,
        shippingCost: totals.buyer.shippingCost,
        buyerProtectionFee: totals.buyer.buyerProtectionFee,
        tax: 0,
        totalPaid: totals.buyer.totalPaid,
        platformFee: totals.seller.platformFee,
        platformFeePercent: 8,
        sellerEarnings: totals.seller.sellerEarnings,
      },
    });
    const pi = registerIntent(`pi_r65_a5_${RUN}`, {
      amountCents: toUsdCents(totals.buyer.totalPaid, 'USD'),
      buyerId: buyer.user._id,
      listingId: listing._id,
      auctionId: auction._id,
    });

    await collectAuctionPayment({
      auction,
      transaction,
      paymentIntentId: pi,
      shippingAddress: { ...US },
      buyerId: buyer.user._id,
    });

    const payout = await Payout.findOne({ transaction: transaction._id }).lean();
    expect(payout).toBeTruthy();
    expect(String(payout.seller)).toBe(String(seller.user._id));
    expect(payout.status).toBe('pending');
    expect(payout.currency).toBe('USD');
    expect(payout.salePrice).toBe(100);
    expect(payout.commissionAmount).toBe(totals.seller.platformFee);
    expect(payout.payoutAmount).toBe(totals.seller.sellerEarnings);
    expect(payout.paymentIntentId).toBe(pi);
  });
});

describe('A6 — a captured win whose order write failed is repaired on retry', () => {
  test('the order is recreated for a paid transaction that has none', async () => {
    const seller = await makeUser('A6 seller');
    const buyer = await makeUser('A6 buyer');
    const listing = await makeListing(seller.user, 100);
    const auction = await makeAuction(seller.user, listing, { currentBid: 100, status: 'closed' });
    const totals = quote(100);
    const paidIntent = `pi_r65_a6_${RUN}`;
    const transaction = await Transaction.create({
      buyer: buyer.user._id,
      seller: seller.user._id,
      listing: listing._id,
      auction: auction._id,
      quantity: 1,
      itemPrice: 100,
      currency: 'USD',
      amount: 100,
      status: 'paid',
      shippingAddress: { ...US },
      shipping: {
        carrier: 'USPS',
        trackingNumber: 'EZR654006',
        trackingUrl: 'https://easypost.test/track',
        labelUrl: 'https://easypost.test/label.pdf',
      },
      paymentBreakdown: {
        subtotal: 100,
        shippingCost: totals.buyer.shippingCost,
        buyerProtectionFee: totals.buyer.buyerProtectionFee,
        tax: 0,
        totalPaid: totals.buyer.totalPaid,
        platformFee: totals.seller.platformFee,
        platformFeePercent: 8,
        sellerEarnings: totals.seller.sellerEarnings,
        paymentIntentId: paidIntent,
      },
    });
    expect(await Order.countDocuments({ auction: auction._id })).toBe(0);

    const result = await collectAuctionPayment({
      auction,
      transaction,
      paymentIntentId: paidIntent,
      shippingAddress: { ...US },
      buyerId: buyer.user._id,
    });

    expect(result.order).toBeTruthy();
    expect(String(result.order.items[0].transaction)).toBe(String(transaction._id));
    expect(String(result.order.auction)).toBe(String(auction._id));
    expect(result.order.payment.currency).toBe('USD');
    // The retry must not charge or label again.
    expect(easypost.createShippingLabel).not.toHaveBeenCalled();
  });
});

describe('A7 — the label is insured in the settlement currency', () => {
  test('a euro win declares its dollar value to the carrier', async () => {
    const seller = await makeUser('A7 seller', { currency: 'EUR', country: 'DE', address: DE });
    const buyer = await makeUser('A7 buyer', { currency: 'EUR', country: 'DE', address: DE });
    const listing = await makeListing(seller.user, 100, { currency: 'EUR', shipsFrom: 'DE' });
    const auction = await makeAuction(seller.user, listing, { currentBid: 100, currency: 'EUR', status: 'closed' });
    const totals = quote(100, { currency: 'EUR', sellerCountry: 'DE', buyerCountry: 'DE' });
    const transaction = await Transaction.create({
      buyer: buyer.user._id,
      seller: seller.user._id,
      listing: listing._id,
      auction: auction._id,
      quantity: 1,
      itemPrice: 100,
      currency: 'EUR',
      amount: 100,
      status: 'pending',
      shippingAddress: { ...DE },
      paymentBreakdown: {
        subtotal: 100,
        shippingCost: totals.buyer.shippingCost,
        buyerProtectionFee: totals.buyer.buyerProtectionFee,
        tax: 0,
        totalPaid: totals.buyer.totalPaid,
        platformFee: totals.seller.platformFee,
        platformFeePercent: 8,
        sellerEarnings: totals.seller.sellerEarnings,
      },
    });
    const pi = registerIntent(`pi_r65_a7_${RUN}`, {
      amountCents: toUsdCents(totals.buyer.totalPaid, 'EUR'),
      buyerId: buyer.user._id,
      listingId: listing._id,
      auctionId: auction._id,
    });

    easypost.createShippingLabel.mockClear();
    await collectAuctionPayment({
      auction,
      transaction,
      paymentIntentId: pi,
      shippingAddress: { ...DE },
      buyerId: buyer.user._id,
    });

    const call = easypost.createShippingLabel.mock.calls[0][0];
    // Insurance is a USD contract: declaring 108 for a €108 parcel under-insures it.
    expect(round2(call.declaredValue)).toBe(round2(toUsdAmount(totals.buyer.totalPaid, 'EUR')));
  });
});
