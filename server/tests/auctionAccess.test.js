/**
 * Seller auction access.
 *
 * Auctions are off by default. A seller becomes eligible only after 25
 * completed orders and fewer than 5 buyer-issue orders, can then apply, and an
 * admin must approve the application before a new auction can be created.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Return = require('../models/Return');
const AuctionAccessRequest = require('../models/AuctionAccessRequest');
const { sellerReadyFields } = require('./support/sellerReady');

const RUN = `auction_access_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '1h' });
const mkEmail = (prefix) => `${prefix}_${RUN}_${Math.random().toString(36).slice(2, 7)}@example.test`;

const makeUser = async (name, overrides = {}) => User.create({
  name,
  email: mkEmail(name.toLowerCase().replace(/[^a-z0-9]/g, '')),
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  stats: { totalSales: 0, totalPurchases: 0, strikes: 0 },
  ...overrides,
});

const makeListing = async (sellerId, title = 'Auction access lot') => Listing.create({
  seller: sellerId,
  title,
  description: 'Auction access test listing',
  price: 100,
  category: 'Men',
  condition: 'Good',
  available: true,
  sold: false,
  quantity: 1,
  shipsFrom: 'US',
  weight: 1,
  status: 'active',
});

const addCompletedOrders = async (sellerId, buyerId, count) => {
  const docs = Array.from({ length: count }, (_, i) => ({
    listing: new mongoose.Types.ObjectId(),
    buyer: buyerId,
    seller: sellerId,
    itemPrice: 10,
    quantity: 1,
    currency: 'USD',
    status: 'completed',
    paymentBreakdown: { subtotal: 10, totalPaid: 12, sellerEarnings: 9.2 },
    createdAt: new Date(Date.now() - i * 1000),
  }));
  return Transaction.insertMany(docs);
};

const addIssueOrders = async (sellerId, buyerId, listingId, count) => {
  const alreadyReturned = await Return.distinct('transaction', { seller: sellerId });
  const txns = await Transaction.find({
    seller: sellerId,
    status: 'completed',
    _id: { $nin: alreadyReturned },
  }).limit(count);
  for (const txn of txns) {
    await Return.create({
      transaction: txn._id,
      buyer: buyerId,
      seller: sellerId,
      listing: listingId,
      reason: 'Defective',
      status: 'pending',
    });
  }
  return txns;
};

const createAuction = (token, listingId) => request(app)
  .post('/api/auctions')
  .set('Authorization', `Bearer ${token}`)
  .send({
    listingId,
    startTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    endTime: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    reservePrice: 50,
    minBidIncrement: 1,
  });

let admin;
let adminToken;

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
  admin = await makeUser('Auction Admin', { role: 'admin' });
  adminToken = tokenFor(admin._id);
});

afterAll(async () => {
  if (mongoose.connection.readyState !== 0) {
    await Promise.all([
      User.deleteMany({ email: { $regex: RUN } }),
      Listing.deleteMany({ title: { $regex: 'Auction access' } }),
      AuctionAccessRequest.deleteMany({}),
    ]);
  }
});

describe('seller auction access', () => {
  test('new sellers are disabled and cannot apply or create an auction', async () => {
    const seller = await makeUser('New Auction Seller', sellerReadyFields());
    const listing = await makeListing(seller._id, 'Auction access new seller');
    const token = tokenFor(seller._id);

    const status = await request(app)
      .get('/api/auctions/access')
      .set('Authorization', `Bearer ${token}`);

    expect(status.statusCode).toBe(200);
    expect(status.body.access.status).toBe('not_eligible');
    expect(status.body.access.canApply).toBe(false);
    expect(status.body.access.canCreateAuction).toBe(false);
    expect(status.body.access.metrics.completedOrders).toBe(0);
    expect(status.body.access.metrics.requiredCompletedOrders).toBe(25);
    expect(status.body.access.metrics.maxIssueOrders).toBe(5);

    const apply = await request(app)
      .post('/api/auctions/access/apply')
      .set('Authorization', `Bearer ${token}`);
    expect(apply.statusCode).toBe(403);
    expect(apply.body.code).toBe('AUCTION_ACCESS_NOT_ELIGIBLE');

    const create = await createAuction(token, listing._id);
    expect(create.statusCode).toBe(403);
    expect(create.body.code).toBe('AUCTION_ACCESS_REQUIRED');
  });

  test('25 completed orders with 5 issue orders stays ineligible', async () => {
    const seller = await makeUser('Five Issue Auction Seller', sellerReadyFields());
    const buyer = await makeUser('Five Issue Auction Buyer');
    const listing = await makeListing(seller._id, 'Auction access five issues');
    await addCompletedOrders(seller._id, buyer._id, 25);
    await addIssueOrders(seller._id, buyer._id, listing._id, 5);
    const token = tokenFor(seller._id);

    const status = await request(app)
      .get('/api/auctions/access')
      .set('Authorization', `Bearer ${token}`);

    expect(status.body.access.metrics.completedOrders).toBe(25);
    expect(status.body.access.metrics.issueOrders).toBe(5);
    expect(status.body.access.status).toBe('not_eligible');
    expect(status.body.access.canApply).toBe(false);

    const apply = await request(app)
      .post('/api/auctions/access/apply')
      .set('Authorization', `Bearer ${token}`);
    expect(apply.statusCode).toBe(403);
    expect(apply.body.metrics.issueOrders).toBe(5);
  });

  test('an eligible seller applies, waits for admin approval, then can create', async () => {
    const seller = await makeUser('Approved Auction Seller', sellerReadyFields());
    const buyer = await makeUser('Approved Auction Buyer');
    const listing = await makeListing(seller._id, 'Auction access approved');
    const secondListing = await makeListing(seller._id, 'Auction access approved second');
    await addCompletedOrders(seller._id, buyer._id, 25);
    await addIssueOrders(seller._id, buyer._id, listing._id, 4);
    const token = tokenFor(seller._id);

    const status = await request(app)
      .get('/api/auctions/access')
      .set('Authorization', `Bearer ${token}`);
    expect(status.body.access.status).toBe('eligible');
    expect(status.body.access.canApply).toBe(true);
    expect(status.body.access.canCreateAuction).toBe(false);

    const apply = await request(app)
      .post('/api/auctions/access/apply')
      .set('Authorization', `Bearer ${token}`);
    expect(apply.statusCode).toBe(201);
    expect(apply.body.access.status).toBe('pending');
    expect(apply.body.access.canApply).toBe(false);

    const duplicate = await request(app)
      .post('/api/auctions/access/apply')
      .set('Authorization', `Bearer ${token}`);
    expect(duplicate.statusCode).toBe(409);

    const blockedCreate = await createAuction(token, secondListing._id);
    expect(blockedCreate.statusCode).toBe(403);
    expect(blockedCreate.body.code).toBe('AUCTION_ACCESS_REQUIRED');

    const adminList = await request(app)
      .get('/api/admin/auction-access?status=pending')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminList.statusCode).toBe(200);
    const pending = adminList.body.requests.find((item) => String(item.seller?._id) === String(seller._id));
    expect(pending).toBeTruthy();
    expect(pending.completedOrders).toBe(25);
    expect(pending.issueOrders).toBe(4);

    const approve = await request(app)
      .post(`/api/admin/auction-access/${pending._id}/review`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'approve', note: 'Meets the auction track record.' });
    expect(approve.statusCode).toBe(200);
    expect(approve.body.request.status).toBe('approved');

    const secondDecision = await request(app)
      .post(`/api/admin/auction-access/${pending._id}/review`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'reject', note: 'Late duplicate click' });
    expect(secondDecision.statusCode).toBe(409);

    const approvedStatus = await request(app)
      .get('/api/auctions/access')
      .set('Authorization', `Bearer ${token}`);
    expect(approvedStatus.body.access.status).toBe('approved');
    expect(approvedStatus.body.access.canCreateAuction).toBe(true);

    const created = await createAuction(token, secondListing._id);
    expect(created.statusCode).toBe(201);
    expect(created.body.auction.status).toBe('scheduled');

    const revoke = await request(app)
      .post(`/api/admin/auction-access/${pending._id}/review`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'revoke', note: 'Auction policy violation.' });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.body.request.status).toBe('revoked');

    const revokedStatus = await request(app)
      .get('/api/auctions/access')
      .set('Authorization', `Bearer ${token}`);
    expect(revokedStatus.body.access.status).toBe('revoked');
    expect(revokedStatus.body.access.canCreateAuction).toBe(false);

    const thirdListing = await makeListing(seller._id, 'Auction access revoked third');
    const blockedAfterRevoke = await createAuction(token, thirdListing._id);
    expect(blockedAfterRevoke.statusCode).toBe(403);
    expect(blockedAfterRevoke.body.code).toBe('AUCTION_ACCESS_REQUIRED');
  });

  test('admin approval rechecks live metrics and refuses a now-ineligible seller', async () => {
    const seller = await makeUser('Stale Auction Seller', sellerReadyFields());
    const buyer = await makeUser('Stale Auction Buyer');
    const listing = await makeListing(seller._id, 'Auction access stale');
    await addCompletedOrders(seller._id, buyer._id, 25);
    await addIssueOrders(seller._id, buyer._id, listing._id, 4);
    const token = tokenFor(seller._id);

    const apply = await request(app)
      .post('/api/auctions/access/apply')
      .set('Authorization', `Bearer ${token}`);
    expect(apply.statusCode).toBe(201);

    await addIssueOrders(seller._id, buyer._id, listing._id, 1);

    const review = await request(app)
      .post(`/api/admin/auction-access/${apply.body.access.application._id}/review`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'approve' });
    expect(review.statusCode).toBe(409);
    expect(review.body.code).toBe('AUCTION_ACCESS_NOT_ELIGIBLE');
    expect(review.body.metrics.issueOrders).toBe(5);

    const create = await createAuction(token, listing._id);
    expect(create.statusCode).toBe(403);
  });

  test('a rejected application can be reapplied for once the seller is eligible', async () => {
    const seller = await makeUser('Rejected Auction Seller', sellerReadyFields());
    const buyer = await makeUser('Rejected Auction Buyer');
    await addCompletedOrders(seller._id, buyer._id, 25);
    const token = tokenFor(seller._id);

    const apply = await request(app)
      .post('/api/auctions/access/apply')
      .set('Authorization', `Bearer ${token}`);
    expect(apply.statusCode).toBe(201);

    const reject = await request(app)
      .post(`/api/admin/auction-access/${apply.body.access.application._id}/review`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'reject', note: 'Auction history needs review.' });
    expect(reject.statusCode).toBe(200);
    expect(reject.body.request.status).toBe('rejected');

    const rejectedStatus = await request(app)
      .get('/api/auctions/access')
      .set('Authorization', `Bearer ${token}`);
    expect(rejectedStatus.body.access.status).toBe('rejected');
    expect(rejectedStatus.body.access.canApply).toBe(true);

    const reapply = await request(app)
      .post('/api/auctions/access/apply')
      .set('Authorization', `Bearer ${token}`);
    expect(reapply.statusCode).toBe(201);
    expect(reapply.body.access.status).toBe('pending');
  });

  test('non-admins cannot list or review auction access requests', async () => {
    const seller = await makeUser('Not Admin Auction Seller', sellerReadyFields());
    const token = tokenFor(seller._id);

    const list = await request(app)
      .get('/api/admin/auction-access')
      .set('Authorization', `Bearer ${token}`);
    expect(list.statusCode).toBe(403);

    const review = await request(app)
      .post(`/api/admin/auction-access/${new mongoose.Types.ObjectId()}/review`)
      .set('Authorization', `Bearer ${token}`)
      .send({ decision: 'approve' });
    expect(review.statusCode).toBe(403);
  });

  test('requires sign-in for the seller access endpoints', async () => {
    const status = await request(app).get('/api/auctions/access');
    expect(status.statusCode).toBe(401);

    const apply = await request(app).post('/api/auctions/access/apply');
    expect(apply.statusCode).toBe(401);
  });
});
