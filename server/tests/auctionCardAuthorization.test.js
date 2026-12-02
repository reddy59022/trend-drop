/**
 * Auction card authorization, binding bids and automatic settlement.
 *
 * Product contract:
 *  - To participate, a bidder must authorize their card for the full winning
 *    total of the bid: item + shipping (the label the platform buys) + buyer
 *    protection. The authorization is created before the bid and is the only
 *    way the bid endpoint accepts a bid.
 *  - Bids are final: every bid requires explicit consent and there is no retract
 *    path.
 *  - When the auction closes, the winner's hold is captured automatically for
 *    that total, the label is bought, the seller is credited the winning bid
 *    minus the 8% platform fee, and the order is created paid. Auction orders
 *    cannot be cancelled by the buyer.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Auction = require('../models/Auction');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const { settleClosedAuctions } = require('../config/cron');

const ADDRESS = {
  fullName: 'Ada Lovelace',
  street1: '1 Market Street',
  city: 'San Francisco',
  state: 'CA',
  postalCode: '94105',
  country: 'US',
  phone: '+14155550123',
};

const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '1h' });

const makeUser = async (tag, country = 'US', currency = 'USD') => User.create({
  name: `Auction ${tag}`,
  email: `${tag}_${Date.now()}_${Math.random().toString(16).slice(2)}@example.com`,
  password: 'hashed',
  emailVerified: true,
  authProvider: 'email',
  country,
  currency,
  shippingAddress: ADDRESS,
  balance: { available: 0, pending: 0, currency },
});

const makeListing = (sellerId) => Listing.create({
  title: 'Card authorization auction lot',
  description: 'Auction lot',
  price: 100,
  category: 'Men',
  condition: 'Good',
  seller: sellerId,
  shipsFrom: 'US',
  weight: 1,
  available: true,
  sold: false,
  status: 'active',
});

const makeAuction = (sellerId, listingId) => Auction.create({
  listing: listingId,
  seller: sellerId,
  startTime: new Date(Date.now() - 60 * 60 * 1000),
  endTime: new Date(Date.now() + 60 * 60 * 1000),
  reservePrice: 0,
  currentBid: 0,
  currency: 'USD',
  minBidIncrement: 1,
  status: 'active',
});

async function authorizeBid(token, auctionId, amount) {
  const res = await request(app)
    .post(`/api/auctions/${auctionId}/bid-intent`)
    .set('Authorization', `Bearer ${token}`)
    .send({ amount, shippingAddress: ADDRESS });
  if (res.statusCode === 200) {
    // The browser confirms the card; the test harness marks the hold confirmed.
    const stored = global.__mockPaymentIntents[res.body.paymentIntentId];
    if (stored) stored.status = 'requires_capture';
  }
  return res;
}

describe('auction card authorization and automatic settlement', () => {
  let seller;
  let buyer;
  let rival;
  let listing;
  let auction;
  let sellerToken;
  let buyerToken;
  let rivalToken;

  beforeEach(async () => {
    seller = await makeUser('seller');
    buyer = await makeUser('buyer');
    rival = await makeUser('rival');
    listing = await makeListing(seller._id);
    auction = await makeAuction(seller._id, listing._id);
    sellerToken = tokenFor(seller._id);
    buyerToken = tokenFor(buyer._id);
    rivalToken = tokenFor(rival._id);
  });

  afterEach(async () => {
    await AuctionBidAuthorization.deleteMany({ auction: auction._id });
    await Transaction.deleteMany({ auction: auction._id });
    await Order.deleteMany({ auction: auction._id });
    await Auction.deleteOne({ _id: auction._id });
    await Listing.deleteOne({ _id: listing._id });
    await User.deleteMany({ _id: { $in: [seller._id, buyer._id, rival._id] } });
  });

  test('a bid quote includes shipping, buyer protection and the 8% seller fee', async () => {
    const res = await authorizeBid(buyerToken, auction._id, 100);
    expect(res.statusCode).toBe(200);
    expect(res.body.currency).toBe('USD');
    expect(res.body.paymentIntentId).toMatch(/^pi_/);
    expect(res.body.breakdown.itemAmount).toBe(100);
    expect(res.body.breakdown.shippingCost).toBeGreaterThan(0);
    expect(res.body.breakdown.buyerProtectionFee).toBe(5);
    expect(res.body.breakdown.totalPaid)
      .toBeCloseTo(100 + res.body.breakdown.shippingCost + 5, 2);
    expect(res.body.breakdown.platformFeePercent).toBe(8);
    expect(res.body.breakdown.platformFee).toBeCloseTo(8, 2);
    expect(res.body.breakdown.sellerEarnings).toBeCloseTo(92, 2);
    expect(res.body.consent).toMatch(/binding/i);
  });

  test('a bid without card authorization or consent is refused', async () => {
    const noConsent = await request(app)
      .post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ amount: 100, shippingAddress: ADDRESS });
    expect(noConsent.statusCode).toBe(400);
    expect(noConsent.body.code).toBe('BID_CONSENT_REQUIRED');

    const noAuth = await request(app)
      .post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ amount: 100, consent: true, shippingAddress: ADDRESS });
    expect(noAuth.statusCode).toBe(402);
    expect(noAuth.body.code).toBe('BID_AUTHORIZATION_REQUIRED');
  });

  test('the authorization must match the bid amount', async () => {
    const auth = await authorizeBid(buyerToken, auction._id, 100);
    expect(auth.statusCode).toBe(200);

    const res = await request(app)
      .post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ amount: 150, paymentIntentId: auth.body.paymentIntentId, consent: true, shippingAddress: ADDRESS });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('BID_AUTHORIZATION_MISMATCH');
  });

  test('a winning bid is charged automatically with shipping and the seller gets bid minus 8%', async () => {
    const winnerAuth = await authorizeBid(buyerToken, auction._id, 100);
    expect(winnerAuth.statusCode).toBe(200);
    const bid = await request(app)
      .post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        amount: 100,
        paymentIntentId: winnerAuth.body.paymentIntentId,
        consent: true,
        shippingAddress: ADDRESS,
      });
    expect(bid.statusCode).toBe(200);

    // A rival holds a higher bid, then is outbid; the losing hold must be freed.
    const rivalAuth = await authorizeBid(rivalToken, auction._id, 110);
    expect(rivalAuth.statusCode).toBe(200);
    const rivalBid = await request(app)
      .post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${rivalToken}`)
      .send({ amount: 110, paymentIntentId: rivalAuth.body.paymentIntentId, consent: true, shippingAddress: ADDRESS });
    expect(rivalBid.statusCode).toBe(200);

    const finalAuth = await authorizeBid(buyerToken, auction._id, 120);
    const finalBid = await request(app)
      .post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ amount: 120, paymentIntentId: finalAuth.body.paymentIntentId, consent: true, shippingAddress: ADDRESS });
    expect(finalBid.statusCode).toBe(200);

    const winnerTotal = finalAuth.body.breakdown.totalPaid;
    const winnerShipping = finalAuth.body.breakdown.shippingCost;

    // The auction ends; the seller's close must settle it, not leave an unpaid win.
    auction.endTime = new Date(Date.now() - 60 * 1000);
    await auction.save();

    const close = await request(app)
      .post(`/api/auctions/${auction._id}/close`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(close.statusCode).toBe(200);

    const transaction = await Transaction.findOne({ auction: auction._id });
    expect(transaction.status).toBe('paid');
    expect(transaction.paymentBreakdown.shippingCost).toBeCloseTo(winnerShipping, 2);
    expect(transaction.paymentBreakdown.totalPaid).toBeCloseTo(winnerTotal, 2);
    expect(transaction.paymentBreakdown.platformFee).toBeCloseTo(9.6, 2); // 8% of 120
    expect(transaction.paymentBreakdown.sellerEarnings).toBeCloseTo(110.4, 2);
    expect(transaction.paymentBreakdown.paymentIntentId).toBe(finalAuth.body.paymentIntentId);
    expect(global.__mockPaymentIntents[finalAuth.body.paymentIntentId].status).toBe('succeeded');

    const order = await Order.findOne({ auction: auction._id });
    expect(order).toBeTruthy();
    expect(order.totals.shipping).toBeCloseTo(winnerShipping, 2);
    expect(order.totals.total).toBeCloseTo(winnerTotal, 2);
    expect(order.payment.status).toBe('captured');

    const sellerAfter = await User.findById(seller._id);
    expect(sellerAfter.balance.pending).toBeCloseTo(110.4, 2);

    expect(global.__mockPaymentIntents[rivalAuth.body.paymentIntentId].status).toBe('canceled');
    expect(global.__mockPaymentIntents[winnerAuth.body.paymentIntentId].status).toBe('canceled');
  });

  test('public auction responses never expose a bidder card hold or delivery address', async () => {
    const auth = await authorizeBid(buyerToken, auction._id, 100);
    const bid = await request(app)
      .post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ amount: 100, paymentIntentId: auth.body.paymentIntentId, consent: true, shippingAddress: ADDRESS });
    expect(bid.statusCode).toBe(200);

    const publicView = await request(app).get(`/api/auctions/${auction._id}`);
    expect(publicView.statusCode).toBe(200);
    const publicBid = publicView.body.auction.bids[0];
    expect(publicBid.amount).toBe(100);
    expect(publicBid.paymentIntentId).toBeUndefined();
    expect(publicBid.shippingAddress).toBeUndefined();
    expect(publicBid.authorizationTotal).toBeUndefined();
    expect(JSON.stringify(publicView.body)).not.toContain('1 Market Street');
    expect(JSON.stringify(publicView.body)).not.toContain(auth.body.paymentIntentId);
  });

  test('the settlement cron charges and orders an auction that nobody closed manually', async () => {
    const auth = await authorizeBid(buyerToken, auction._id, 100);
    const bid = await request(app)
      .post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ amount: 100, paymentIntentId: auth.body.paymentIntentId, consent: true, shippingAddress: ADDRESS });
    expect(bid.statusCode).toBe(200);

    // The close cron only marks the auction closed; the settlement cron is the
    // one that must find the winner and charge the card without the seller.
    auction.status = 'closed';
    auction.closeFinalized = false;
    auction.endTime = new Date(Date.now() - 60 * 1000);
    await auction.save();
    await settleClosedAuctions();

    const transaction = await Transaction.findOne({ auction: auction._id });
    expect(transaction.status).toBe('paid');
    expect(transaction.paymentBreakdown.shippingCost).toBeGreaterThan(0);
    expect(global.__mockPaymentIntents[auth.body.paymentIntentId].status).toBe('succeeded');
    expect(await Order.findOne({ auction: auction._id })).toBeTruthy();
  });

  test('an auction order cannot be cancelled by the buyer', async () => {
    const auth = await authorizeBid(buyerToken, auction._id, 100);
    await request(app)
      .post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ amount: 100, paymentIntentId: auth.body.paymentIntentId, consent: true, shippingAddress: ADDRESS });
    auction.endTime = new Date(Date.now() - 60 * 1000);
    await auction.save();
    const close = await request(app)
      .post(`/api/auctions/${auction._id}/close`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(close.statusCode).toBe(200);

    const transaction = await Transaction.findOne({ auction: auction._id });
    const cancel = await request(app)
      .post(`/api/orders/${transaction._id}/cancel`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ reason: 'changed my mind' });
    expect(cancel.statusCode).toBe(400);
    expect(cancel.body.code).toBe('AUCTION_ORDER_NON_CANCELLABLE');
  });
});
