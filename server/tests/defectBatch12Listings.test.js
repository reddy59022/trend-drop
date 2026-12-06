/**
 * Defect batch 12 — listings, stock, offers, auctions, inventory and the bulk
 * listing tools.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents (each test's comment names the defect). The card-hold release used
 * by the auction cancel path is stubbed; everything else is real code against
 * the in-memory database.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../config/payments', () => ({
  ...jest.requireActual('../config/payments'),
  releaseAuthorization: jest.fn().mockResolvedValue({ status: 'canceled' }),
}));

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');
const Auction = require('../models/Auction');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const { releaseAuthorization } = require('../config/payments');
const { sellerReadyFields } = require('./support/sellerReady');
const { grantAuctionAccess } = require('./support/auctionAccess');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b12l_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

let seller;
let buyer;
let friend;
let sellerToken;
let buyerToken;

const makeUser = async (name, extra = {}) => User.create(sellerReadyFields({
  name,
  email: `${RUN}_${name.replace(/\s+/g, '_').toLowerCase()}@test.com`,
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
  ...extra,
}));

const tokenFor = (user) => jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' });

const mkListing = (extra = {}) => Listing.create({
  seller: seller._id,
  title: `B12 listing ${RUN} ${Math.random().toString(36).slice(2, 8)}`,
  description: 'Defect batch 12 fixture',
  price: 50,
  category: 'Men',
  condition: 'Good',
  quantity: 1,
  status: 'active',
  available: true,
  sold: false,
  shipsFrom: 'US',
  currency: 'USD',
  ...extra,
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  fs.mkdirSync(path.join(process.cwd(), 'uploads'), { recursive: true });

  seller = await makeUser('B12 Seller');
  buyer = await makeUser('B12 Buyer');
  friend = await makeUser('B12 Friend');
  sellerToken = tokenFor(seller);
  buyerToken = tokenFor(buyer);
});

afterAll(async () => {
  const userIds = [seller?._id, buyer?._id, friend?._id].filter(Boolean);
  const auctions = await Auction.find({ seller: { $in: userIds } }).select('_id');
  await Promise.all([
    Listing.deleteMany({ seller: { $in: userIds } }),
    Offer.deleteMany({ seller: { $in: userIds } }),
    Auction.deleteMany({ seller: { $in: userIds } }),
    AuctionBidAuthorization.deleteMany({ auction: { $in: auctions.map((a) => a._id) } }),
  ]);
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('Defect batch 12 — listing edits', () => {
  test('B12L.1 a listing with no stock left cannot be published', async () => {
    // Defect: PUT /:id accepted {status:'active'} for a draft whose quantity had
    // reached 0, so the catalog advertised an available item that every buyer's
    // checkout then refused. The bulk-status route already skipped those rows.
    const listing = await mkListing({ status: 'draft', available: false, quantity: 0 });

    const res = await request(app)
      .put(`/api/listings/${listing._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ status: 'active' });

    expect(res.status).toBe(400);
    const stored = await Listing.findById(listing._id);
    expect(stored.status).toBe('draft');
    expect(stored.available).toBe(false);
  });

  test('B12L.2 an unknown boost tier is answered as a client error, not a 500', async () => {
    // Defect: POST /:id/boost wrote the raw tier into the enum-validated
    // boost.tier and save() threw ValidationError, which the handler reported
    // as 500. calculateBoostFee silently fell back to the standard fee, so the
    // seller was also charged for a tier that does not exist.
    const listing = await mkListing();
    const before = await Listing.findById(listing._id);

    const res = await request(app)
      .post(`/api/listings/${listing._id}/boost`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ tier: 'banana', durationDays: 7 });

    expect(res.status).toBe(400);
    const after = await Listing.findById(listing._id);
    expect(after.boost.active).toBe(before.boost.active);
  });

  test('B12L.3 a listing cannot be moved to a country the marketplace does not ship from', async () => {
    // Defect: shipsFrom was only type-checked, so 'ZZ' stored fine and the
    // market-visibility filter (which compares against real country codes) made
    // the listing invisible in every market — the seller saw an active listing
    // no buyer could ever find. The CSV importer already rejected it.
    const listing = await mkListing();

    const res = await request(app)
      .put(`/api/listings/${listing._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ shipsFrom: 'ZZ' });

    expect(res.status).toBe(400);
    const stored = await Listing.findById(listing._id);
    expect(stored.shipsFrom).toBe('US');
  });

  test('B12L.4 a listing with a live auction cannot be paused', async () => {
    // Defect: PUT /:id happily moved the item to draft mid-auction, so bidders
    // (whose card holds are binding) kept bidding on merchandise the market had
    // hidden, and the close job crowned a winner for an unsellable item.
    // DELETE /:id already refuses this.
    const listing = await mkListing();
    const auction = await Auction.create({
      listing: listing._id,
      seller: seller._id,
      startTime: new Date(Date.now() - 60 * 60 * 1000),
      endTime: new Date(Date.now() + 60 * 60 * 1000),
      reservePrice: 50,
      currentBid: 50,
      status: 'active',
      currency: 'USD',
    });

    const res = await request(app)
      .put(`/api/listings/${listing._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ status: 'draft' });

    expect(res.status).toBe(400);
    const stored = await Listing.findById(listing._id);
    expect(stored.status).toBe('active');
    expect(auction.status).toBe('active');
  });
});

describe('Defect batch 12 — offer accept/counter gates', () => {
  test('B12L.5 an offer cannot be accepted on an out-of-stock listing', async () => {
    // Defect: assertListingPurchasable checked status/available/sold but not
    // quantity, so the seller accepted an offer on a sold-out item and the buyer
    // held a "proceed to purchase" deal that checkout could never honour.
    const listing = await mkListing({ quantity: 0 });
    const offer = await Offer.create({
      listing: listing._id, buyer: buyer._id, seller: seller._id, amount: 40, currency: 'USD',
    });

    const res = await request(app)
      .patch(`/api/offers/${offer._id}/accept`)
      .set('Authorization', `Bearer ${sellerToken}`);

    expect(res.status).toBe(400);
    const stored = await Offer.findById(offer._id);
    expect(stored.status).toBe('pending');
  });

  test('B12L.6 a buyer cannot accept a counter on an out-of-stock listing', async () => {
    // Same missing stock gate on /accept-counter: the buyer accepts, gets a 24h
    // purchase window, and the purchase is rejected for lack of stock.
    const listing = await mkListing({ quantity: 0 });
    const offer = await Offer.create({
      listing: listing._id, buyer: buyer._id, seller: seller._id, amount: 40,
      counterAmount: 45, lastCounterBy: 'seller', status: 'countered', currency: 'USD',
    });

    const res = await request(app)
      .patch(`/api/offers/${offer._id}/accept-counter`)
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(400);
    const stored = await Offer.findById(offer._id);
    expect(stored.status).toBe('countered');
  });

  test('B12L.7 a seller cannot counter an offer on a listing that is already sold', async () => {
    // Defect: the counter route used the listing price as a bound but never
    // checked that the item was still buyable, so a sold item kept negotiating.
    const listing = await mkListing({ sold: true, available: false, status: 'sold' });
    const offer = await Offer.create({
      listing: listing._id, buyer: buyer._id, seller: seller._id, amount: 40, currency: 'USD',
    });

    const res = await request(app)
      .patch(`/api/offers/${offer._id}/counter`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ counterAmount: 45 });

    expect(res.status).toBe(400);
    const stored = await Offer.findById(offer._id);
    expect(stored.status).toBe('pending');
    expect(stored.counterAmount).toBeUndefined();
  });

  test('B12L.8 a buyer cannot open an offer on an out-of-stock listing', async () => {
    // Defect: POST /api/offers gated on status/available/sold but not stock, so
    // a buyer could open a negotiation on an item nobody can buy.
    const listing = await mkListing({ quantity: 0 });

    const res = await request(app)
      .post('/api/offers')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ listingId: listing._id, amount: 40 });

    expect(res.status).toBe(400);
    expect(await Offer.countDocuments({ listing: listing._id })).toBe(0);
  });
});

describe('Defect batch 12 — offer sharing', () => {
  test('B12L.9 a dead offer cannot be shared as a live deal', async () => {
    // Defect: sharing ignored the offer's status, so a declined (or expired)
    // price was re-issued as fresh pending offers to friends.
    const listing = await mkListing({ likes: [friend._id] });
    const deadOffer = await Offer.create({
      listing: listing._id, buyer: buyer._id, seller: seller._id, amount: 30,
      currency: 'USD', status: 'declined',
    });

    const res = await request(app)
      .post(`/api/offer-sharing/share/${deadOffer._id}`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ friendIds: [friend._id] });

    expect(res.status).toBe(400);
    expect(await Offer.countDocuments({ listing: listing._id, buyer: friend._id })).toBe(0);
  });
});

describe('Defect batch 12 — bulk listing tools', () => {
  test('B12L.10 a malformed listing id in a bulk action is a 400', async () => {
    // Defect: `$in: ['nope']` reaches the cast layer and the handler answered
    // the client's typo as a 500.
    const res = await request(app)
      .patch('/api/listings/bulk-price')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingIds: ['not-an-id'], price: 20 });

    expect(res.status).toBe(400);
  });

  test('B12L.11 the bulk price floor is enforced in each listing\'s own currency', async () => {
    // Defect: bulk-price checked the raw number against 5, which is $5 in USD
    // but about $0.03 in JPY — a ¥5 item was accepted and published well below
    // the platform floor, while the single-listing route rejected it.
    const listing = await mkListing({ currency: 'JPY', price: 30000, shipsFrom: 'JP' });

    const res = await request(app)
      .patch('/api/listings/bulk-price')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingIds: [listing._id], price: 5 });

    expect(res.status).toBe(400);
    const stored = await Listing.findById(listing._id);
    expect(stored.price).toBe(30000);
  });

  test('B12L.12 a partially sold listing survives a bulk delete', async () => {
    // Defect: DELETE /bulk only filtered sold:false, so a listing with units
    // already sold (quantitySold > 0, sold still false) was hard-deleted and
    // its order/payout history lost the item. The single-listing DELETE refuses
    // exactly this case.
    const listing = await mkListing({ quantity: 3, quantitySold: 2 });

    const res = await request(app)
      .delete('/api/listings/bulk')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingIds: [listing._id] });

    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(0);
    expect(res.body.skipped).toEqual([String(listing._id)]);
    expect(await Listing.findById(listing._id)).toBeTruthy();
  });

  test('B12L.13 a bulk boost adds to the time already paid for', async () => {
    // Defect: bulk-boost reset endDate to now + durationHours, so boosting a
    // listing that had 10 paid days left with a 7-day purchase ended the boost
    // three days early (the shop-boost route was fixed for the same reason).
    const paidUntil = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    const listing = await mkListing({
      boost: { active: true, tier: 'standard', startDate: new Date(), endDate: paidUntil, durationDays: 7, priorityScore: 100 },
    });

    const res = await request(app)
      .post('/api/listings/bulk-boost')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingIds: [listing._id], tier: 'premium', durationHours: 168 });

    expect(res.status).toBe(200);
    const stored = await Listing.findById(listing._id);
    const end = new Date(stored.boost.endDate).getTime();
    expect(end).toBeGreaterThan(paidUntil.getTime() + 6 * 24 * 60 * 60 * 1000);
    expect(stored.boost.tier).toBe('premium');
  });

  test('B12L.14 bad CSV rows are reported, not answered with a 500', async () => {
    // Defect: rows were inserted without validating the fields the schema
    // bounds, so one 200-character title (or a '25abc' price read as 25 by
    // parseFloat, or a 'Shoes' category) either 500'd the whole import or
    // priced the item from a numeric prefix. Good rows must still import.
    const csvPath = path.join(os.tmpdir(), `b12l-${RUN}.csv`);
    fs.writeFileSync(csvPath, [
      'title,description,price,category,condition,currency,quantity',
      `${'T'.repeat(200)},Long title,50,Men,Good,USD,1`,
      'Numeric prefix,Description,25abc,Men,Good,USD,1',
      'Bad category,Description,50,Shoes,Good,USD,1',
      'Good row,Description,50,Men,Good,USD,1',
    ].join('\n'));

    const res = await request(app)
      .post('/api/listings/bulk-import')
      .set('Authorization', `Bearer ${sellerToken}`)
      .attach('csv', csvPath);

    fs.unlinkSync(csvPath);
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(1);
    expect(res.body.errors).toBe(3);
  });

  test('B12L.15 the bulk export omits listings the marketplace removed', async () => {
    // Defect: the export selected every row for the seller, including
    // soft-deleted and admin-removed listings — a backup of the file handed the
    // seller items the marketplace had already taken down.
    const live = await mkListing({ status: 'draft', available: false, title: `B12 export live ${RUN}` });
    const removed = await mkListing({
      status: 'deleted', available: false, sold: true, title: `B12 export removed ${RUN}`,
    });

    const res = await request(app)
      .get('/api/listings/bulk-export')
      .set('Authorization', `Bearer ${sellerToken}`);

    expect(res.status).toBe(200);
    expect(res.text).toContain(live.title);
    expect(res.text).not.toContain(removed.title);
  });

  test('B12L.16 a bulk-bought boost is not switched off with the shop boost', async () => {
    // Defect: bulk-boost never set boost.individuallyBoosted, so the shop-boost
    // revert treated the paid boost as shop-only and deactivated it when the
    // seller turned the shop boost off — the seller lost days they had bought.
    const listing = await mkListing();

    const boosted = await request(app)
      .post('/api/listings/bulk-boost')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ listingIds: [listing._id], tier: 'premium', durationHours: 168 });
    expect(boosted.status).toBe(200);

    expect((await request(app)
      .post('/api/shop-boost')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ durationDays: 7 })).status).toBe(200);
    expect((await request(app)
      .patch('/api/shop-boost/deactivate')
      .set('Authorization', `Bearer ${sellerToken}`)).status).toBe(200);

    const stored = await Listing.findById(listing._id);
    expect(stored.boost.active).toBe(true);
    expect(new Date(stored.boost.endDate).getTime())
      .toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
  });
});

describe('Defect batch 12 — auctions', () => {
  test('B12L.17 an out-of-stock listing cannot be auctioned', async () => {
    // Defect: the create route checked status/sold/available but not quantity, so
    // a sold-out item could be auctioned; at close the claim found no stock and
    // the auction ended with bidders who had no win.
    await grantAuctionAccess(seller._id);
    const listing = await mkListing({ quantity: 0 });

    const res = await request(app)
      .post('/api/auctions')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({
        listingId: listing._id,
        startTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        endTime: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
        reservePrice: 50,
      });

    expect(res.status).toBe(400);
    expect(await Auction.countDocuments({ listing: listing._id })).toBe(0);
  });

  test('B12L.18 cancelling an auction releases the card holds it created', async () => {
    // Defect: DELETE /:id cancelled the auction and left every authorized hold
    // open. The release-retry job only inspects closed auctions, so the
    // bidder's money stayed frozen until their bank dropped the hold.
    const listing = await mkListing();
    const auction = await Auction.create({
      listing: listing._id,
      seller: seller._id,
      startTime: new Date(Date.now() - 60 * 60 * 1000),
      endTime: new Date(Date.now() + 60 * 60 * 1000),
      reservePrice: 50,
      currentBid: 50,
      status: 'active',
      currency: 'USD',
    });
    const hold = await AuctionBidAuthorization.create({
      auction: auction._id,
      bidder: buyer._id,
      paymentIntentId: 'pi_b12_hold',
      bidAmount: 55,
      totalAmount: 60,
      currency: 'USD',
      status: 'authorized',
    });

    const res = await request(app)
      .delete(`/api/auctions/${auction._id}`)
      .set('Authorization', `Bearer ${sellerToken}`);

    expect(res.status).toBe(200);
    expect(releaseAuthorization).toHaveBeenCalledWith('pi_b12_hold');
    const stored = await AuctionBidAuthorization.findById(hold._id);
    expect(stored.status).toBe('released');
  });
});
