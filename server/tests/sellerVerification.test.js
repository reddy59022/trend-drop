/**
 * Seller identity verification (KYC) and reinstatement appeals.
 *
 * A flagged seller uploads private identity documents, asks for the business
 * to be reopened, and an admin approves identity first and then the appeal.
 * Cloudinary is mocked in tests (NODE_ENV=test), so no network is touched.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const SellerVerification = require('../models/SellerVerification');
const SellerReinstatementRequest = require('../models/SellerReinstatementRequest');
const { sellerReadyFields } = require('./support/sellerReady');
const { handleBuyerIssue } = require('../utils/sellerProbation');

const PASS = 'password123';
const RUN = `kyc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const mkEmail = (p) => `${p}_${RUN}_${Math.random().toString(36).slice(2, 8)}@example.test`;
const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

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

const createListing = async (sellerId) => {
  const listing = await Listing.create({
    seller: sellerId,
    title: `KYC Item ${Math.random().toString(36).slice(2, 8)}`,
    description: 'KYC test listing',
    price: 45,
    category: 'Men',
    condition: 'Good',
    available: true,
    sold: false,
    quantity: 2,
    shipsFrom: 'US',
    weight: 1,
    status: 'active',
  });
  listingIds.push(listing._id);
  return listing;
};

const createOrder = async (buyerId, sellerId, listingId) => {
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
  });
  txnIds.push(txn._id);
  return txn;
};

const flaggedSeller = async () => {
  const seller = await createUser('KYC Flagged Seller', sellerReadyFields());
  const buyer = await createUser('KYC Buyer');
  const listing = await createListing(seller._id);
  const txn = await createOrder(buyer._id, seller._id, listing._id);
  await handleBuyerIssue({
    sellerId: seller._id,
    issueType: 'chargeback',
    orderId: txn._id,
    buyerId: buyer._id,
    detail: 'Card chargeback',
  });
  return { seller, buyer, listing, txn };
};

const submitDocuments = (token, overrides = {}) => {
  const req = request(app)
    .post('/api/verification')
    .set('Authorization', `Bearer ${token}`)
    .field('legalName', overrides.legalName || 'Jordan Ellis')
    .field('dateOfBirth', overrides.dateOfBirth || '1990-04-12')
    .field('documentType', 'passport')
    .field('country', 'US')
    .field('street1', '120 Market Street')
    .field('city', 'Austin')
    .field('state', 'TX')
    .field('postalCode', '78701')
    .field('addressCountry', 'US');
  if (!overrides.noGovernmentId) {
    req.attach('government_id', overrides.governmentId || PNG, {
      filename: 'passport.png',
      contentType: 'image/png',
    });
  }
  if (!overrides.noSelfie) {
    req.attach('selfie', PNG, { filename: 'selfie.png', contentType: 'image/png' });
  }
  return req;
};

beforeAll(async () => {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test';
  if (mongoose.connection.readyState === 0) await mongoose.connect(uri);
});

afterAll(async () => {
  await SellerReinstatementRequest.deleteMany({ seller: { $in: userIds } });
  await SellerVerification.deleteMany({ seller: { $in: userIds } });
  await Transaction.deleteMany({ _id: { $in: txnIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('identity document submission', () => {
  it('stores private documents, completes the onboarding step and hides storage ids', async () => {
    const seller = await createUser('KYC Submit Seller', sellerReadyFields());
    const res = await submitDocuments(tokenFor(seller._id));

    expect(res.status).toBe(201);
    expect(res.body.verification.status).toBe('pending');
    expect(res.body.verification.documentKinds).toEqual(
      expect.arrayContaining(['government_id', 'selfie']),
    );
    expect(JSON.stringify(res.body)).not.toMatch(/publicId|cloudinary|test:\/\//);

    const stored = await SellerVerification.findOne({ seller: seller._id });
    expect(stored.status).toBe('pending');
    expect(stored.documents).toHaveLength(2);
    expect(stored.documents.every((doc) => doc.url.startsWith('test://kyc/'))).toBe(true);
    expect(stored.legalName).toBe('Jordan Ellis');

    const user = await User.findById(seller._id);
    expect(user.onboarding.steps.identityVerification.completed).toBe(true);

    const me = await request(app)
      .get('/api/verification/me')
      .set('Authorization', `Bearer ${tokenFor(seller._id)}`);
    expect(me.status).toBe(200);
    expect(me.body.verification.status).toBe('pending');
    expect(me.body.verification.documentKinds).toHaveLength(2);
    expect(JSON.stringify(me.body)).not.toMatch(/test:\/\/|publicId/);
  });

  it('requires a government ID and selfie, and rejects fake file content', async () => {
    const seller = await createUser('KYC Missing Seller', sellerReadyFields());

    const missing = await submitDocuments(tokenFor(seller._id), { noSelfie: true });
    expect(missing.status).toBe(400);
    expect(missing.body.message).toMatch(/selfie/i);

    const fake = await submitDocuments(tokenFor(seller._id), {
      governmentId: Buffer.from('not really an image at all'),
    });
    expect(fake.status).toBe(400);
    expect(fake.body.message).toMatch(/real image|PDF/i);
  });

  it('rejects a second submission while the first is pending', async () => {
    const seller = await createUser('KYC Pending Seller', sellerReadyFields());
    expect((await submitDocuments(tokenFor(seller._id))).status).toBe(201);
    const second = await submitDocuments(tokenFor(seller._id));
    expect(second.status).toBe(409);
    expect(second.body.message).toMatch(/already under review/i);
  });
});

describe('reinstatement appeals', () => {
  it('requires identity documents before a flagged seller can ask to reopen', async () => {
    const { seller } = await flaggedSeller();
    const res = await request(app)
      .post('/api/verification/reinstate')
      .set('Authorization', `Bearer ${tokenFor(seller._id)}`)
      .send({ message: 'Please review' });

    expect(res.status).toBe(428);
    expect(res.body.code).toBe('VERIFICATION_REQUIRED');
  });

  it('allows one pending request and lets admins verify identity then reinstate', async () => {
    const { seller, listing } = await flaggedSeller();
    const admin = await createUser('KYC Admin', { role: 'admin' });
    const sellerToken = tokenFor(seller._id);

    expect((await submitDocuments(sellerToken)).status).toBe(201);

    const first = await request(app)
      .post('/api/verification/reinstate')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ message: 'Buyer issue was resolved and I can provide context' });
    expect(first.status).toBe(201);
    expect(first.body.reinstatement.status).toBe('pending');

    const duplicate = await request(app)
      .post('/api/verification/reinstate')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ message: 'Again' });
    expect(duplicate.status).toBe(200);
    expect(String(duplicate.body.reinstatement._id)).toBe(String(first.body.reinstatement._id));

    const verification = await SellerVerification.findOne({ seller: seller._id });

    // Non-admins cannot read the queue.
    const forbidden = await request(app)
      .get('/api/admin/verifications')
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(forbidden.status).toBe(403);

    const list = await request(app)
      .get('/api/admin/verifications')
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`);
    expect(list.status).toBe(200);
    expect(list.body.verifications.some((v) => String(v._id) === String(verification._id))).toBe(true);

    const detail = await request(app)
      .get(`/api/admin/verifications/${verification._id}`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`);
    expect(detail.status).toBe(200);
    expect(detail.body.verification.documents).toHaveLength(2);
    expect(detail.body.verification.documents.every((doc) => doc.url.startsWith('test://kyc/'))).toBe(true);

    // Identity approval, then the appeal.
    const approvedKyc = await request(app)
      .post(`/api/admin/verifications/${verification._id}/review`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`)
      .send({ decision: 'approve', note: 'Passport matches selfie' });
    expect(approvedKyc.status).toBe(200);
    expect(approvedKyc.body.verification.status).toBe('approved');

    const queue = await request(app)
      .get('/api/admin/verifications/reinstatements')
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`);
    expect(queue.status).toBe(200);
    const requestRow = queue.body.requests.find((r) => String(r._id) === String(first.body.reinstatement._id));
    expect(requestRow).toBeTruthy();
    expect(requestRow.verification.status).toBe('approved');

    const pendingQueue = await request(app)
      .get('/api/admin/verifications/reinstatements?status=pending')
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`);
    const pendingRow = pendingQueue.body.requests.find((r) => String(r._id) === String(first.body.reinstatement._id));
    expect(pendingRow.canReinstate).toBe(true);
    expect(pendingRow.reinstateBlockedReason).toBe('');

    const reinstated = await request(app)
      .post(`/api/admin/verifications/reinstatements/${first.body.reinstatement._id}/review`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`)
      .send({ decision: 'approve', note: 'Identity verified; buyer issue resolved' });
    expect(reinstated.status).toBe(200);
    expect(reinstated.body.restoredListings).toBeGreaterThanOrEqual(1);

    const cleared = await User.findById(seller._id);
    expect(cleared.moderation.status).toBe('clear');
    expect(cleared.moderation.requiresAdminReview).toBe(false);
    expect((await Listing.findById(listing._id)).status).toBe('active');

    const storedRequest = await SellerReinstatementRequest.findById(first.body.reinstatement._id);
    expect(storedRequest.status).toBe('approved');
    const history = await request(app)
      .get('/api/admin/verifications/reinstatements?status=approved')
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`);
    const historyRow = history.body.requests.find((r) => String(r._id) === String(first.body.reinstatement._id));
    expect(historyRow).toBeTruthy();
    expect(historyRow.canReinstate).toBe(false);
    expect(String(storedRequest.reviewedBy)).toBe(String(admin._id));
    expect(cleared.notifications.some((n) => /review is complete/i.test(n.message))).toBe(true);
  });

  it('lets a seller withdraw a pending request and submit a replacement', async () => {
    const { seller } = await flaggedSeller();
    const sellerToken = tokenFor(seller._id);
    expect((await submitDocuments(sellerToken)).status).toBe(201);

    const first = await request(app)
      .post('/api/verification/reinstate')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ message: 'First attempt' });
    expect(first.status).toBe(201);

    const pendingMe = await request(app)
      .get('/api/verification/me')
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(pendingMe.body.canCancelReinstatement).toBe(true);
    expect(pendingMe.body.canRequestReenable).toBe(false);

    const cancelled = await request(app)
      .post('/api/verification/reinstate/cancel')
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.reinstatement.status).toBe('cancelled');
    expect(cancelled.body.reinstatement.decisionNote).toMatch(/withdrawn by seller/i);

    const afterCancel = await request(app)
      .get('/api/verification/me')
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(afterCancel.body.canCancelReinstatement).toBe(false);
    expect(afterCancel.body.canRequestReenable).toBe(true);

    const duplicateCancel = await request(app)
      .post('/api/verification/reinstate/cancel')
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(duplicateCancel.status).toBe(409);
    expect(duplicateCancel.body.code).toBe('NO_PENDING_REINSTATEMENT');

    const replacement = await request(app)
      .post('/api/verification/reinstate')
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ message: 'Corrected context' });
    expect(replacement.status).toBe(201);
    expect(String(replacement.body.reinstatement._id)).not.toBe(String(first.body.reinstatement._id));
    expect(replacement.body.reinstatement.status).toBe('pending');
  });

  it('refuses to reinstate before the identity is approved', async () => {
    const { seller } = await flaggedSeller();
    const admin = await createUser('KYC Gate Admin', { role: 'admin' });
    expect((await submitDocuments(tokenFor(seller._id))).status).toBe(201);

    const requestRes = await request(app)
      .post('/api/verification/reinstate')
      .set('Authorization', `Bearer ${tokenFor(seller._id)}`)
      .send({ message: 'Appeal' });
    expect(requestRes.status).toBe(201);

    const pendingQueue = await request(app)
      .get('/api/admin/verifications/reinstatements?status=pending')
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`);
    const pendingRow = pendingQueue.body.requests.find((r) => String(r._id) === String(requestRes.body.reinstatement._id));
    expect(pendingRow.canReinstate).toBe(false);
    expect(pendingRow.reinstateBlockedReason).toMatch(/Approve the seller identity verification/i);

    const res = await request(app)
      .post(`/api/admin/verifications/reinstatements/${requestRes.body.reinstatement._id}/review`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`)
      .send({ decision: 'approve', note: 'Looks fine' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('VERIFICATION_NOT_APPROVED');
    expect((await User.findById(seller._id)).moderation.requiresAdminReview).toBe(true);
  });

  it('requires a rejection reason and lets the seller resubmit corrected documents', async () => {
    const { seller } = await flaggedSeller();
    const admin = await createUser('KYC Reject Admin', { role: 'admin' });
    expect((await submitDocuments(tokenFor(seller._id))).status).toBe(201);
    const verification = await SellerVerification.findOne({ seller: seller._id });

    const noReason = await request(app)
      .post(`/api/admin/verifications/${verification._id}/review`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`)
      .send({ decision: 'reject' });
    expect(noReason.status).toBe(400);

    const rejected = await request(app)
      .post(`/api/admin/verifications/${verification._id}/review`)
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`)
      .send({ decision: 'reject', note: 'The selfie is too blurry to match the ID' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.verification.status).toBe('rejected');

    const rejectedSeller = await request(app)
      .get('/api/verification/me')
      .set('Authorization', `Bearer ${tokenFor(seller._id)}`);
    expect(rejectedSeller.body.verification.status).toBe('rejected');
    expect(rejectedSeller.body.verification.rejectionReason).toMatch(/blurry/i);

    const resubmitted = await submitDocuments(tokenFor(seller._id));
    expect(resubmitted.status).toBe(201);
    const stored = await SellerVerification.findOne({ seller: seller._id });
    expect(stored.status).toBe('pending');
    expect(stored.submissionCount).toBe(2);
  });
});
