/**
 * Defect batch 14 — auction lifecycle deep sweep.
 *
 * Bids, reserve handling, close/settlement, hold release and the payment retry
 * path. Every case below failed before its fix; the comment states the
 * user-visible wrong behaviour.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Auction = require('../models/Auction');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const { grantAuctionAccess } = require('./support/auctionAccess');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (user) => jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });

const ADDRESS = {
  fullName: 'Ada Lovelace',
  street1: '1 Market Street',
  city: 'San Francisco',
  state: 'CA',
  postalCode: '94105',
  country: 'US',
  phone: '+14155550123',
};

const created = { users: [], listings: [], auctions: [] };

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

afterAll(async () => {
  await Transaction.deleteMany({ auction: { $in: created.auctions } });
  await Order.deleteMany({ auction: { $in: created.auctions } });
  await AuctionBidAuthorization.deleteMany({ auction: { $in: created.auctions } });
  await Auction.deleteMany({ _id: { $in: created.auctions } });
  await Listing.deleteMany({ _id: { $in: created.listings } });
  await User.deleteMany({ _id: { $in: created.users } });
  await mongoose.connection.close();
});

const makeUser = async (label, overrides = {}) => {
  const user = await User.create({
    name: `${label} User`,
    email: `${label}_${Date.now()}_${Math.random().toString(36).slice(2)}@test.com`,
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    shippingAddress: { ...ADDRESS, fullName: label },
    balance: { available: 0, pending: 0, currency: 'USD' },
    ...overrides,
  });
  created.users.push(user._id);
  if (overrides.role !== 'suspended') await grantAuctionAccess(user._id);
  return user;
};

const makeListing = async (seller, overrides = {}) => {
  const listing = await Listing.create({
    title: 'Auction sweep lot',
    description: 'Fixture',
    price: 100,
    category: 'Women',
    condition: 'Good',
    images: ['https://example.com/item.jpg'],
    seller,
    shipsFrom: 'US',
    weight: 1,
    quantity: 1,
    status: 'active',
    available: true,
    sold: false,
    currency: 'USD',
    ...overrides,
  });
  created.listings.push(listing._id);
  return listing;
};

const makeAuction = async (seller, listing, overrides = {}) => {
  const auction = await Auction.create({
    listing: listing._id,
    seller: seller._id,
    startTime: new Date(Date.now() - 60 * 60 * 1000),
    endTime: new Date(Date.now() + 60 * 60 * 1000),
    reservePrice: 0,
    currentBid: 0,
    currency: 'USD',
    minBidIncrement: 1,
    status: 'active',
    ...overrides,
  });
  created.auctions.push(auction._id);
  return auction;
};

const authorizeBid = async (token, auctionId, amount, extra = {}) => {
  const res = await request(app)
    .post(`/api/auctions/${auctionId}/bid-intent`)
    .set('Authorization', `Bearer ${token}`)
    .send({ amount, shippingAddress: ADDRESS, ...extra });
  if (res.statusCode === 200) {
    const stored = global.__mockPaymentIntents && global.__mockPaymentIntents[res.body.paymentIntentId];
    if (stored) stored.status = 'requires_capture';
  }
  return res;
};

const placeBid = (token, auctionId, body) => request(app)
  .post(`/api/auctions/${auctionId}/bids`)
  .set('Authorization', `Bearer ${token}`)
  .send(body);

describe('B14.1 auction creation refuses a window that has already ended', () => {
  test('an auction whose end time is in the past is rejected', async () => {
    const seller = await makeUser('b14_late_seller');
    const listing = await makeListing(seller._id);
    const res = await request(app)
      .post('/api/auctions')
      .set('Authorization', `Bearer ${tokenFor(seller)}`)
      .send({
        listingId: listing._id,
        startTime: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
        endTime: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        reservePrice: 90,
        currency: 'USD',
      });
    // Accepted, the lot is stored `active` while every bid answers "Auction has
    // ended": the seller advertised a live auction nobody can bid on.
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/end/i);
  });
});

describe('B14.2 the auction list validates the status filter', () => {
  test('an unknown status value is refused rather than silently returning nothing', async () => {
    const res = await request(app).get('/api/auctions?status=whatever');
    expect(res.statusCode).toBe(400);
  });
});

describe('B14.4 a bid is refused for a lot that can no longer be sold', () => {
  test('a listing sold through another channel mid-auction takes no more bids', async () => {
    const seller = await makeUser('b14_sold_seller');
    const buyer = await makeUser('b14_sold_buyer');
    const listing = await makeListing(seller._id);
    const auction = await makeAuction(seller, listing);

    // The bidder authorizes while the lot is still on sale...
    const auth = await authorizeBid(tokenFor(buyer), auction._id, 100);
    expect(auth.statusCode).toBe(200);
    // ...then the item is bought elsewhere before the bid is submitted.
    await Listing.updateOne({ _id: listing._id }, { $set: { sold: true, available: false } });

    const bid = await placeBid(tokenFor(buyer), auction._id, {
      amount: 100,
      paymentIntentId: auth.body.paymentIntentId,
      consent: true,
    });
    // Accepted, the bidder's card is held for an item the close can never award.
    expect(bid.statusCode).toBe(400);
    expect(bid.body.message).toMatch(/no longer available|not available/i);
  });

  test('a bid authorization is not created for a lot that can no longer be sold', async () => {
    const seller = await makeUser('b14_sold2_seller');
    const buyer = await makeUser('b14_sold2_buyer');
    const listing = await makeListing(seller._id);
    const auction = await makeAuction(seller, listing);
    await Listing.updateOne({ _id: listing._id }, { $set: { sold: true } });

    const auth = await authorizeBid(tokenFor(buyer), auction._id, 100);
    expect(auth.statusCode).toBe(400);
  });
});

describe('B14.5 a close that charged the card still finishes', () => {
  test('a failed notification write does not turn a captured win into a 500', async () => {
    const seller = await makeUser('b14_close_seller');
    const buyer = await makeUser('b14_close_buyer');
    const listing = await makeListing(seller._id);
    const auction = await makeAuction(seller, listing);

    const auth = await authorizeBid(tokenFor(buyer), auction._id, 100);
    expect(auth.statusCode).toBe(200);
    const bid = await placeBid(tokenFor(buyer), auction._id, {
      amount: 100,
      paymentIntentId: auth.body.paymentIntentId,
      consent: true,
    });
    expect(bid.statusCode).toBe(200);

    await Auction.updateOne({ _id: auction._id }, { $set: { endTime: new Date(Date.now() - 60 * 1000) } });

    // The winner's account document is being written elsewhere at this moment.
    const saveSpy = jest.spyOn(User.prototype, 'save').mockRejectedValueOnce(new Error('VersionError: No matching document found'));
    let close;
    try {
      close = await request(app)
        .post(`/api/auctions/${auction._id}/close`)
        .set('Authorization', `Bearer ${tokenFor(seller)}`);
    } finally {
      saveSpy.mockRestore();
    }

    // The card was captured before the notification: answering 500 said the
    // close failed while the buyer's money had already moved.
    expect(close.statusCode).toBe(200);
    const txn = await Transaction.findOne({ auction: auction._id });
    expect(txn.status).toBe('paid');
    const winner = await User.findById(buyer._id).select('notifications').lean();
    expect(winner.notifications.some((n) => /won/i.test(n.message || ''))).toBe(true);
  });
});

describe('B14.6 a bid notification cannot be lost to a concurrent write', () => {
  test('the seller still sees the bid when their account document is being saved', async () => {
    const seller = await makeUser('b14_notify_seller');
    const buyer = await makeUser('b14_notify_buyer');
    const listing = await makeListing(seller._id);
    const auction = await makeAuction(seller, listing);

    const auth = await authorizeBid(tokenFor(buyer), auction._id, 100);
    expect(auth.statusCode).toBe(200);

    const saveSpy = jest.spyOn(User.prototype, 'save').mockRejectedValueOnce(new Error('VersionError: No matching document found'));
    let bid;
    try {
      bid = await placeBid(tokenFor(buyer), auction._id, {
        amount: 100,
        paymentIntentId: auth.body.paymentIntentId,
        consent: true,
      });
    } finally {
      saveSpy.mockRestore();
    }

    expect(bid.statusCode).toBe(200);
    const sellerAfter = await User.findById(seller._id).select('notifications').lean();
    // The unshift/save overwrote nothing but threw, so the bid arrived with no
    // notification at all and the seller never learned about it.
    expect(sellerAfter.notifications.some((n) => /new bid/i.test(n.message || ''))).toBe(true);
  });
});

describe('B14.7 the legacy re-quote cannot 500 on a concurrent order write', () => {
  test('re-quoting a legacy win survives a version conflict on the transaction', async () => {
    const seller = await makeUser('b14_requote_seller');
    const buyer = await makeUser('b14_requote_buyer');
    const listing = await makeListing(seller._id);
    const auction = await makeAuction(seller, listing, {
      status: 'closed',
      winner: buyer._id,
      winningBid: 100,
      winningCurrency: 'USD',
      endTime: new Date(Date.now() - 60 * 1000),
    });
    // A win settled before shipping joined the total: no shipping, no protection.
    await Transaction.create({
      buyer: buyer._id,
      seller: seller._id,
      listing: listing._id,
      auction: auction._id,
      quantity: 1,
      itemPrice: 100,
      currency: 'USD',
      amount: 100,
      status: 'pending',
      platformFee: 0,
      sellerEarnings: 100,
      paymentBreakdown: {
        subtotal: 100, shippingCost: 0, buyerProtectionFee: 0, totalPaid: 0, platformFee: 0, sellerEarnings: 100,
      },
    });

    const saveSpy = jest.spyOn(Transaction.prototype, 'save').mockRejectedValueOnce(new Error('VersionError: No matching document found'));
    let res;
    try {
      res = await request(app)
        .post(`/api/auctions/${auction._id}/payment-intent`)
        .set('Authorization', `Bearer ${tokenFor(buyer)}`);
    } finally {
      saveSpy.mockRestore();
    }

    expect(res.statusCode).toBe(200);
    expect(res.body.paymentIntentId).toMatch(/^pi_/);
  });
});

describe('B14.8 re-listing clears a stale close lease', () => {
  test('a new auction can be closed even when the previous run left a lease', async () => {
    const seller = await makeUser('b14_relist_seller');
    const buyer = await makeUser('b14_relist_buyer');
    const listing = await makeListing(seller._id);
    const previous = await makeAuction(seller, listing, {
      status: 'closed',
      closeFinalized: true,
      endTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
      closeLease: { token: 'crashed-close', expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });

    const relist = await request(app)
      .post('/api/auctions')
      .set('Authorization', `Bearer ${tokenFor(seller)}`)
      .send({
        listingId: listing._id,
        startTime: new Date(Date.now() - 60 * 1000).toISOString(),
        endTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        reservePrice: 0,
        currency: 'USD',
      });
    expect(relist.statusCode).toBe(201);
    expect(String(relist.body.auction._id)).toBe(String(previous._id));

    const auth = await authorizeBid(tokenFor(buyer), previous._id, 50);
    expect(auth.statusCode).toBe(200);
    const bid = await placeBid(tokenFor(buyer), previous._id, {
      amount: 50,
      paymentIntentId: auth.body.paymentIntentId,
      consent: true,
    });
    expect(bid.statusCode).toBe(200);

    await Auction.updateOne({ _id: previous._id }, { $set: { endTime: new Date(Date.now() - 60 * 1000) } });
    const close = await request(app)
      .post(`/api/auctions/${previous._id}/close`)
      .set('Authorization', `Bearer ${tokenFor(seller)}`);
    // The lease belonged to a close that crashed; it must not make the fresh
    // auction unclosable for ten minutes.
    expect(close.statusCode).toBe(200);
  });
});

describe('B14.9 an auction that ended without a winner tells the seller', () => {
  test('the seller is notified when nobody won', async () => {
    const seller = await makeUser('b14_nowinner_seller');
    const listing = await makeListing(seller._id);
    const auction = await makeAuction(seller, listing, {
      endTime: new Date(Date.now() - 60 * 1000),
    });

    const close = await request(app)
      .post(`/api/auctions/${auction._id}/close`)
      .set('Authorization', `Bearer ${tokenFor(seller)}`);
    expect(close.statusCode).toBe(200);

    const sellerAfter = await User.findById(seller._id).select('notifications').lean();
    // The seller got no signal at all: the listing stayed "sold=false, active"
    // and the auction simply disappeared from their console.
    expect(sellerAfter.notifications.some((n) => /ended without a winner|no winner/i.test(n.message || ''))).toBe(true);
  });
});

describe('B14.10 auction settings match the rules the creation endpoint enforces', () => {
  test('the advertised maximum duration is the seven days creation accepts', async () => {
    const res = await request(app).get('/api/auctions/settings');
    expect(res.statusCode).toBe(200);
    // The form was told 30 days while POST /api/auctions refused anything over
    // seven (card holds expire).
    expect(res.body.maxAuctionDuration).toBe(7);
  });
});

describe('B14.11 a refunded win is not reported as paid', () => {
  test('pendingPayment.paid is false once the transaction was refunded', async () => {
    const seller = await makeUser('b14_refund_seller');
    const buyer = await makeUser('b14_refund_buyer');
    const listing = await makeListing(seller._id);
    const auction = await makeAuction(seller, listing, {
      status: 'closed',
      winner: buyer._id,
      winningBid: 80,
      winningCurrency: 'USD',
      endTime: new Date(Date.now() - 60 * 1000),
    });
    await Transaction.create({
      buyer: buyer._id,
      seller: seller._id,
      listing: listing._id,
      auction: auction._id,
      quantity: 1,
      itemPrice: 80,
      currency: 'USD',
      amount: 80,
      status: 'refunded',
      platformFee: 6.4,
      sellerEarnings: 73.6,
      paymentBreakdown: {
        subtotal: 80, shippingCost: 5, buyerProtectionFee: 4, totalPaid: 89, platformFee: 6.4, sellerEarnings: 73.6, paymentIntentId: 'pi_refunded_win',
      },
    });

    const res = await request(app)
      .get(`/api/auctions/${auction._id}`)
      .set('Authorization', `Bearer ${tokenFor(buyer)}`);
    expect(res.statusCode).toBe(200);
    // `paid` is true whenever an intent id exists, so a refunded win told the
    // buyer they still owed/owned a paid order.
    expect(res.body.pendingPayment.paid).toBe(false);
  });
});
