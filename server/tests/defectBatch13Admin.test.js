/**
 * Defect batch 13 — admin console, moderation queue and verification review.
 *
 * Every case documents a hole an admin console (or the cron that acts like
 * one) can fall into: a batch job that suspends accounts that no longer exist,
 * a verification decision that grants trust to a deleted or suspended seller,
 * an audit stamp that a second click rewrites, an admin lockout reachable from
 * the suspend button, and moderation text that is stored without a budget.
 *
 * Every test in this file failed on the code as it stood before its fix.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Auction = require('../models/Auction');
const Report = require('../models/Report');
const SellerBadge = require('../models/SellerBadge');
const SellerVerification = require('../models/SellerVerification');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const RUN = `d13adm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const emailFor = (tag) => `${tag}_${RUN}@example.test`;
const PASSWORD = 'StrongPass123!';

const createdUsers = [];
const createdListings = [];
const createdBadges = [];
const createdVerifications = [];
const createdAuctions = [];
const createdReports = [];

const tokenFor = (id, tv = 0) => jwt.sign({ id, tv }, JWT_SECRET, { expiresIn: '1h' });

const makeUser = async (overrides = {}) => {
  const user = await User.create({
    name: 'Batch13 Admin Fixture',
    email: emailFor(`user_${Math.random().toString(36).slice(2, 8)}`),
    password: PASSWORD,
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    ...overrides,
  });
  createdUsers.push(user._id);
  return user;
};

const makeListing = async (sellerId, overrides = {}) => {
  const listing = await Listing.create({
    seller: sellerId,
    title: `Batch13 listing ${Math.random().toString(36).slice(2, 8)}`,
    description: 'fixture',
    price: 25,
    category: 'Women',
    condition: 'Good',
    quantity: 2,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'US',
    weight: 0.5,
    ...overrides,
  });
  createdListings.push(listing._id);
  return listing;
};

let admin;
let adminToken;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  admin = await makeUser({ name: 'Batch13 Admin', role: 'admin' });
  adminToken = tokenFor(admin._id);
});

afterAll(async () => {
  await Report.deleteMany({ _id: { $in: createdReports } });
  await Auction.deleteMany({ _id: { $in: createdAuctions } });
  await SellerVerification.deleteMany({ _id: { $in: createdVerifications } });
  await SellerBadge.deleteMany({ _id: { $in: createdBadges } });
  await Listing.deleteMany({ _id: { $in: createdListings } });
  await User.deleteMany({ _id: { $in: createdUsers } });
});

const asAdmin = (req) => req.set('Authorization', `Bearer ${adminToken}`);

describe('B13A.1 auto-suspend leaves anonymized accounts alone', () => {
  test('a soft-deleted account with 3 strikes is not suspended again', async () => {
    const deleted = await makeUser({ role: 'user' });
    await User.updateOne(
      { _id: deleted._id },
      { $set: { deletedAt: new Date(), 'stats.strikes': 3 } },
    );

    const res = await asAdmin(request(app).post('/api/admin/auto-suspend'));
    expect(res.status).toBe(200);

    const after = await User.findById(deleted._id).select('role previousRole');
    expect(after.role).toBe('user');
    expect(after.previousRole).toBeFalsy();
  });
});

describe('B13A.2 auto-suspend never locks out a privileged account', () => {
  test('an admin carrying 3 strikes keeps the role and the session', async () => {
    const secondAdmin = await makeUser({ role: 'admin' });
    await User.updateOne({ _id: secondAdmin._id }, { $set: { 'stats.strikes': 3 } });
    const before = await User.findById(secondAdmin._id).select('tokenVersion');

    const res = await asAdmin(request(app).post('/api/admin/auto-suspend'));
    expect(res.status).toBe(200);

    const after = await User.findById(secondAdmin._id).select('role tokenVersion');
    expect(after.role).toBe('admin');
    expect(after.tokenVersion).toBe(before.tokenVersion || 0);
  });
});

describe('B13A.3 pending seller verifications are a bounded page', () => {
  test('the queue honours a limit instead of loading every pending request', async () => {
    const sellers = [];
    for (let i = 0; i < 4; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const seller = await makeUser();
      sellers.push(seller);
      // eslint-disable-next-line no-await-in-loop
      const badge = await SellerBadge.create({ userId: seller._id, verificationRequested: true });
      createdBadges.push(badge._id);
    }

    const res = await asAdmin(request(app).get('/api/admin/seller-badges/pending?limit=2'));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.badges)).toBe(true);
    expect(res.body.badges.length).toBeLessThanOrEqual(2);
    expect(sellers.length).toBe(4);
  });
});

describe('B13A.4 a deleted seller cannot be granted verification', () => {
  test('approving a badge for an anonymized account is refused', async () => {
    const seller = await makeUser();
    const badge = await SellerBadge.create({ userId: seller._id, verificationRequested: true });
    createdBadges.push(badge._id);
    await User.updateOne({ _id: seller._id }, { $set: { deletedAt: new Date() } });

    const res = await asAdmin(request(app).put(`/api/admin/seller-badges/${seller._id}/verification`))
      .send({ decision: 'approve' });
    expect(res.status).toBe(404);

    const stored = await SellerBadge.findById(badge._id);
    expect(stored.isVerified).toBeFalsy();
  });
});

describe('B13A.5 a suspended seller cannot be granted verification benefits', () => {
  test('approving a badge for a suspended account is a conflict, not a grant', async () => {
    const seller = await makeUser({ role: 'suspended' });
    const badge = await SellerBadge.create({ userId: seller._id, verificationRequested: true });
    createdBadges.push(badge._id);

    const res = await asAdmin(request(app).put(`/api/admin/seller-badges/${seller._id}/verification`))
      .send({ decision: 'approve' });
    expect(res.status).toBe(409);

    const stored = await SellerBadge.findById(badge._id);
    expect(stored.isVerified).toBeFalsy();
    expect(stored.benefits.reducedFees).toBeFalsy();
  });
});

describe('B13A.6 admin removal cannot strand a live auction', () => {
  test('a listing with an active auction is refused with 409', async () => {
    const seller = await makeUser();
    const listing = await makeListing(seller._id);
    const auction = await Auction.create({
      listing: listing._id,
      seller: seller._id,
      startTime: new Date(Date.now() - 60 * 60 * 1000),
      endTime: new Date(Date.now() + 60 * 60 * 1000),
      status: 'active',
      startingPrice: 20,
      currentBid: 20,
    });
    createdAuctions.push(auction._id);

    const res = await asAdmin(request(app).delete(`/api/admin/listings/${listing._id}`));
    expect(res.status).toBe(409);

    const after = await Listing.findById(listing._id);
    expect(after.status).toBe('active');
    expect(after.adminDeletedAt).toBeFalsy();
  });
});

describe('B13A.7 admin removal is an idempotent, audited action', () => {
  test('a second removal keeps the original audit stamp', async () => {
    const seller = await makeUser();
    const listing = await makeListing(seller._id);

    const first = await asAdmin(request(app).delete(`/api/admin/listings/${listing._id}`));
    expect(first.status).toBe(200);
    const afterFirst = await Listing.findById(listing._id).select('adminDeletedAt adminDeletedBy');
    expect(afterFirst.adminDeletedAt).toBeInstanceOf(Date);

    const second = await asAdmin(request(app).delete(`/api/admin/listings/${listing._id}`));
    expect([200, 409]).toContain(second.status);

    const afterSecond = await Listing.findById(listing._id).select('adminDeletedAt adminDeletedBy');
    expect(afterSecond.adminDeletedAt.getTime()).toBe(afterFirst.adminDeletedAt.getTime());
    expect(String(afterSecond.adminDeletedBy)).toBe(String(afterFirst.adminDeletedBy));
  });
});

describe('B13A.8 suspending another admin is a lockout vector', () => {
  test('the suspend button refuses a target that still holds admin', async () => {
    const secondAdmin = await makeUser({ role: 'admin' });

    const res = await asAdmin(request(app).post(`/api/admin/users/${secondAdmin._id}/suspend`));
    expect(res.status).toBe(409);

    const after = await User.findById(secondAdmin._id).select('role stats');
    expect(after.role).toBe('admin');
    expect(after.stats.strikes).toBe(0);
  });
});

describe('B13A.9 role changes cannot target an anonymized account', () => {
  test('a soft-deleted user is a 404, not a silent re-role', async () => {
    const deleted = await makeUser();
    await User.updateOne({ _id: deleted._id }, { $set: { deletedAt: new Date() } });

    const res = await asAdmin(request(app).put(`/api/admin/users/${deleted._id}/role`))
      .send({ role: 'moderator' });
    expect(res.status).toBe(404);

    const after = await User.findById(deleted._id).select('role');
    expect(after.role).toBe('user');
  });
});

describe('B13A.10 seller trust review bounds its note', () => {
  test('a note beyond the review budget is rejected before the decision is applied', async () => {
    const seller = await makeUser();
    await User.updateOne(
      { _id: seller._id },
      { $set: { 'moderation.requiresAdminReview': true, 'moderation.status': 'suspicious' } },
    );

    const res = await asAdmin(request(app).post(`/api/admin/sellers/${seller._id}/review`))
      .send({ decision: 'reinstate', note: 'x'.repeat(1500) });
    expect(res.status).toBe(400);

    const after = await User.findById(seller._id).select('moderation');
    expect(after.moderation.requiresAdminReview).toBe(true);
  });
});

describe('B13A.11 the moderation queue can be filtered by state', () => {
  test('a status filter narrows the queue instead of returning every report', async () => {
    const seller = await makeUser();
    const listing = await makeListing(seller._id);
    const pending = await Report.create({
      reporter: seller._id, listing: listing._id, reason: 'Spam', description: 'still open',
    });
    const resolved = await Report.create({
      reporter: seller._id, listing: listing._id, reason: 'Spam', description: 'handled', status: 'resolved',
    });
    createdReports.push(pending._id, resolved._id);

    const res = await asAdmin(request(app).get('/api/reports?status=pending&limit=200'));
    expect(res.status).toBe(200);
    const ids = res.body.map((row) => String(row._id));
    expect(ids).toContain(String(pending._id));
    expect(ids).not.toContain(String(resolved._id));
  });

  test('an unknown status value is rejected instead of silently ignored', async () => {
    const res = await asAdmin(request(app).get('/api/reports?status=bogus'));
    expect(res.status).toBe(400);
  });
});

describe('B13A.12 the moderation queue is paginated, not just truncated', () => {
  test('page 2 returns the older reports the first page could not reach', async () => {
    const seller = await makeUser();
    const listing = await makeListing(seller._id);
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const report = await Report.create({
        reporter: seller._id,
        listing: listing._id,
        reason: 'Spam',
        description: `page fixture ${i}`,
      });
      createdReports.push(report._id);
    }

    const firstPage = await asAdmin(request(app).get('/api/reports?limit=2&page=1'));
    expect(firstPage.status).toBe(200);
    const secondPage = await asAdmin(request(app).get('/api/reports?limit=2&page=2'));
    expect(secondPage.status).toBe(200);
    expect(Array.isArray(secondPage.body)).toBe(true);
    expect(secondPage.body.length).toBeGreaterThanOrEqual(1);

    const firstIds = firstPage.body.map((row) => String(row._id));
    const secondIds = secondPage.body.map((row) => String(row._id));
    expect(secondIds.some((id) => firstIds.includes(id))).toBe(false);
  });
});

describe('B13A.13 an identity decision cannot bless a deleted seller', () => {
  test('approving a pending verification for an anonymized seller is refused', async () => {
    const seller = await makeUser();
    const verification = await SellerVerification.create({
      seller: seller._id,
      status: 'pending',
      legalName: 'Batch13 Seller',
      submittedAt: new Date(),
    });
    createdVerifications.push(verification._id);
    await User.updateOne({ _id: seller._id }, { $set: { deletedAt: new Date() } });

    const res = await asAdmin(request(app).post(`/api/admin/verifications/${verification._id}/review`))
      .send({ decision: 'approve' });
    expect(res.status).toBe(404);

    const stored = await SellerVerification.findById(verification._id);
    expect(stored.status).toBe('pending');
  });
});

describe('B13A.15 a badge rejection reason cannot break the decision', () => {
  test('an over-long reason is a 400 and the request stays pending', async () => {
    const seller = await makeUser();
    const badge = await SellerBadge.create({ userId: seller._id, verificationRequested: true });
    createdBadges.push(badge._id);

    const res = await asAdmin(request(app).put(`/api/admin/seller-badges/${seller._id}/verification`))
      .send({ decision: 'reject', reason: 'x'.repeat(900) });
    expect(res.status).toBe(400);

    const stored = await SellerBadge.findById(badge._id);
    expect(stored.verificationRequested).toBe(true);
  });
});

describe('B13A.14 a deleted account has no public badge', () => {
  test('the public badge read answers 404 instead of serving a ghost profile', async () => {
    const seller = await makeUser();
    const badge = await SellerBadge.create({ userId: seller._id, salesCount: 5 });
    createdBadges.push(badge._id);
    await User.updateOne({ _id: seller._id }, { $set: { deletedAt: new Date() } });

    const res = await request(app).get(`/api/seller-badges/${seller._id}`);
    expect(res.status).toBe(404);
  });
});
