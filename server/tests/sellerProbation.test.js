/**
 * New-seller probation / buyer-issue escalation.
 *
 * Requirement: a buyer issue on any of a new seller's first five orders must
 * automatically flag the seller, hide every purchasable listing, and keep the
 * closet offline until an admin explicitly re-enables (or upholds) the flag.
 */
const request = require('supertest');
const { requestOrderReturnWithEvidence } = require('../test-support/returnEvidenceTestKit');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const { sellerReadyFields } = require('./support/sellerReady');
const {
  PROBATION_ORDER_LIMIT,
  handleBuyerIssue,
} = require('../utils/sellerProbation');

const PASS = 'password123';
const RUN = `prob_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const mkEmail = (p) => `${p}_${RUN}_${Math.random().toString(36).slice(2, 8)}@example.test`;
const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });

const userIds = [];
const listingIds = [];
const txnIds = [];

const createUser = async (name, overrides = {}) => {
  const user = await User.create({
    name,
    email: mkEmail(name.toLowerCase().replace(/[^a-z0-9]/g, '')),
    password: PASS,
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    stats: { totalSales: 0, totalPurchases: 0, strikes: 0 },
    ...overrides,
  });
  userIds.push(user._id);
  return user;
};

const createListing = async (sellerId, overrides = {}) => {
  const listing = await Listing.create({
    seller: sellerId,
    title: `Probation Item ${Math.random().toString(36).slice(2, 8)}`,
    description: 'Probation test listing',
    price: 45,
    category: 'Men',
    condition: 'Good',
    available: true,
    sold: false,
    quantity: 2,
    shipsFrom: 'US',
    weight: 1,
    ...overrides,
  });
  listingIds.push(listing._id);
  return listing;
};

const createOrder = async (buyerId, sellerId, listingId, overrides = {}) => {
  const txn = await Transaction.create({
    listing: listingId,
    buyer: buyerId,
    seller: sellerId,
    itemPrice: 45,
    quantity: 1,
    currency: 'USD',
    status: 'delivered',
    paymentBreakdown: { subtotal: 45, totalPaid: 49, sellerEarnings: 41.4 },
    shipping: { actualDelivery: new Date() },
    ...overrides,
  });
  txnIds.push(txn._id);
  return txn;
};

const postListing = (token, body = {}) => request(app)
  .post('/api/listings')
  .set('Authorization', `Bearer ${token}`)
  .send({
    title: 'Probation API Listing',
    description: 'A listing created through the gated API',
    price: '45',
    category: 'Men',
    condition: 'Good',
    ...body,
  });

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
});

afterAll(async () => {
  await Transaction.deleteMany({ _id: { $in: txnIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
  // Do NOT close the shared mongoose connection: jest.setup.js cleans the DB
  // between files and the next suite must reuse the live connection.
});

describe('new-seller probation', () => {
  it('flags the seller and hides every active listing when a buyer requests a return on an early order', async () => {
    const seller = await createUser('Probation Seller', sellerReadyFields());
    const buyer = await createUser('Probation Buyer');
    const listing = await createListing(seller._id, { status: 'active' });
    const txn = await createOrder(buyer._id, seller._id, listing._id);

    const res = await requestOrderReturnWithEvidence(app, {
      token: tokenFor(buyer._id), transactionId: txn._id,
      reason: 'Item not as described', condition: 'Good',
    });

    expect(res.status).toBe(200);

    const flagged = await User.findById(seller._id);
    expect(flagged.moderation.status).toBe('suspicious');
    expect(flagged.moderation.autoFlagged).toBe(true);
    expect(flagged.moderation.requiresAdminReview).toBe(true);
    expect(flagged.moderation.reason).toBe('buyer_issue_return_requested');
    expect(flagged.moderation.review.state).toBe('pending');
    expect(String(flagged.moderation.review.orderId)).toBe(String(txn._id));
    expect(flagged.moderation.issueEvidence).toHaveLength(1);
    expect(flagged.notifications[0].message).toMatch(/under trust review/i);

    const hidden = await Listing.findById(listing._id);
    expect(hidden.status).toBe('draft');
    expect(hidden.available).toBe(false);
    expect(hidden.moderationHidden).toBe(true);

    // The probation hold also blocks new listings.
    const blocked = await postListing(tokenFor(seller._id));
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('SELLER_UNDER_REVIEW');
  });

  it('judges the order position, so a late return on order #1 still flags a busy seller', async () => {
    const seller = await createUser('Late Issue Seller', sellerReadyFields());
    const buyer = await createUser('Late Issue Buyer');
    const listing = await createListing(seller._id, { status: 'active' });
    const firstOrder = await createOrder(buyer._id, seller._id, listing._id);
    // The seller now has more orders than the probation window...
    for (let i = 0; i < PROBATION_ORDER_LIMIT + 2; i += 1) {
      await createOrder(buyer._id, seller._id, listing._id, { status: 'completed' });
    }

    // ...but the issue is on order #1, which is inside probation.
    const result = await handleBuyerIssue({
      sellerId: seller._id,
      issueType: 'return_requested',
      orderId: firstOrder._id,
      buyerId: buyer._id,
      detail: 'Found a defect after the return window opened late',
    });

    expect(result.flagged).toBe(true);
    expect(result.orderCount).toBe(1);
    expect((await User.findById(seller._id)).moderation.requiresAdminReview).toBe(true);
    expect((await Listing.findById(listing._id)).moderationHidden).toBe(true);
  });

  it('does not auto-flag sellers whose probation window is complete', async () => {
    const seller = await createUser('Established Seller', sellerReadyFields({ stats: { totalSales: 10, totalPurchases: 0, strikes: 0 } }));
    const buyer = await createUser('Established Buyer');
    const listing = await createListing(seller._id, { status: 'active' });
    // One more than the limit: the seller is past probation.
    for (let i = 0; i < PROBATION_ORDER_LIMIT + 1; i += 1) {
      await createOrder(buyer._id, seller._id, listing._id, { status: 'completed' });
    }

    const result = await handleBuyerIssue({
      sellerId: seller._id,
      issueType: 'return_requested',
      orderId: txnIds[txnIds.length - 1],
      buyerId: buyer._id,
      detail: 'Late return',
    });

    expect(result.flagged).toBe(false);
    expect(result.reason).toBe('issue_recorded');
    const untouched = await User.findById(seller._id);
    expect(untouched.moderation.status).toBe('clear');
    expect(untouched.moderation.issueEvidence).toHaveLength(1);
    expect((await Listing.findById(listing._id)).status).toBe('active');
  });

  it('flags a seller on the fifth buyer issue inside the first twenty orders', async () => {
    const seller = await createUser('Repeat Issue Seller', sellerReadyFields());
    const buyer = await createUser('Repeat Issue Buyer');
    const listing = await createListing(seller._id, { status: 'active' });
    const orders = [];
    for (let i = 0; i < 10; i += 1) {
      orders.push(await createOrder(buyer._id, seller._id, listing._id, { status: 'completed' }));
    }

    // Orders 6-9: one issue each is recorded without hiding the closet.
    for (let i = 5; i < 9; i += 1) {
      const result = await handleBuyerIssue({
        sellerId: seller._id,
        issueType: 'return_requested',
        orderId: orders[i]._id,
        buyerId: buyer._id,
        detail: `Repeat issue ${i}`,
      });
      expect(result.flagged).toBe(false);
      expect(result.reason).toBe('issue_recorded');
    }
    expect((await User.findById(seller._id)).moderation.requiresAdminReview).toBe(false);
    expect((await Listing.findById(listing._id)).status).toBe('active');

    // The fifth distinct issue inside the window escalates.
    const fifth = await handleBuyerIssue({
      sellerId: seller._id,
      issueType: 'order_dispute',
      orderId: orders[9]._id,
      buyerId: buyer._id,
      detail: 'Fifth buyer issue',
    });
    expect(fifth.flagged).toBe(true);
    expect(fifth.reason).toBe('threshold_flagged');
    expect(fifth.issueCount).toBe(5);

    const flagged = await User.findById(seller._id);
    expect(flagged.moderation.status).toBe('suspicious');
    expect(flagged.moderation.reason).toBe('buyer_issue_threshold');
    expect(flagged.moderation.requiresAdminReview).toBe(true);
    expect(flagged.moderation.review.issueType).toBe('buyer_issue_threshold');
    expect(flagged.moderation.issueEvidence).toHaveLength(5);
    expect((await Listing.findById(listing._id)).moderationHidden).toBe(true);
  });

  it('does not auto-flag a sixth issue raised after the twenty-order window', async () => {
    const seller = await createUser('Late Repeat Seller', sellerReadyFields());
    const buyer = await createUser('Late Repeat Buyer');
    const listing = await createListing(seller._id, { status: 'active' });
    const orders = [];
    for (let i = 0; i < 21; i += 1) {
      orders.push(await createOrder(buyer._id, seller._id, listing._id, { status: 'completed' }));
    }

    const result = await handleBuyerIssue({
      sellerId: seller._id,
      issueType: 'return_requested',
      orderId: orders[20]._id,
      buyerId: buyer._id,
    });

    expect(result.flagged).toBe(false);
    expect(result.reason).toBe('issue_window_complete');
    expect((await User.findById(seller._id)).moderation.status).toBe('clear');
  });

  it('records each order issue once and stays hidden across duplicates', async () => {
    const seller = await createUser('Duplicate Issue Seller', sellerReadyFields());
    const buyer = await createUser('Duplicate Issue Buyer');
    const listing = await createListing(seller._id, { status: 'active' });
    const txn = await createOrder(buyer._id, seller._id, listing._id);

    const first = await handleBuyerIssue({
      sellerId: seller._id,
      issueType: 'return_requested',
      orderId: txn._id,
      buyerId: buyer._id,
      detail: 'Not as described',
    });
    const second = await handleBuyerIssue({
      sellerId: seller._id,
      issueType: 'return_requested',
      orderId: txn._id,
      buyerId: buyer._id,
      detail: 'Not as described',
    });

    expect(first.flagged).toBe(true);
    // The retry is recognised as the same (type, order) issue: nothing new is
    // recorded and the closet stays hidden.
    expect(second.flagged).toBe(false);
    expect(second.reason).toBe('already_under_review');
    const stored = await User.findById(seller._id);
    expect(stored.moderation.issueEvidence).toHaveLength(1);
    expect((await Listing.findById(listing._id)).moderationHidden).toBe(true);
    expect(stored.notifications.filter((n) => /under trust review/i.test(n.message))).toHaveLength(1);
  });

  it('does not allow a ship-from address save to clear the admin hold', async () => {
    const seller = await createUser('Hold Seller', sellerReadyFields());
    const buyer = await createUser('Hold Buyer');
    const listing = await createListing(seller._id, { status: 'active' });
    const txn = await createOrder(buyer._id, seller._id, listing._id);

    await handleBuyerIssue({
      sellerId: seller._id,
      issueType: 'order_dispute',
      orderId: txn._id,
      buyerId: buyer._id,
      detail: 'Wrong item',
    });

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${tokenFor(seller._id)}`)
      .send({ shippingAddress: sellerReadyFields().shippingAddress });

    expect(res.status).toBe(200);
    const stored = await User.findById(seller._id);
    expect(stored.moderation.status).toBe('suspicious');
    expect(stored.moderation.requiresAdminReview).toBe(true);
    expect((await Listing.findById(listing._id)).moderationHidden).toBe(true);
  });
});

