/**
 * TDD — auctions and offers carry real money in every currency.
 *
 * Both flows accept a currency, but three currency rules were missing:
 *   - an auction could be created in a DIFFERENT currency than its listing,
 *     while its starting bid/reserve default to the listing's price, so the
 *     same number silently changed meaning and the winner's order was minted in
 *     the auction's currency while notifications quoted the listing's;
 *   - bids advanced by a hardcoded +1 unit and ignored the auction's
 *     `minBidIncrement`, so a €500 lot and a ¥30000 lot shared the same step;
 *   - no amount was checked against its currency's minor unit, so a €12.345
 *     bid or a ¥30500.5 bid/offer — money that cannot exist — was accepted.
 *
 * RED before the fix: the mismatched-currency auction, the +1 bump, and the
 * fractional yen/euro amounts are all accepted.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Auction = require('../models/Auction');
const Offer = require('../models/Offer');
const { sellerReadyFields } = require('./support/sellerReady');
const { bidWithAuthorization } = require('./support/auctionAuth');
const { grantAuctionAccess } = require('./support/auctionAccess');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `auc_offer_cur_${Date.now()}`;
const ids = { users: [], listings: [], auctions: [], offers: [] };

let seller;
let buyer;
let sellerToken;
let buyerToken;

const makeUser = async (label, country, currency) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name: `Auction currency ${label}`,
    email: `auc_cur_${label}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country,
    currency,
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  ids.users.push(user._id);
  return user;
};

const makeListing = async (price, currency) => {
  const listing = await Listing.create({
    seller: seller._id, title: `Auction item ${RUN}`, description: 'auction currency',
    price, currency, category: 'Women', condition: 'Good', images: ['https://example.com/a.jpg'],
    status: 'active', available: true, sold: false, quantity: 1, shipsFrom: 'DE',
  });
  ids.listings.push(listing._id);
  return listing;
};

const createAuction = (body) => request(app)
  .post('/api/auctions')
  .set('Authorization', `Bearer ${sellerToken}`)
  .send(body);

const placeBid = (auctionId, amount) => bidWithAuthorization(buyerToken, auctionId, amount);

const times = () => ({
  startTime: new Date(Date.now() - 60 * 1000).toISOString(),
  endTime: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
});

const createOffer = (listing, amount) => request(app)
  .post('/api/offers')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({ listingId: String(listing._id), amount });

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await makeUser('Seller', 'DE', 'EUR');
  buyer = await makeUser('Buyer', 'DE', 'EUR');
  await grantAuctionAccess(seller._id);
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '1d' });
  buyerToken = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '1d' });
});

afterAll(async () => {
  await Offer.deleteMany({ _id: { $in: ids.offers } });
  await Auction.deleteMany({ _id: { $in: ids.auctions } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('an auction is priced in its listing currency', () => {
  test('creating an auction in another currency is rejected', async () => {
    const listing = await makeListing(100, 'EUR');
    const res = await createAuction({
      listingId: String(listing._id), ...times(), reservePrice: 100, currency: 'USD',
    });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/currency/i);
    expect(await Auction.findOne({ listing: listing._id })).toBeNull();
  });

  test('an auction stores the listing currency and its own bid increment', async () => {
    const listing = await makeListing(100, 'EUR');
    const res = await createAuction({
      listingId: String(listing._id), ...times(), reservePrice: 100, currency: 'EUR', minBidIncrement: 5,
    });

    expect(res.status).toBe(201);
    ids.auctions.push(res.body.auction._id);
    expect(res.body.auction.currency).toBe('EUR');
    expect(res.body.auction.minBidIncrement).toBe(5);
  });
});

describe('bids advance by the auction\'s increment, in the auction currency', () => {
  test('a bid below current + minBidIncrement is rejected; the increment itself is accepted', async () => {
    const listing = await makeListing(100, 'EUR');
    const created = await createAuction({
      listingId: String(listing._id), ...times(), reservePrice: 100, currency: 'EUR', minBidIncrement: 5,
    });
    expect(created.status).toBe(201);
    const auctionId = created.body.auction._id;
    ids.auctions.push(auctionId);

    const tooLow = await placeBid(auctionId, 101);
    expect(tooLow.status).toBe(400);
    expect(tooLow.body.message).toMatch(/minimum|higher/i);

    const ok = await placeBid(auctionId, 105);
    expect(ok.status).toBe(200);
    const stored = await Auction.findById(auctionId).lean();
    expect(stored.currentBid).toBe(105);
  });

  test('an amount with more decimals than the currency has is rejected', async () => {
    const listing = await makeListing(100, 'EUR');
    const created = await createAuction({
      listingId: String(listing._id), ...times(), reservePrice: 100, currency: 'EUR', minBidIncrement: 5,
    });
    const auctionId = created.body.auction._id;
    ids.auctions.push(auctionId);

    const fractional = await placeBid(auctionId, 105.005);
    expect(fractional.status).toBe(400);
    expect(fractional.body.message).toMatch(/currency|decimal|precision/i);
  });

  test('a yen auction takes whole yen only', async () => {
    const listing = await makeListing(30000, 'JPY');
    const created = await createAuction({
      listingId: String(listing._id), ...times(), reservePrice: 30000, currency: 'JPY', minBidIncrement: 100,
    });
    expect(created.status).toBe(201);
    const auctionId = created.body.auction._id;
    ids.auctions.push(auctionId);

    const fractionalYen = await placeBid(auctionId, 30100.5);
    expect(fractionalYen.status).toBe(400);

    const wholeYen = await placeBid(auctionId, 30100);
    expect(wholeYen.status).toBe(200);
  });
});

describe('offer amounts fit the listing currency', () => {
  test('a fractional yen offer is rejected, a whole one is accepted', async () => {
    const listing = await makeListing(8000, 'JPY');

    const fractional = await createOffer(listing, 8000.5);
    expect(fractional.status).toBe(400);
    expect(fractional.body.message).toMatch(/currency|decimal|precision/i);

    const whole = await createOffer(listing, 8000);
    expect(whole.status).toBe(201);
    expect(whole.body.currency).toBe('JPY');
    ids.offers.push(whole.body._id);
  });

  test('a euro offer with sub-cent precision is rejected', async () => {
    const listing = await makeListing(200, 'EUR');
    const res = await createOffer(listing, 100.999);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/currency|decimal|precision/i);
  });

  test('a seller counter must also fit the listing currency', async () => {
    const listing = await makeListing(200, 'EUR');
    const created = await createOffer(listing, 150);
    expect(created.status).toBe(201);
    ids.offers.push(created.body._id);

    const badCounter = await request(app)
      .patch(`/api/offers/${created.body._id}/counter`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ counterAmount: 170.555 });
    expect(badCounter.status).toBe(400);
    expect(badCounter.body.message).toMatch(/currency|decimal|precision/i);

    const goodCounter = await request(app)
      .patch(`/api/offers/${created.body._id}/counter`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ counterAmount: 170.5 });
    expect(goodCounter.status).toBe(200);
  });
});
