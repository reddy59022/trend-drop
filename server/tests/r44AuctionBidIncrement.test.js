/**
 * R44 — the auction bid claim enforced only "higher than the current bid",
 * not the required increment.
 *
 * Two bidders who both read currentBid=100 (increment 5) each validate
 * ">= 105" against that stale read. The winner's 105 lands first; the loser's
 * 106.01 is still greater than 105, so the atomic filter accepted it and the
 * ladder advanced by 1.01 instead of the required 5 — while the previous
 * leader's card hold was released and their bid demoted below the real
 * minimum. The increment must be part of the atomic claim, not only of the
 * read-time check.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Auction = require('../models/Auction');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const { getJwtSecret } = require('../config/security');
const { toUsdCents } = require('../config/currencies');

const JWT_SECRET = getJwtSecret();
const US = {
  fullName: 'R44 Bidder', street1: '44 Auction Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550441',
};

const makeUser = async (name, email) => {
  const user = await User.create({
    name, email, password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email',
    shippingAddress: { ...US },
  });
  const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
  return { user, token };
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

test('R44 a bid below the increment the current leader already set is superseded', async () => {
  const seller = await makeUser('R44 seller', `r44_seller_${Date.now()}@test.com`);
  const bidder = await makeUser('R44 bidder', `r44_bidder_${Date.now()}@test.com`);
  const listing = await Listing.create({
    title: `R44 lot ${Date.now()}`,
    description: 'r44 auction lot',
    price: 100, currency: 'USD', category: 'Men', size: 'M', condition: 'Good',
    images: ['https://example.com/p.jpg'], seller: seller.user._id, available: true,
    quantity: 1, shipsFrom: 'US',
  });
  const auction = await Auction.create({
    listing: listing._id,
    seller: seller.user._id,
    startTime: new Date(Date.now() - 60 * 60 * 1000),
    endTime: new Date(Date.now() + 60 * 60 * 1000),
    status: 'active',
    currency: 'USD',
    startingBid: 100,
    currentBid: 100,
    reservePrice: 100,
    minBidIncrement: 5,
    bids: [],
  });

  // Our request reads the auction while it is still at 100 (minimum bid 105)…
  const stale = await Auction.findById(auction._id);

  // …then a competing bid takes the lead at exactly 105.
  await Auction.updateOne(
    { _id: auction._id },
    {
      $set: { currentBid: 105 },
      $push: {
        bids: {
          bidder: new mongoose.Types.ObjectId(),
          amount: 105,
          currency: 'USD',
          timestamp: new Date(),
        },
      },
    },
  );

  const bidAmount = 106.01;
  const pi = `pi_r44_${Date.now()}`;
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  global.__mockPaymentIntents[pi] = {
    id: pi,
    status: 'requires_capture',
    amount: toUsdCents(bidAmount, 'USD'),
    currency: 'usd',
    metadata: {
      buyerId: bidder.user._id.toString(),
      auctionId: auction._id.toString(),
    },
  };
  await AuctionBidAuthorization.create({
    auction: auction._id,
    bidder: bidder.user._id,
    paymentIntentId: pi,
    bidAmount,
    totalAmount: bidAmount,
    currency: 'USD',
    status: 'authorized',
    shippingAddress: { ...US },
  });

  const spy = jest.spyOn(Auction, 'findById').mockResolvedValueOnce(stale);
  let res;
  try {
    res = await request(app).post(`/api/auctions/${auction._id}/bids`)
      .set('Authorization', `Bearer ${bidder.token}`)
      .send({
        amount: bidAmount,
        currency: 'USD',
        paymentIntentId: pi,
        consent: true,
        shippingAddress: { ...US },
      });
  } finally {
    spy.mockRestore();
  }

  // 106.01 is not a legal next bid when the leader already bid 105 (next: 110).
  expect(res.status).toBe(409);
  expect(res.body.message).toMatch(/superseded/i);

  const after = await Auction.findById(auction._id).lean();
  expect(after.currentBid).toBe(105);
  expect(after.bids).toHaveLength(1);
  // The losing hold is released, never left frozen on the bidder's card.
  expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
  const authorization = await AuctionBidAuthorization.findOne({ paymentIntentId: pi }).lean();
  expect(authorization.status).toBe('released');
});

test('R44b a fractional ladder accepts the legal minimum bid and still rejects short ones', async () => {
  const seller = await makeUser('R44b seller', `r44b_seller_${Date.now()}@test.com`);
  const bidder = await makeUser('R44b bidder', `r44b_bidder_${Date.now()}@test.com`);
  const listing = await Listing.create({
    title: `R44b lot ${Date.now()}`,
    description: 'r44b auction lot',
    price: 1, currency: 'USD', category: 'Men', size: 'M', condition: 'Good',
    images: ['https://example.com/p.jpg'], seller: seller.user._id, available: true,
    quantity: 1, shipsFrom: 'US',
  });
  const auction = await Auction.create({
    listing: listing._id,
    seller: seller.user._id,
    startTime: new Date(Date.now() - 60 * 60 * 1000),
    endTime: new Date(Date.now() + 60 * 60 * 1000),
    status: 'active',
    currency: 'USD',
    startingBid: 0.2,
    currentBid: 0.2,
    reservePrice: 0.2,
    minBidIncrement: 0.1,
    bids: [],
  });

  const authorize = async (amount) => {
    const pi = `pi_r44b_${amount}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    global.__mockPaymentIntents = global.__mockPaymentIntents || {};
    global.__mockPaymentIntents[pi] = {
      id: pi,
      status: 'requires_capture',
      amount: toUsdCents(amount, 'USD'),
      currency: 'usd',
      metadata: { buyerId: bidder.user._id.toString(), auctionId: auction._id.toString() },
    };
    await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: bidder.user._id,
      paymentIntentId: pi,
      bidAmount: amount,
      totalAmount: amount,
      currency: 'USD',
      status: 'authorized',
      shippingAddress: { ...US },
    });
    return pi;
  };

  const place = async (amount) => request(app)
    .post(`/api/auctions/${auction._id}/bids`)
    .set('Authorization', `Bearer ${bidder.token}`)
    .send({
      amount,
      currency: 'USD',
      paymentIntentId: await authorize(amount),
      consent: true,
      shippingAddress: { ...US },
    });

  // 0.2 + 0.1 is 0.30000000000000004 in IEEE-754 double math (unlike 0.3+0.1,
  // which happens to be exact): a raw comparison rejects the legal minimum bid
  // that the read-time check (which rounds to 1e-6) just allowed.
  expect(0.2 + 0.1).toBeGreaterThan(0.3);
  const legal = await place(0.3);
  expect(legal.status).toBe(200);
  expect(legal.body.auction.currentBid).toBe(0.3);

  // The tolerance must not open the door to a short bid: next minimum is 0.4.
  const short = await place(0.35);
  expect(short.status).toBe(400);
  expect(short.body.code).toBe('BID_AUTHORIZATION_STALE');
  const after = await Auction.findById(auction._id).lean();
  expect(after.currentBid).toBe(0.3);
});