describe('admin trust review', () => {
  const flaggedSeller = async () => {
    const seller = await createUser('Admin Review Seller', sellerReadyFields());
    const buyer = await createUser('Admin Review Buyer');
    const listing = await createListing(seller._id, { status: 'active' });
    const txn = await createOrder(buyer._id, seller._id, listing._id);
    await handleBuyerIssue({
      sellerId: seller._id,
      issueType: 'chargeback',
      orderId: txn._id,
      buyerId: buyer._id,
      detail: 'fraudulent',
    });
    return { seller, buyer, listing, txn };
  };

  it('lists flagged sellers for admins only', async () => {
    const { seller } = await flaggedSeller();
    const admin = await createUser('Probation Admin', { role: 'admin' });

    const forbidden = await request(app)
      .get('/api/admin/sellers/risk')
      .set('Authorization', `Bearer ${tokenFor(seller._id)}`);
    expect(forbidden.status).toBe(403);

    const res = await request(app)
      .get('/api/admin/sellers/risk')
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`);
    expect(res.status).toBe(200);
    const row = res.body.sellers.find((s) => String(s._id) === String(seller._id));
    expect(row).toBeTruthy();
    expect(row.moderation.requiresAdminReview).toBe(true);
    expect(row.hiddenListings).toBeGreaterThanOrEqual(1);
    expect(res.body.probationOrderLimit).toBe(PROBATION_ORDER_LIMIT);
  });

  it('reinstate clears the hold, restores the hidden listings and unblocks selling', async () => {
    const { seller, listing } = await flaggedSeller();
    const admin = await createUser('Reinstate Admin', { role: 'admin' });

    const res = await request(app)
      .post(`/api/admin/sellers/${seller._id}/review`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`)
      .send({ decision: 'reinstate', note: 'Buyer issue resolved, seller cooperated' });

    expect(res.status).toBe(200);
    expect(res.body.restoredListings).toBeGreaterThanOrEqual(1);

    const cleared = await User.findById(seller._id);
    expect(cleared.moderation.status).toBe('clear');
    expect(cleared.moderation.requiresAdminReview).toBe(false);
    expect(cleared.moderation.review.state).toBe('cleared');
    expect(String(cleared.moderation.review.reviewedBy)).toBe(String(admin._id));
    expect(cleared.moderation.review.note).toMatch(/cooperated/);

    const restored = await Listing.findById(listing._id);
    expect(restored.status).toBe('active');
    expect(restored.available).toBe(true);
    expect(restored.moderationHidden).toBe(false);

    const create = await postListing(tokenFor(seller._id));
    expect(create.status).toBe(201);
  });

  it('uphold keeps the closet hidden and marks the seller as spam', async () => {
    const { seller, listing } = await flaggedSeller();
    const admin = await createUser('Uphold Admin', { role: 'admin' });

    const res = await request(app)
      .post(`/api/admin/sellers/${seller._id}/review`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`)
      .send({ decision: 'uphold', note: 'Confirmed chargeback fraud' });

    expect(res.status).toBe(200);
    const upheld = await User.findById(seller._id);
    expect(upheld.moderation.status).toBe('spam');
    expect(upheld.moderation.requiresAdminReview).toBe(false);
    expect(upheld.moderation.review.state).toBe('upheld');
    expect((await Listing.findById(listing._id)).moderationHidden).toBe(true);
  });

  it('rejects an invalid decision and a seller that is not under review', async () => {
    const admin = await createUser('Validation Admin', { role: 'admin' });
    const seller = await createUser('Not Flagged Seller', sellerReadyFields());

    const bad = await request(app)
      .post(`/api/admin/sellers/${seller._id}/review`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`)
      .send({ decision: 'delete' });
    expect(bad.status).toBe(400);

    const notFlagged = await request(app)
      .post(`/api/admin/sellers/${seller._id}/review`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`)
      .send({ decision: 'reinstate' });
    expect(notFlagged.status).toBe(409);
  });
});
