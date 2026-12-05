/**
 * R66 — auctions, offers, bundle rules, promos and offer sharing.
 *
 * Every case below is a defect found by reading the routes, not a stylistic
 * preference:
 *
 *  A1  Cancelling an auction left `streamInfo.isLive` true, so `/stream` kept
 *      serving a live stream for an auction that can never be bought.
 *  A2  A stream could be started after the auction ended (status is still
 *      'active' until the close job runs), advertising a dead lot as live.
 *  A3  The same streamId could be live on two auctions at once, so viewers
 *      landing on one auction's stream were shown another auction's lot.
 *  A4  Re-listing a closed auction reset its bids but left the previous run's
 *      card holds `authorized`: the release-retry job only touches closed
 *      auctions, so those holds were frozen for the bank's whole hold window.
 *  A5  After a win was captured, the winner's other holds (an older bid, a
 *      re-authorized retry) stayed live. The release-retry job skips the
 *      winner's holds, so nothing could ever free them.
 *  A6  `/pay` accepted a shipping address without validating it; the platform
 *      bought a label for an address the carrier rejects (or wrote an order
 *      with no deliverable address) after the card was charged.
 *  A7  The public auction payload exposed the internal close lease token and
 *      the retry back-off stamp.
 *
 *  O1  Updating a bundle rule with an out-of-range percent / minQuantity /
 *      invalid expiry / non-string name answered 500 (Mongoose ValidationError)
 *      instead of 400.
 *  O2  Creating a bundle rule with an invalid expiry, a non-string name, a
 *      string category list or a negative cap answered 500 / stored nonsense.
 *  O3  `validHours` on an offer to likers was unvalidated: a negative or
 *      non-numeric value created offers that were already expired or never
 *      expire; garbage reached Mongoose and 500'd.
 *  O4  The bulk discount price was not rounded to the currency grid, so a
 *      liker was offered 66.9933 where 66.99 is money.
 *  O5  An offer message that was not a string reached Mongoose and 500'd.
 *  O6  The bundle preview unlocked discounts from sold/unavailable listings.
 *  O7  The bundle preview trusted a client quantity beyond available stock, so
 *      the "save" number was inflated by items that cannot be bought.
 *  O8  The bundle discount amount was not rounded to cents.
 *
 *  P1  A promo's usageLimit could be updated to a fractional value, although
 *      creation rejects it.
 *  P2  Promo validation quoted a discount for a listing that can no longer be
 *      bought, and counted unbounded client quantities toward the minimum.
 *
 *  S1  A shared bundle summed the raw prices of listings in different
 *      currencies into one number labelled with the first listing's currency.
 *  S2  `listingIds` was only length-checked, so a string reached Mongoose and
 *      500'd; the bundle price was also not rounded.
 *  S3  Sharing an offer to the same friend id twice created two offers.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  let labels = 0;
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => {
      labels += 1;
      return {
        shipmentId: `shp_r66_${labels}_${Date.now()}`,
        carrier: 'USPS',
        carrierCode: 'USPS',
        service: 'Ground Advantage',
        trackingNumber: `EZR66${String(labels).padStart(4, '0')}`,
        trackingUrl: 'https://easypost.test/track',
        labelUrl: 'https://easypost.test/label.pdf',
        labelPdfUrl: 'https://easypost.test/label.pdf',
        cost: 4,
        provider: 'easypost',
        rateId: 'rate_r66',
        trackerId: 'trk_r66',
        estimatedDelivery: new Date(Date.now() + 5 * 86400000),
        status: 'label_created',
        statusHistory: [],
      };
    }),
    refundShippingLabel: jest.fn(async () => ({ refunded: true, status: 'submitted' })),
  };
});

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Auction = require('../models/Auction');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const Transaction = require('../models/Transaction');
const Offer = require('../models/Offer');
const Promo = require('../models/Promo');
const BundleRule = require('../models/BundleRule');
const { calculatePaymentBreakdown } = require('../config/payments');
const { toUsdCents } = require('../config/currencies');
const { getJwtSecret } = require('../config/security');
const { grantAuctionAccess } = require('./support/auctionAccess');

const JWT_SECRET = getJwtSecret();
const RUN = `r66_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const mkEmail = (tag) => `${tag}_${RUN}@test.com`.toLowerCase().replace(/\s/g, '');

const US = {
  fullName: 'R66 Bidder',
  street1: '66 Auction Way',
  city: 'Austin',
  state: 'TX',
  postalCode: '78701',
  country: 'US',
  phone: '+15555550666',
};

const makeUser = async (name, { address = US } = {}) => {
  const user = await User.create({
    name,
    email: mkEmail(name),
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    shippingAddress: { ...address },
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

let titleSeq = 0;
const makeListing = (seller, overrides = {}) => {
  titleSeq += 1;
  return Listing.create({
    title: `R66 lot ${Date.now()}_${titleSeq}`,
    description: 'r66 lot',
    price: 100,
    currency: 'USD',
    category: 'Men',
    condition: 'Good',
    images: ['https://example.com/r66.jpg'],
    seller: seller._id,
    available: true,
    sold: false,
    status: 'active',
    quantity: 5,
    shipsFrom: 'US',
    weight: 0.5,
    ...overrides,
  });
};

const makeAuction = (seller, listing, overrides = {}) => Auction.create({
  listing: listing._id,
  seller: seller._id,
  startTime: new Date(Date.now() - 3600 * 1000),
  endTime: new Date(Date.now() + 3600 * 1000),
  status: 'active',
  currency: 'USD',
  currentBid: 100,
  reservePrice: 50,
  minBidIncrement: 5,
  ...overrides,
});

const quote = (amount) => calculatePaymentBreakdown(amount, 'US', 'US', 0.5, 1, {
  platformFeePercent: 8,
  freeShipping: false,
});

const registerIntent = (id, { amountCents, buyerId, listingId, auctionId }) => {
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  global.__mockPaymentIntents[id] = {
    id,
    status: 'requires_capture',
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

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(() => {
  global.__mockPaymentIntents = {};
});

describe('A — auction lifecycle and holds', () => {
  test('A1 cancelling an auction stops its live stream', async () => {
    const seller = await makeUser('r66 a1 seller');
    const listing = await makeListing(seller.user);
    const auction = await makeAuction(seller.user, listing, {
      streamInfo: { streamId: `r66-a1-${RUN}`, isLive: true, viewerCount: 3 },
    });

    const del = await request(app)
      .delete(`/api/auctions/${auction._id}`)
      .set('Authorization', `Bearer ${seller.token}`);
    expect(del.status).toBe(200);

    const stored = await Auction.findById(auction._id).lean();
    expect(stored.streamInfo.isLive).toBe(false);

    const stream = await request(app).get(`/api/auctions/${auction._id}/stream`);
    expect(stream.status).toBe(404);
  });

  test('A2 a stream cannot start after the auction ended', async () => {
    const seller = await makeUser('r66 a2 seller');
    const listing = await makeListing(seller.user);
    const auction = await makeAuction(seller.user, listing, {
      endTime: new Date(Date.now() - 60 * 1000),
    });

    const res = await request(app)
      .post(`/api/auctions/${auction._id}/stream/start`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({});
    expect(res.status).toBe(400);
  });

  test('A3 a stream id that is already live on another auction is rejected', async () => {
    const seller = await makeUser('r66 a3 seller');
    const listingA = await makeListing(seller.user);
    const listingB = await makeListing(seller.user);
    const streamId = `r66-a3-${RUN}`;

    const auctionA = await makeAuction(seller.user, listingA);
    await makeAuction(seller.user, listingB, {
      streamInfo: { streamId, isLive: true, viewerCount: 1 },
    });

    const res = await request(app)
      .post(`/api/auctions/${auctionA._id}/stream/start`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ streamId });
    expect(res.status).toBe(409);
  });

  test('A4 re-listing a closed auction releases the previous run’s holds', async () => {
    const seller = await makeUser('r66 a4 seller');
    const bidder = await makeUser('r66 a4 bidder');
    await grantAuctionAccess(seller.user._id);

    const listing = await makeListing(seller.user, { price: 120 });
    const closed = await makeAuction(seller.user, listing, {
      status: 'closed',
      closeFinalized: true,
      currentBid: 120,
      winningBid: 120,
      winner: bidder.user._id,
      endTime: new Date(Date.now() - 60 * 1000),
    });
    const hold = await AuctionBidAuthorization.create({
      auction: closed._id,
      bidder: bidder.user._id,
      paymentIntentId: `pi_r66_a4_${RUN}`,
      bidAmount: 120,
      totalAmount: 130,
      currency: 'USD',
      status: 'authorized',
    });

    const res = await request(app)
      .post('/api/auctions')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({
        listingId: String(listing._id),
        startTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        endTime: new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString(),
        reservePrice: 100,
      });
    expect(res.status).toBe(201);

    const after = await AuctionBidAuthorization.findById(hold._id).lean();
    expect(after.status).toBe('released');
  });

  test('A5 a captured win releases the winner’s other holds', async () => {
    const seller = await makeUser('r66 a5 seller');
    const bidder = await makeUser('r66 a5 bidder');
    const listing = await makeListing(seller.user, { price: 100 });
    const totals = quote(100);
    const auction = await makeAuction(seller.user, listing, {
      status: 'closed',
      closeFinalized: true,
      currentBid: 100,
      winningBid: 100,
      winner: bidder.user._id,
      endTime: new Date(Date.now() - 60 * 1000),
    });

    await Transaction.create({
      buyer: bidder.user._id,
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

    const winningPi = registerIntent(`pi_r66_a5_win_${RUN}`, {
      amountCents: toUsdCents(totals.buyer.totalPaid, 'USD'),
      buyerId: bidder.user._id,
      listingId: listing._id,
      auctionId: auction._id,
    });
    const stalePi = registerIntent(`pi_r66_a5_stale_${RUN}`, {
      amountCents: toUsdCents(totals.buyer.totalPaid, 'USD'),
      buyerId: bidder.user._id,
      listingId: listing._id,
      auctionId: auction._id,
    });

    await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: bidder.user._id,
      paymentIntentId: winningPi,
      bidAmount: 100,
      shippingCost: totals.buyer.shippingCost,
      buyerProtectionFee: totals.buyer.buyerProtectionFee,
      totalAmount: totals.buyer.totalPaid,
      currency: 'USD',
      shippingAddress: { ...US },
      status: 'authorized',
    });
    const stale = await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: bidder.user._id,
      paymentIntentId: stalePi,
      bidAmount: 95,
      totalAmount: 100,
      currency: 'USD',
      status: 'authorized',
    });

    const res = await request(app)
      .post(`/api/auctions/${auction._id}/pay`)
      .set('Authorization', `Bearer ${bidder.token}`)
      .send({ paymentIntentId: winningPi, shippingAddress: { ...US } });
    expect(res.status).toBe(200);

    const after = await AuctionBidAuthorization.findById(stale._id).lean();
    expect(after.status).toBe('released');
  });

  test('A6 /pay rejects a delivery address no label can be bought with', async () => {
    const seller = await makeUser('r66 a6 seller');
    const bidder = await makeUser('r66 a6 bidder');
    const listing = await makeListing(seller.user, { price: 100 });
    const totals = quote(100);
    const auction = await makeAuction(seller.user, listing, {
      status: 'closed',
      closeFinalized: true,
      currentBid: 100,
      winningBid: 100,
      winner: bidder.user._id,
      endTime: new Date(Date.now() - 60 * 1000),
    });
    const txn = await Transaction.create({
      buyer: bidder.user._id,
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
    const pi = registerIntent(`pi_r66_a6_${RUN}`, {
      amountCents: toUsdCents(totals.buyer.totalPaid, 'USD'),
      buyerId: bidder.user._id,
      listingId: listing._id,
      auctionId: auction._id,
    });

    const res = await request(app)
      .post(`/api/auctions/${auction._id}/pay`)
      .set('Authorization', `Bearer ${bidder.token}`)
      .send({ paymentIntentId: pi, shippingAddress: { country: 'US' } });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('SHIPPING_ADDRESS_INVALID');

    const stored = await Transaction.findById(txn._id).lean();
    expect(stored.status).toBe('pending');
  });

  test('A7 the public auction payload hides internal close bookkeeping', async () => {
    const seller = await makeUser('r66 a7 seller');
    const listing = await makeListing(seller.user);
    const auction = await makeAuction(seller.user, listing, {
      closeLease: { token: 'r66-lease-secret', expiresAt: new Date(Date.now() + 60000) },
      chargeRetriedAt: new Date(),
    });

    const res = await request(app).get(`/api/auctions/${auction._id}`);
    expect(res.status).toBe(200);
    expect(res.body.auction.closeLease).toBeUndefined();
    expect(res.body.auction.chargeRetriedAt).toBeUndefined();
  });
});

describe('O — offers and bundle rules', () => {
  test('O1 updating a bundle rule with out-of-range values is a 400, not a 500', async () => {
    const seller = await makeUser('r66 o1 seller');
    const created = await request(app)
      .post('/api/offers/bundle')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ name: 'R66 rule', minQuantity: 2, discountPercent: 10 });
    expect(created.status).toBe(201);
    const ruleId = created.body._id;

    const badPercent = await request(app)
      .put(`/api/offers/bundle/${ruleId}`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ discountPercent: 500 });
    expect(badPercent.status).toBe(400);

    const badQuantity = await request(app)
      .put(`/api/offers/bundle/${ruleId}`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ minQuantity: 1 });
    expect(badQuantity.status).toBe(400);

    const badExpiry = await request(app)
      .put(`/api/offers/bundle/${ruleId}`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ expiresAt: 'not-a-date' });
    expect(badExpiry.status).toBe(400);

    const badName = await request(app)
      .put(`/api/offers/bundle/${ruleId}`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ name: 42 });
    expect(badName.status).toBe(400);
  });

  test('O2 creating a bundle rule with malformed fields is a 400', async () => {
    const seller = await makeUser('r66 o2 seller');

    const badExpiry = await request(app)
      .post('/api/offers/bundle')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ name: 'R66 expiry', discountPercent: 10, expiresAt: 'not-a-date' });
    expect(badExpiry.status).toBe(400);

    const badName = await request(app)
      .post('/api/offers/bundle')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ name: { evil: true }, discountPercent: 10 });
    expect(badName.status).toBe(400);

    const badCategories = await request(app)
      .post('/api/offers/bundle')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ name: 'R66 categories', discountPercent: 10, applicableCategories: 'Men' });
    expect(badCategories.status).toBe(400);

    const badCap = await request(app)
      .post('/api/offers/bundle')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ name: 'R66 cap', discountPercent: 10, maxApplications: -3 });
    expect(badCap.status).toBe(400);
  });

  test('O3 a bulk offer’s validHours is bounded', async () => {
    const seller = await makeUser('r66 o3 seller');
    const listing = await makeListing(seller.user);

    const negative = await request(app)
      .post('/api/offers/to-likers')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ listingId: String(listing._id), discountType: 'percentage', discountValue: 10, validHours: -5 });
    expect(negative.status).toBe(400);

    const garbage = await request(app)
      .post('/api/offers/to-likers')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ listingId: String(listing._id), discountType: 'percentage', discountValue: 10, validHours: 'abc' });
    expect(garbage.status).toBe(400);

    const tooLong = await request(app)
      .post('/api/offers/to-likers')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ listingId: String(listing._id), discountType: 'percentage', discountValue: 10, validHours: 5000 });
    expect(tooLong.status).toBe(400);

    const offers = await Offer.countDocuments({ listing: listing._id, 'bulkOffer.isBulk': true });
    expect(offers).toBe(0);
  });

  test('O4 a bulk offer price is rounded to the currency grid', async () => {
    const seller = await makeUser('r66 o4 seller');
    const listing = await makeListing(seller.user, { price: 99.99 });

    const res = await request(app)
      .post('/api/offers/to-likers')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ listingId: String(listing._id), discountType: 'percentage', discountValue: 33, validHours: 24 });
    expect(res.status).toBe(201);
    expect(res.body.offer.amount).toBe(66.99);
  });

  test('O5 an offer message must be a string', async () => {
    const seller = await makeUser('r66 o5 seller');
    const buyer = await makeUser('r66 o5 buyer');
    const listing = await makeListing(seller.user);

    const res = await request(app)
      .post('/api/offers')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ listingId: String(listing._id), amount: 90, message: { evil: true } });
    expect(res.status).toBe(400);

    const stored = await Offer.countDocuments({ listing: listing._id, buyer: buyer.user._id });
    expect(stored).toBe(0);
  });

  test('O6 the bundle preview ignores listings that can no longer be bought', async () => {
    const seller = await makeUser('r66 o6 seller');
    const buyer = await makeUser('r66 o6 buyer');
    const sold = await makeListing(seller.user, { price: 50, sold: true, available: false, status: 'sold' });
    await BundleRule.create({
      seller: seller.user._id,
      name: 'R66 sold rule',
      minQuantity: 2,
      discountPercent: 20,
    });

    const res = await request(app)
      .post('/api/offers/bundle/apply')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ items: [{ listingId: String(sold._id), quantity: 2 }] });
    expect(res.status).toBe(200);
    expect(res.body.totalBundleDiscount).toBe(0);
  });

  test('O7 the bundle preview cannot discount more units than are in stock', async () => {
    const seller = await makeUser('r66 o7 seller');
    const buyer = await makeUser('r66 o7 buyer');
    const listing = await makeListing(seller.user, { price: 50, quantity: 1 });
    await BundleRule.create({
      seller: seller.user._id,
      name: 'R66 stock rule',
      minQuantity: 2,
      discountPercent: 20,
    });

    const res = await request(app)
      .post('/api/offers/bundle/apply')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ items: [{ listingId: String(listing._id), quantity: 100 }] });
    expect(res.status).toBe(200);
    expect(res.body.totalBundleDiscount).toBe(0);
  });

  test('O8 the bundle discount is rounded to the currency grid', async () => {
    const seller = await makeUser('r66 o8 seller');
    const buyer = await makeUser('r66 o8 buyer');
    const listing = await makeListing(seller.user, { price: 33.33 });
    await BundleRule.create({
      seller: seller.user._id,
      name: 'R66 rounding rule',
      minQuantity: 2,
      discountPercent: 10,
    });

    const res = await request(app)
      .post('/api/offers/bundle/apply')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ items: [{ listingId: String(listing._id), quantity: 3 }] });
    expect(res.status).toBe(200);
    expect(res.body.discounts).toHaveLength(1);
    expect(res.body.discounts[0].discountAmount).toBe(10);
    expect(res.body.totalBundleDiscount).toBe(10);
  });
});

describe('P — promos', () => {
  test('P1 a promo cannot be updated to a fractional usage limit', async () => {
    const seller = await makeUser('r66 p1 seller');
    const created = await request(app)
      .post('/api/promos')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({
        code: `R66FRAC${RUN}`,
        discountType: 'percentage',
        discountValue: 10,
        usageLimit: 10,
      });
    expect(created.status).toBe(201);

    const res = await request(app)
      .put(`/api/promos/${created.body._id}`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ usageLimit: 2.5 });
    expect(res.status).toBe(400);

    const stored = await Promo.findById(created.body._id).lean();
    expect(stored.usageLimit).toBe(10);
  });

  test('P2 a promo does not quote a discount for a listing that cannot be bought', async () => {
    const seller = await makeUser('r66 p2 seller');
    const listing = await makeListing(seller.user, {
      price: 100, sold: true, available: false, status: 'sold',
    });
    const created = await request(app)
      .post('/api/promos')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({
        code: `R66SOLDP${RUN}`,
        discountType: 'percentage',
        discountValue: 10,
        usageLimit: 10,
      });
    expect(created.status).toBe(201);

    const res = await request(app)
      .post('/api/promos/validate')
      .set('Authorization', `Bearer ${(await makeUser('r66 p2 buyer')).token}`)
      .send({
        code: `R66SOLDP${RUN}`,
        items: [{ listingId: String(listing._id), quantity: 100 }],
      });
    expect(res.status).toBe(400);
  });
});

describe('S — offer sharing', () => {
  test('S1 a bundle cannot sum prices across currencies', async () => {
    const seller = await makeUser('r66 s1 seller');
    const buyer = await makeUser('r66 s1 buyer');
    const usd = await makeListing(seller.user, { price: 50, currency: 'USD' });
    const eur = await makeListing(seller.user, { price: 50, currency: 'EUR' });

    const res = await request(app)
      .post('/api/offer-sharing/bundle')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ listingIds: [String(usd._id), String(eur._id)], buyerId: String(buyer.user._id) });
    expect(res.status).toBe(400);
  });

  test('S2 a non-array listingIds is a 400 and the bundle price is rounded', async () => {
    const seller = await makeUser('r66 s2 seller');
    const buyer = await makeUser('r66 s2 buyer');

    const notArray = await request(app)
      .post('/api/offer-sharing/bundle')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ listingIds: 'ab', buyerId: String(buyer.user._id) });
    expect(notArray.status).toBe(400);

    const a = await makeListing(seller.user, { price: 10.01, currency: 'USD' });
    const b = await makeListing(seller.user, { price: 10.01, currency: 'USD' });
    const res = await request(app)
      .post('/api/offer-sharing/bundle')
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ listingIds: [String(a._id), String(b._id)], buyerId: String(buyer.user._id) });
    expect(res.status).toBe(200);
    expect(res.body.amount).toBe(18.02);
  });

  test('S3 sharing an offer to the same friend twice creates one offer', async () => {
    const seller = await makeUser('r66 s3 seller');
    const buyer = await makeUser('r66 s3 buyer');
    const listing = await makeListing(seller.user, { price: 50 });
    const offer = await Offer.create({
      listing: listing._id,
      seller: seller.user._id,
      buyer: buyer.user._id,
      amount: 45,
      originalPrice: 50,
      status: 'pending',
      currency: 'USD',
    });

    const res = await request(app)
      .post(`/api/offer-sharing/share/${offer._id}`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ friendIds: [String(buyer.user._id), String(buyer.user._id)] });
    expect(res.status).toBe(200);
    expect(res.body.offers).toHaveLength(1);

    const created = await Offer.countDocuments({ sharedFromOffer: offer._id });
    expect(created).toBe(1);
  });
});
