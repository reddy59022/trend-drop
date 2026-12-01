/**
 * Seller status summary.
 *
 * Requirement: a seller must be able to see, from one place, whether their
 * onboarding is complete, whether their listings are visible to buyers, the
 * state of identity documents, and whether they are inside the first-five /
 * first-twenty trust window. The summary must be computed from live data on
 * every request (no cached flags) so it can never drift from the gates that
 * actually control publishing.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const { sellerReadyFields } = require('./support/sellerReady');
const { buildSellerStatus } = require('../utils/sellerStatus');
const { PROBATION_ORDER_LIMIT, ISSUE_RATE_ORDER_LIMIT, ISSUE_RATE_THRESHOLD } = require('../utils/sellerProbation');

const PASS = 'password123';
const RUN = `status_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });
const userIds = [];
const listingIds = [];

const mkEmail = (p) => `${p}_${RUN}_${Math.random().toString(36).slice(2, 8)}@example.test`;

const createUser = async (overrides = {}) => {
  const user = await User.create({
    name: 'Status Seller',
    email: mkEmail('status'),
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

const lean = (user) => user.toObject();

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
});

afterAll(async () => {
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('buildSellerStatus — one truthful summary', () => {
  it('a brand-new account is blocked by onboarding and ship-from, and says so', () => {
    const status = buildSellerStatus({ user: {} });

    expect(status.state).toBe('setup_incomplete');
    expect(status.severity).toBe('warning');
    expect(status.canSell).toBe(false);
    expect(status.listingsVisible).toBe(false);
    expect(status.onboarding.completed).toBe(false);
    expect(status.onboarding.progress).toBe(0);
    expect(status.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining(['ONBOARDING_INCOMPLETE', 'SHIP_FROM_REQUIRED']),
    );
    expect(status.visibilityNotice).toMatch(/cannot see your listings/i);
    expect(status.onboarding.steps.map((s) => s.key)).toEqual([
      'profileSetup', 'firstListing', 'identityVerification', 'shippingSetup', 'paymentSetup', 'tipsReview',
    ]);
  });

  it('a fully onboarded seller with a ship-from address is ready and visible', () => {
    const status = buildSellerStatus({ user: sellerReadyFields() });

    expect(status.state).toBe('ready');
    expect(status.severity).toBe('success');
    expect(status.canSell).toBe(true);
    expect(status.listingsVisible).toBe(true);
    expect(status.blockers).toEqual([]);
    expect(status.onboarding.completed).toBe(true);
    expect(status.onboarding.progress).toBe(100);
    expect(status.visibilityNotice).toMatch(/visible to buyers/i);
  });

  it('an account under trust review is blocked and needs the requested documents', () => {
    const user = sellerReadyFields();
    user.moderation = {
      status: 'suspicious',
      requiresAdminReview: true,
      review: { state: 'pending', orderNumber: 2, issueType: 'return_requested' },
    };

    const status = buildSellerStatus({ user });

    expect(status.state).toBe('under_review');
    expect(status.severity).toBe('danger');
    expect(status.canSell).toBe(false);
    expect(status.listingsVisible).toBe(false);
    expect(status.verification.requiredForSelling).toBe(true);
    expect(status.blockers.map((b) => b.code)).toContain('SELLER_UNDER_REVIEW');
    expect(status.visibilityNotice).toMatch(/identity documents/i);
  });

  it('reports the first-five-order window from real order counts', () => {
    const early = buildSellerStatus({ user: sellerReadyFields(), ordersReceived: 3 });
    expect(early.probation.active).toBe(true);
    expect(early.probation.orderLimit).toBe(PROBATION_ORDER_LIMIT);
    expect(early.probation.remainingOrders).toBe(2);

    const late = buildSellerStatus({ user: sellerReadyFields(), ordersReceived: 7 });
    expect(late.probation.active).toBe(false);
    expect(late.probation.remainingOrders).toBe(0);
    expect(late.probation.ordersReceived).toBe(7);
  });

  it('reports buyer issues against the twenty-order threshold', () => {
    const user = sellerReadyFields();
    user.moderation = {
      status: 'clear',
      issueEvidence: [{ issueType: 'return_requested' }, { issueType: 'order_dispute' }],
    };

    const status = buildSellerStatus({ user, ordersReceived: 9 });

    expect(status.probation.issueWindow).toBe(ISSUE_RATE_ORDER_LIMIT);
    expect(status.probation.issueThreshold).toBe(ISSUE_RATE_THRESHOLD);
    expect(status.probation.issueCount).toBe(2);
    expect(status.probation.remainingIssues).toBe(3);
    expect(status.probation.underReview).toBe(false);
  });

  it('surfaces pending identity documents without claiming they block selling', () => {
    const status = buildSellerStatus({
      user: sellerReadyFields(),
      verification: {
        status: 'pending',
        submittedAt: new Date('2026-01-02'),
        documents: [{ kind: 'government_id' }],
      },
    });

    expect(status.state).toBe('ready');
    expect(status.verification.status).toBe('pending');
    expect(status.verification.documentsUploaded).toBe(1);
    expect(status.verification.missingDocuments).toEqual(['selfie']);
    expect(status.verification.requiredForSelling).toBe(false);
  });

  it('a suspended account is reported as suspended, not merely incomplete', () => {
    const user = sellerReadyFields();
    user.moderation = { status: 'spam' };
    const status = buildSellerStatus({ user });
    expect(status.state).toBe('suspended');
    expect(status.severity).toBe('danger');
    expect(status.canSell).toBe(false);
  });
});

describe('GET /api/seller/status — always computed from live data', () => {
  it('requires authentication', async () => {
    const res = await request(app).get('/api/seller/status');
    expect(res.status).toBe(401);
  });

  it('reflects a change in onboarding immediately, with no cached flag', async () => {
    const user = await createUser({ role: 'user' });
    const token = tokenFor(user._id);

    const before = await request(app).get('/api/seller/status').set('Authorization', `Bearer ${token}`);
    expect(before.status).toBe(200);
    expect(before.body.state).toBe('setup_incomplete');
    expect(before.body.canSell).toBe(false);

    await User.updateOne({ _id: user._id }, {
      $set: {
        'onboarding.completed': true,
        'onboarding.completedAt': new Date(),
        'onboarding.steps.profileSetup.completed': true,
        'onboarding.steps.shippingSetup.completed': true,
        'onboarding.steps.paymentSetup.completed': true,
        'onboarding.steps.tipsReview.completed': true,
        shippingAddress: {
          fullName: 'Status Seller', street1: '1 Live St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US',
        },
      },
    });

    const after = await request(app).get('/api/seller/status').set('Authorization', `Bearer ${token}`);
    expect(after.status).toBe(200);
    expect(after.body.state).toBe('ready');
    expect(after.body.canSell).toBe(true);
    expect(after.body.onboarding.progress).toBe(100);
    expect(after.headers['cache-control']).toMatch(/no-store/);
  });
});
