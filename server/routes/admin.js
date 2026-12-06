const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { adminAuth } = require('../middleware/admin');
const { reinstateSeller, upholdSellerFlag, PROBATION_ORDER_LIMIT } = require('../utils/sellerProbation');
const { asNumber, isValidObjectId } = require('../utils/validators');
const User = require('../models/User');
const Listing = require('../models/Listing');
const restoreListingInventory = require('../utils/restoreListingInventory');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const Report = require('../models/Report');
const Return = require('../models/Return');
const Offer = require('../models/Offer');
const SellerBadge = require('../models/SellerBadge');
const Auction = require('../models/Auction');
const AuctionAccessRequest = require('../models/AuctionAccessRequest');
const { getSellerAuctionMetrics, metricsAreEligible } = require('../utils/auctionAccess');
const { clawbackSellerEarnings, sellerSaleTotal } = require('../utils/balances');
const { allocateAcrossVendors } = require('../services/vendorPayouts');
const { claimTransaction } = require('../utils/claims');
const { findPaymentIntent, retrievePaymentIntent, issueRefund, releaseAuthorization } = require('../config/payments');
const { reverseBoostFeeOwed, markPayoutRefunded, syncOrderFromTransaction } = require('./orderLifecycle');
const { reconcileSettlements } = require('../utils/settlementAudit');
const { describeOperationalAlertDelivery } = require('../config/email');
const { disconnectUser } = require('../websocket');
const { CONTACT_EMAIL } = require('../config/contact');
const { toUsdAmount } = require('../config/currencies');
const { getStateKey, getOrphanAlertState } = require('../utils/orphanNotificationAlerts');

// All admin routes require auth + adminAuth
router.use(auth, adminAuth);

// ============================================================
// SELLER VERIFICATION
// ============================================================

// GET /api/admin/seller-badges/pending - List pending seller verification requests
router.get('/seller-badges/pending', async (req, res) => {
  try {
    // A pending queue is a page, not the whole collection: every request ever
    // filed was loaded and populated on each poll of the admin console.
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 50) || 50, 200));
    const badges = await SellerBadge.find({ verificationRequested: true })
      .sort({ updatedAt: 1 })
      .limit(limit)
      .populate('userId', 'name email country createdAt');
    res.json({ badges, limit });
  } catch (error) {
    console.error('Admin pending seller verification error:', error);
    res.status(500).json({ message: 'Failed to fetch pending seller verifications' });
  }
});

// PUT /api/admin/seller-badges/:userId/verification - Review a seller request
router.put('/seller-badges/:userId/verification', async (req, res) => {
  try {
    const { userId } = req.params;
    const { decision, reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: 'Invalid seller id' });
    }
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ message: 'decision must be approve or reject' });
    }
    if (decision === 'reject' && (typeof reason !== 'string' || !reason.trim())) {
      return res.status(400).json({ message: 'A rejection reason is required' });
    }
    // The reason is stored on the badge (model cap 500). Exceeding it reached
    // Mongoose as a ValidationError and answered 500 with the request still
    // pending, so a reviewer could not record the decision at all.
    if (typeof reason === 'string' && reason.trim().length > 500) {
      return res.status(400).json({ message: 'A rejection reason must be 500 characters or fewer' });
    }

    const badge = await SellerBadge.findOne({ userId });
    if (!badge) {
      return res.status(404).json({ message: 'Seller badge not found' });
    }
    if (!badge.verificationRequested && decision === 'approve') {
      return res.status(409).json({ message: 'No pending verification request' });
    }

    // Verification is a trust grant attached to an account. Approving it for an
    // anonymized row blesses a seller that no longer exists, and approving it
    // for a suspended one hands reduced fees and priority support to an account
    // that cannot sell. Both are refused before anything is written.
    const sellerAccount = await User.findById(userId).select('role deletedAt');
    if (!sellerAccount || sellerAccount.deletedAt) {
      return res.status(404).json({ message: 'Seller not found' });
    }
    if (sellerAccount.role === 'suspended' && decision === 'approve') {
      return res.status(409).json({
        message: 'This seller account is suspended. Unsuspend it before approving verification.',
      });
    }

    const approved = decision === 'approve';
    badge.isVerified = approved;
    badge.verificationRequested = false;
    badge.verifiedAt = approved ? new Date() : null;
    badge.verificationReviewedAt = new Date();
    badge.verificationReviewedBy = req.user._id;
    badge.verificationRejectionReason = approved ? '' : reason.trim();
    badge.benefits.reducedFees = approved;
    badge.benefits.prioritySupport = approved;
    await badge.save();

    res.json({ badge });
  } catch (error) {
    console.error('Admin seller verification review error:', error);
    res.status(500).json({ message: 'Failed to review seller verification' });
  }
});

// ============================================================
// AUCTION ACCESS
// ============================================================

// GET /api/admin/auction-access?status=pending - Review seller applications
router.get('/auction-access', async (req, res) => {
  try {
    const allowed = ['pending', 'approved', 'rejected', 'revoked'];
    const status = String(req.query.status || 'pending');
    if (!allowed.includes(status)) {
      return res.status(400).json({ message: 'status must be pending, approved, rejected or revoked' });
    }

    const requests = await AuctionAccessRequest.find({ status })
      .sort({ createdAt: 1 })
      .limit(100)
      .populate('seller', 'name email country role createdAt')
      .lean();

    // Show the live track record beside the application snapshot: an approval
    // must not rely on numbers that were true when the seller applied.
    const enriched = await Promise.all(requests.map(async (request) => {
      if (!request.seller?._id) return { ...request, currentMetrics: null };
      const currentMetrics = await getSellerAuctionMetrics(request.seller._id);
      return {
        ...request,
        currentMetrics,
        currentlyEligible: metricsAreEligible(currentMetrics),
      };
    }));

    res.json({ requests: enriched });
  } catch (error) {
    console.error('Admin auction access list error:', error);
    res.status(500).json({ message: 'Failed to load auction access requests' });
  }
});

// POST /api/admin/auction-access/:id/review - Approve, reject or revoke access
router.post('/auction-access/:id/review', async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid auction access request id' });
    }

    const decision = String(req.body?.decision || '');
    if (!['approve', 'reject', 'revoke'].includes(decision)) {
      return res.status(400).json({ message: 'decision must be approve, reject or revoke' });
    }
    const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
    if ((decision === 'reject' || decision === 'revoke') && !note) {
      return res.status(400).json({ message: `A ${decision === 'reject' ? 'rejection' : 'revocation'} reason is required` });
    }
    if (note.length > 1000) {
      return res.status(400).json({ message: 'Note must be 1000 characters or fewer' });
    }

    const request = await AuctionAccessRequest.findById(req.params.id);
    if (!request) {
      return res.status(404).json({ message: 'Auction access request not found' });
    }

    let status;
    let active;
    if (decision === 'approve') {
      if (request.status !== 'pending') {
        return res.status(409).json({ message: 'Only a pending application can be approved' });
      }
      const metrics = await getSellerAuctionMetrics(request.seller);
      if (!metricsAreEligible(metrics)) {
        return res.status(409).json({
          code: 'AUCTION_ACCESS_NOT_ELIGIBLE',
          message: 'The seller no longer meets the auction access requirements.',
          metrics,
        });
      }
      status = 'approved';
      active = true;
    } else if (decision === 'reject') {
      if (request.status !== 'pending') {
        return res.status(409).json({ message: 'Only a pending application can be rejected' });
      }
      status = 'rejected';
      active = false;
    } else {
      if (request.status !== 'approved') {
        return res.status(409).json({ message: 'Only an approved seller can have auction access revoked' });
      }
      status = 'revoked';
      active = false;
    }

    // Claim the transition atomically. Two admins reviewing the same request
    // must not let a late "reject" overwrite another admin's approval (or the
    // reverse); the status filter makes the second decision a 409.
    const updated = await AuctionAccessRequest.findOneAndUpdate(
      { _id: request._id, status: request.status },
      {
        $set: {
          status,
          active,
          reviewedAt: new Date(),
          reviewedBy: req.user._id,
          decisionNote: note,
        },
      },
      { new: true },
    );
    if (!updated) {
      return res.status(409).json({ message: 'This auction access request was already decided' });
    }

    const notification = decision === 'approve'
      ? 'Your auction access was approved. You can now create auction listings.'
      : decision === 'reject'
        ? `Your auction access application was declined.${note ? ` Reason: ${note}` : ''}`
        : `Your auction access was revoked.${note ? ` Reason: ${note}` : ''}`;
    await User.updateOne(
      { _id: updated.seller },
      { $push: { notifications: { $each: [{ type: 'system', message: notification }], $position: 0 } } },
    );

    res.json({ message: `Auction access ${updated.status}`, request: updated });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ message: 'Another auction access request is already active for this seller' });
    }
    console.error('Admin auction access review error:', error);
    res.status(500).json({ message: 'Failed to review auction access request' });
  }
});

// ============================================================
// DASHBOARD
// ============================================================

// GET /api/admin/dashboard - Platform overview metrics
router.get('/dashboard', async (req, res) => {
  try {
    const [totalUsers, totalListings, totalTransactions, totalReports, commissionRows] = await Promise.all([
      // Anonymized accounts stay in the collection so order history resolves;
      // they are not active users and must not inflate the dashboard.
      User.countDocuments({ deletedAt: null }),
      Listing.countDocuments(),
      Transaction.countDocuments(),
      Report.countDocuments({ status: 'pending' }),
      // Commission is booked in the sale's own currency. Summing the raw
      // numbers treated €9.20 as $9.20 and ¥1,495 as $1,495, so the platform
      // revenue tile was wrong in every non-USD market. Group first, then fold
      // each currency's total into USD (the dashboard's reporting currency).
      Payout.aggregate([
        { $match: { status: 'completed' } },
        {
          $group: {
            _id: { $ifNull: ['$currency', 'USD'] },
            commission: { $sum: '$commissionAmount' },
            payouts: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),
    ]);

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const commissionByCurrency = commissionRows.map((row) => {
      const currency = String(row._id || 'USD').toUpperCase();
      return { currency, commission: round2(row.commission), payouts: row.payouts || 0 };
    });
    const totalCommission = round2(commissionByCurrency.reduce(
      (usd, row) => usd + toUsdAmount(row.commission, row.currency),
      0,
    ));

    const recentTransactions = await Transaction.find()
      .sort({ createdAt: -1 })
      .limit(10)
      .populate('buyer', 'name email')
      .populate('seller', 'name email')
      .populate('listing', 'title price');

    const pendingReports = await Report.find({ status: 'pending' })
      .sort({ createdAt: -1 })
      .limit(20)
      .populate('reporter', 'name email')
      .populate('listing', 'title');

    res.json({
      stats: {
        totalUsers,
        totalListings,
        totalTransactions,
        pendingReports,
        totalCommission,
        totalCommissionCurrency: 'USD',
        commissionByCurrency,
      },
      recentTransactions,
      pendingReports,
    });
  } catch (error) {
    console.error('Admin dashboard error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/admin/orphan-notifications/state - read-only alert state visibility
// Does not run the audit, send email, or mutate any data. Use the CLI
// `notifications:state` when the API is unavailable.
router.get('/orphan-notifications/state', async (req, res) => {
  try {
    const state = await getOrphanAlertState();
    res.json({ readOnly: true, key: getStateKey(), state: state || null });
  } catch (error) {
    console.error('Admin orphan notification state error:', error.message);
    res.status(500).json({ message: 'Failed to read orphan notification alert state' });
  }
});

// ============================================================
// USER MANAGEMENT
// ============================================================

// GET /api/admin/users - List all users with filters
router.get('/users', async (req, res) => {
  try {
    const { asText, asNumber } = require('../utils/validators');
    // Coerce hostile query shapes (?search[$gt]=, ?role[]=x) to scalars:
    // an object reaching $regex throws CastError -> 500, and an object in
    // query.role is a NoSQL operator injection.
    const role = asText(req.query.role);
    const rawSearch = asText(req.query.search);
    const page = Math.max(1, Math.min(asNumber(req.query.page, 1) || 1, 100));
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));
    const query = {};
    if (role) query.role = role;
    if (rawSearch) {
      const search = rawSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
      ];
    }

    const users = await User.find(query)
      .select('-password')
      .sort({ createdAt: -1 })
      .limit(limit)
      .skip((page - 1) * limit);

    const total = await User.countDocuments(query);

    res.json({
      users,
      totalPages: Math.ceil(total / limit),
      currentPage: page,
      total,
    });
  } catch (error) {
    console.error('Admin list users error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/admin/users/:id - Get user details
router.get('/users/:id', async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });

    const [listings, transactions] = await Promise.all([
      Listing.countDocuments({ seller: req.params.id }),
      Transaction.countDocuments({ $or: [{ buyer: req.params.id }, { seller: req.params.id }] }),
    ]);

    res.json({ user, listingCount: listings, transactionCount: transactions });
  } catch (error) {
    console.error('Admin get user error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/admin/users/:id/role - Update user role
router.put('/users/:id/role', async (req, res) => {
  try {
    const { role } = req.body;
    if (!['user', 'admin', 'moderator', 'legal_counsel'].includes(role)) {
      return res.status(400).json({ message: 'Invalid role' });
    }

    // Self-demotion lockout guard: an admin must never be able to strip
    // their own admin access (accidentally or via CSRF), which could leave
    // the platform with zero administrators.
    if (String(req.params.id) === String(req.user._id) && role !== 'admin') {
      return res.status(400).json({ message: 'You cannot demote your own admin account' });
    }

    const targetUser = await User.findById(req.params.id).select('role deletedAt');
    // An anonymized account keeps its row and its old role; writing a new role
    // onto it re-activates a deleted identity in every role-filtered view.
    if (!targetUser || targetUser.deletedAt) return res.status(404).json({ message: 'User not found' });
    // A suspended account is not a role you can edit around: writing `role`
    // alone silently un-suspends it while its listings stay hidden and its
    // strikes stay at 3, so the strike backfill re-suspends it later. The
    // unsuspend endpoint is the only path that restores an account.
    if (targetUser.role === 'suspended') {
      return res.status(409).json({
        message: 'This account is suspended. Unsuspend it before changing its role.',
      });
    }

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { $set: { role } },
      { new: true }
    ).select('-password');

    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ message: `User role updated to ${role}`, user });
  } catch (error) {
    console.error('Admin update role error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/admin/users/:id/suspend - Suspend user (set strikes to 3)
router.post('/users/:id/suspend', async (req, res) => {
  try {
    // Self-suspension revokes the admin's own tokens and hides their account
    // from the panel that could undo it — the same lockout the self-demotion
    // guard above prevents, reached through a different button.
    if (String(req.params.id) === String(req.user._id)) {
      return res.status(400).json({ message: 'You cannot suspend your own admin account' });
    }
    const user = await User.findById(req.params.id);
    if (!user || user.deletedAt) return res.status(404).json({ message: 'User not found' });
    // Suspending a peer administrator is the same platform lockout the
    // self-suspension guard above prevents, reached from the other side of the
    // table: one click disables a second admin and revokes their sessions.
    if (user.role === 'admin') {
      return res.status(409).json({
        message: 'Another administrator cannot be suspended here. Demote the account first.',
      });
    }

    user.stats.strikes = 3; // Suspension threshold
    if (user.role !== 'suspended') user.previousRole = user.role;
    user.role = 'suspended';
    // Revoke every already-issued token and close live sockets. Otherwise a
    // suspended account's existing JWT becomes valid again the moment an
    // admin unsuspends it, and its open socket keeps receiving events now.
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    // A suspended seller must stop taking new orders immediately. Hide only
    // currently active listings and remember which ones we hid, so unsuspend
    // can restore exactly those without resurrecting the seller's drafts.
    await Listing.updateMany(
      { seller: user._id, status: 'active' },
      { $set: { status: 'draft', available: false, suspensionPaused: true } },
    );
    disconnectUser(user._id);

    res.json({ message: 'User suspended', user: { _id: user._id, name: user.name, email: user.email, role: user.role } });
  } catch (error) {
    console.error('Admin suspend user error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/admin/users/:id/unsuspend - Unsuspend user
router.post('/users/:id/unsuspend', async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    // A deleted account is anonymized and must never be made active again;
    // doing so could also restore its old listings via suspensionPaused.
    if (!user || user.deletedAt) return res.status(404).json({ message: 'User not found' });
    // Only a suspended account can be unsuspended. Applying this to an active
    // moderator/legal-counsel account cleared its strikes and rewrote its role
    // to 'user' — a silent demotion from a "restore" button.
    if (user.role !== 'suspended') {
      return res.status(409).json({ message: 'This account is not suspended' });
    }

    user.stats.strikes = 0;
    // Restore the role the account had before suspension, never silently
    // demote a suspended moderator or admin.
    user.role = ['user', 'moderator', 'admin', 'legal_counsel'].includes(user.previousRole)
      ? user.previousRole
      : 'user';
    user.previousRole = '';
    await user.save();
    // Restore only listings hidden by the suspension; leave drafts and sold
    // or out-of-stock listings exactly as they were.
    await Listing.updateMany(
      { seller: user._id, suspensionPaused: true, sold: { $ne: true }, quantity: { $gt: 0 } },
      { $set: { status: 'active', available: true, suspensionPaused: false } },
    );

    res.json({ message: 'User unsuspended', user: { _id: user._id, name: user.name, email: user.email, role: user.role } });
  } catch (error) {
    console.error('Admin unsuspend user error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// SELLER TRUST / PROBATION REVIEW
// ============================================================
// New sellers are auto-flagged when a buyer raises an issue on one of their
// first PROBATION_ORDER_LIMIT orders. Their listings are hidden and selling is
// blocked until an admin makes an explicit decision here.

// GET /api/admin/sellers/risk - sellers awaiting/under trust review
router.get('/sellers/risk', async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';

    const filter = {
      deletedAt: null,
      $or: [
        { 'moderation.requiresAdminReview': true },
        { 'moderation.status': { $in: ['suspicious', 'spam'] } },
      ],
    };
    if (search) {
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$and = [{
        $or: [
          { name: { $regex: safe, $options: 'i' } },
          { email: { $regex: safe, $options: 'i' } },
        ],
      }];
    }

    const [users, total] = await Promise.all([
      User.find(filter)
        .select('name email createdAt stats totalSales moderation shippingAddress')
        .sort({ 'moderation.flaggedAt': -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      User.countDocuments(filter),
    ]);

    const hiddenBySeller = await Listing.aggregate([
      { $match: { seller: { $in: users.map((u) => u._id) }, moderationHidden: true } },
      { $group: { _id: '$seller', count: { $sum: 1 } } },
    ]);
    const hiddenMap = new Map(hiddenBySeller.map((row) => [String(row._id), row.count]));

    res.json({
      sellers: users.map((u) => ({
        _id: u._id,
        name: u.name,
        email: u.email,
        joinedAt: u.createdAt,
        totalSales: u.stats?.totalSales || 0,
        moderation: u.moderation || {},
        hiddenListings: hiddenMap.get(String(u._id)) || 0,
      })),
      total,
      page,
      pages: Math.ceil(total / limit),
      probationOrderLimit: PROBATION_ORDER_LIMIT,
    });
  } catch (error) {
    console.error('Admin seller risk list error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/admin/sellers/:id/review - reinstate or uphold a trust flag
router.post('/sellers/:id/review', async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ message: 'Invalid seller ID' });

    const decision = req.body?.decision;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
    if (!['reinstate', 'uphold'].includes(decision)) {
      return res.status(400).json({ message: 'decision must be reinstate or uphold' });
    }
    // The note is stored on the seller's moderation record and shown to them;
    // an unbounded body was persisted verbatim.
    if (note.length > 1000) {
      return res.status(400).json({ message: 'Note must be 1000 characters or fewer' });
    }

    const user = await User.findById(id);
    if (!user || user.deletedAt) return res.status(404).json({ message: 'Seller not found' });

    const underReview = user.moderation?.requiresAdminReview
      || ['suspicious', 'spam'].includes(user.moderation?.status);
    if (!underReview) {
      return res.status(409).json({ message: 'This seller is not under trust review' });
    }

    if (decision === 'reinstate') {
      // A suspended account must be unsuspended first; otherwise listings
      // would become purchasable while the role still blocks the account.
      if (user.role === 'suspended') {
        return res.status(409).json({ message: 'Unsuspend the account before reinstating its listings' });
      }
      const result = await reinstateSeller(user, req.user._id, note);
      console.log(`[admin] ${req.user.email} reinstated seller ${user._id} (${note || 'no note'})`);
      return res.json({
        message: result.shipFromIncomplete
          ? 'Seller cleared. Listings stay hidden until a valid ship-from address is saved.'
          : `Seller reinstated. ${result.restoredListings} listing(s) restored.`,
        restoredListings: result.restoredListings,
        shipFromIncomplete: Boolean(result.shipFromIncomplete),
        seller: { _id: user._id, name: user.name, email: user.email, moderation: user.moderation },
      });
    }

    const result = await upholdSellerFlag(user, req.user._id, note);
    console.log(`[admin] ${req.user.email} upheld trust flag for seller ${user._id} (${note || 'no note'})`);
    return res.json({
      message: 'Flag upheld. The seller remains hidden and marked as spam.',
      hiddenListings: result.hiddenListings,
      seller: { _id: user._id, name: user.name, email: user.email, moderation: user.moderation },
    });
  } catch (error) {
    console.error('Admin seller review error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// LISTING MANAGEMENT
// ============================================================

// GET /api/admin/listings - List all listings
router.get('/listings', async (req, res) => {
  try {
    const { status } = req.query;
    // `?status[$ne]=x` arrives as an object; copying it into the filter is a
    // NoSQL operator injection. A filter must be a plain string.
    if (status !== undefined && typeof status !== 'string') {
      return res.status(400).json({ message: 'Invalid status filter' });
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));
    const query = {};
    if (status === 'sold') query.sold = true;
    if (status === 'active') {
      // `sold:false` alone also matches drafts, paused and admin-deleted rows:
      // every listing that never sold was reported as if it were on sale.
      query.sold = { $ne: true };
      query.status = 'active';
    } else if (status) {
      query.status = status;
    }

    const listings = await Listing.find(query)
      .populate('seller', 'name email')
      .sort({ createdAt: -1 })
      .limit(Number(limit))
      .skip((Number(page) - 1) * Number(limit));

    const total = await Listing.countDocuments(query);

    res.json({
      listings,
      totalPages: Math.ceil(total / Number(limit)),
      currentPage: Number(page),
      total,
    });
  } catch (error) {
    console.error('Admin list listings error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /api/admin/listings/:id - Remove listing (admin override)
router.delete('/listings/:id', async (req, res) => {
  try {
    const existing = await Listing.findById(req.params.id).select('status adminDeletedAt adminDeletedBy');
    if (!existing) return res.status(404).json({ message: 'Listing not found' });
    // Removal is audited: a second click must not rewrite who removed it and
    // when, which is exactly the evidence a dispute review relies on.
    if (existing.status === 'deleted') {
      return res.json({ message: 'Listing was already removed by admin' });
    }
    // A live auction is a promise to bidders whose card holds are binding. Taking
    // the listing down mid-auction (the seller-facing DELETE already refuses
    // this) leaves a close job that can crown a winner for a removed item.
    const liveAuction = await Auction.findOne({
      listing: existing._id,
      status: { $in: ['active', 'scheduled'] },
    }).select('_id');
    if (liveAuction) {
      return res.status(409).json({
        message: 'This listing has a live auction. Cancel the auction before removing it.',
        code: 'AUCTION_ACTIVE',
      });
    }

    // Soft delete. A hard delete orphaned transactions, payouts, returns,
    // carts, vendor rows, offers and reports that still reference the listing,
    // breaking buyer order history and seller payout views.
    const listing = await Listing.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          status: 'deleted',
          available: false,
          adminDeletedAt: new Date(),
          adminDeletedBy: req.user._id,
        },
      },
      { new: true },
    );
    if (!listing) return res.status(404).json({ message: 'Listing not found' });
    res.json({ message: 'Listing removed by admin' });
  } catch (error) {
    console.error('Admin delete listing error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// REPORT MANAGEMENT
// ============================================================

// GET /api/admin/reports - List all reports
router.get('/reports', async (req, res) => {
  try {
    const { status } = req.query;
    if (status !== undefined && typeof status !== 'string') {
      return res.status(400).json({ message: 'Invalid status filter' });
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));
    const query = {};
    if (status) query.status = status;

    const reports = await Report.find(query)
      .populate('reporter', 'name email')
      .populate('listing', 'title seller')
      .sort({ createdAt: -1 })
      .limit(Number(limit))
      .skip((Number(page) - 1) * Number(limit));

    const total = await Report.countDocuments(query);

    res.json({
      reports,
      totalPages: Math.ceil(total / Number(limit)),
      currentPage: Number(page),
      total,
    });
  } catch (error) {
    console.error('Admin list reports error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/admin/reports/:id/status - Update report status
router.put('/reports/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    if (!['resolved', 'dismissed'].includes(status)) {
      return res.status(400).json({ message: 'Invalid status' });
    }

    const report = await Report.findByIdAndUpdate(
      req.params.id,
      { $set: { status } },
      { new: true }
    );

    if (!report) return res.status(404).json({ message: 'Report not found' });
    res.json({ message: `Report ${status}`, report });
  } catch (error) {
    console.error('Admin update report error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// TRANSACTION MANAGEMENT
// ============================================================

// GET /api/admin/transactions - List all transactions
router.get('/transactions', async (req, res) => {
  try {
    const { status } = req.query;
    if (status !== undefined && typeof status !== 'string') {
      return res.status(400).json({ message: 'Invalid status filter' });
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));
    const query = {};
    if (status) query.status = status;

    const transactions = await Transaction.find(query)
      .populate('buyer', 'name email')
      .populate('seller', 'name email')
      .populate('listing', 'title price')
      .sort({ createdAt: -1 })
      .limit(Number(limit))
      .skip((Number(page) - 1) * Number(limit));

    const total = await Transaction.countDocuments(query);

    res.json({
      transactions,
      totalPages: Math.ceil(total / Number(limit)),
      currentPage: Number(page),
      total,
    });
  } catch (error) {
    console.error('Admin list transactions error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/admin/disputes/:transactionId - Support view of a disputed order.
//
// Deciding a dispute means judging the buyer's photos, and after returns began
// requiring live capture the photos carry proof: the moment the buyer's device
// took each one and whether it came from a capture session or was merely
// attached. Support saw none of that, so this returns the dispute, the return
// behind it and the verified evidence records in one call.
router.get('/disputes/:transactionId', async (req, res) => {
  try {
    if (!isValidObjectId(req.params.transactionId)) {
      return res.status(400).json({ message: 'Invalid transaction ID' });
    }
    const txn = await Transaction.findById(req.params.transactionId)
      .populate('buyer', 'name email')
      .populate('seller', 'name email')
      .populate('listing', 'title');
    if (!txn) return res.status(404).json({ message: 'Transaction not found' });

    const returnRequest = await Return.findOne({ transaction: txn._id })
      .select('status reason description images evidence evidenceIntegrity createdAt')
      .lean();

    const dispute = txn.dispute && (txn.dispute.filedAt || txn.dispute.reason)
      ? {
        reason: txn.dispute.reason || '',
        filedAt: txn.dispute.filedAt || null,
        filedBy: txn.dispute.filedBy || null,
        responseDeadline: txn.dispute.responseDeadline || null,
        resolution: txn.dispute.resolution || '',
        resolvedAt: txn.dispute.resolvedAt || null,
      }
      : null;

    res.json({
      transaction: {
        id: txn._id,
        status: txn.status,
        currency: txn.currency || 'USD',
        amount: txn.paymentBreakdown?.totalPaid || txn.itemPrice || 0,
        createdAt: txn.createdAt,
        buyer: txn.buyer ? { name: txn.buyer.name, email: txn.buyer.email } : null,
        seller: txn.seller ? { name: txn.seller.name, email: txn.seller.email } : null,
        listing: txn.listing ? { title: txn.listing.title } : null,
        dispute,
      },
      return: returnRequest ? {
        id: returnRequest._id,
        status: returnRequest.status,
        reason: returnRequest.reason || '',
        description: returnRequest.description || '',
        createdAt: returnRequest.createdAt,
        images: returnRequest.images || [],
        evidence: (returnRequest.evidence || []).map((item) => ({
          url: item.url || '',
          sha256: item.sha256 || '',
          capturedAt: item.capturedAt || null,
          receivedAt: item.receivedAt || null,
          source: item.source || 'camera',
        })),
        evidenceIntegrity: returnRequest.evidenceIntegrity || {},
      } : null,
    });
  } catch (error) {
    console.error('Admin dispute detail error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/admin/transactions/:id/refund - Force refund (admin)
router.post('/transactions/:id/refund', async (req, res) => {
  // Declared OUTSIDE the try: `let` is block-scoped, so a declaration inside
  // the try block is invisible to the catch. The rollback there must be able
  // to see the claimed transaction, or a failed settlement leaves
  // refundProcessing=true forever and the refund can never be retried.
  let txn;
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid transaction ID' });
    }
    txn = await Transaction.findById(req.params.id);
    if (!txn) return res.status(404).json({ message: 'Transaction not found' });
    // A cancelled/auto-cancelled order has already been fully refunded and
    // had its seller ledger and inventory unwound by the cancellation path.
    // Re-running the admin refund would issue a second Stripe refund and
    // restore stock twice.
    const alreadyUnwound = txn.status === 'refunded'
      || ['cancelled_by_buyer', 'cancelled_by_seller', 'auto_cancelled', 'chargeback_lost', 'chargeback_won'].includes(txn.status)
      || Boolean(txn.cancellation?.cancelledAt || txn.cancellation?.cancelledBy)
      || txn.payout?.status === 'refunded';
    if (alreadyUnwound) return res.status(400).json({ message: 'Transaction is already cancelled or refunded' });

    // Claim the refund atomically before contacting the provider or changing
    // local balances. A duplicate admin click must not issue two refunds or
    // restore inventory twice.
    const claimedTxn = await claimTransaction({
      _id: txn._id,
      flag: 'refundProcessing',
      claimedAt: 'refundClaimedAt',
      extraFilter: { status: { $ne: 'refunded' } },
    });
    if (!claimedTxn) return res.status(400).json({ message: 'Refund is already being processed or has completed' });
    txn = claimedTxn;

    // Issue refund via the provider. A missing/unknown provider reference is
    // a finance reconciliation failure, never permission to perform a local
    // "free refund" that leaves the platform funding the buyer.
    const paymentIntentId = txn.payout?.transactionId || txn.paymentBreakdown?.paymentIntentId || txn.stripePaymentIntentId;
    // Card refund covers only the cash part; the credit part goes back to the
    // buyer's balance exactly once (transaction marker).
    const { splitCreditRefund, restoreTransactionCredit } = require('../utils/accountCredit');
    const creditRefund = splitCreditRefund(txn, Number(txn.paymentBreakdown?.totalPaid || 0));
    try {
      if (!paymentIntentId) throw new Error('Payment provider reference is missing');
      const storedIntent = await findPaymentIntent(paymentIntentId);
      if (!storedIntent) throw new Error('Payment provider reference was not found');
      const pi = await retrievePaymentIntent(paymentIntentId);
      if (pi.status === 'succeeded') {
        // Refund this order line, not the whole funding intent: a batch
        // checkout shares one intent between several sellers, and only this
        // transaction's ledger and inventory are reversed below. Cash only —
        // the credit part is restored to the balance after the save.
        if (creditRefund.cash > 0) {
          await issueRefund(paymentIntentId, creditRefund.cash, txn.currency || 'USD');
        }
      } else if (pi.status === 'requires_capture') {
        await releaseAuthorization(paymentIntentId);
      } else if (!['canceled', 'cancelled', 'refunded'].includes(pi.status)) {
        throw new Error(`Payment provider returned non-settleable status: ${pi.status}`);
      }
    } catch (stripeErr) {
      console.error('Stripe refund error:', stripeErr.message);
      // Do not mark the transaction refunded or claw back seller funds when
      // the provider did not accept the refund. Clear the claim so the admin
      // can safely retry.
      await Transaction.updateOne({ _id: txn._id, refundProcessing: true }, { $set: { refundProcessing: false } });
      return res.status(502).json({ message: 'Refund could not be processed. No ledger changes were made.' });
    }

    // Remove seller earnings atomically so a refund cannot overwrite a
    // concurrent sale/payout balance update.
    // Reverse EXACTLY what the sale credited (earnings + shipping
    // reimbursement) — sellerSaleTotal detects the row's ledger shape.
    for (const share of allocateAcrossVendors(txn, sellerSaleTotal(txn.paymentBreakdown))) {
      if (share.amount > 0) await clawbackSellerEarnings(share.seller, share.amount);
    }

    // Restore the exact quantity sold. Restoring one unit for a bulk
    // transaction strands inventory and leaves quantitySold inconsistent.
    const restoredQuantity = Number.isInteger(txn.quantity) && txn.quantity > 0 ? txn.quantity : 1;
    await reverseBoostFeeOwed(txn.listing, txn.paymentBreakdown?.boostFee || 0);
    await markPayoutRefunded(txn);
    await restoreListingInventory(txn.listing, {
      quantity: restoredQuantity,
      quantitySold: -restoredQuantity,
    });

    txn.status = 'refunded';
    txn.refundProcessing = false;
    // Payout is optional on legacy rows; dereferencing it turned a finished
    // refund into a 500 (with the provider refund already issued).
    if (txn.payout) txn.payout.status = 'refunded';
    else txn.payout = { status: 'refunded' };
    txn.cancellation = {
      cancelledBy: 'admin',
      reason: 'Admin forced refund',
      cancelledAt: new Date(),
      refundAmount: txn.paymentBreakdown?.totalPaid || 0,
    };
    await txn.save();
    await restoreTransactionCredit(txn, { reason: 'admin_refund' });
    await syncOrderFromTransaction(txn, 'refunded', txn.paymentBreakdown?.totalPaid || 0);

    res.json({ message: 'Admin refund processed', transaction: txn });
  } catch (error) {
    // If local settlement failed after the atomic claim, leave the transaction
    // retryable. Provider refunds are idempotent by payment intent in the
    // payment adapter, so an admin retry can finish reconciliation.
    // The filter below is the actual guard ($set only when the claim is still
    // held) and is a no-op once the refund persisted. Do NOT gate on the
    // in-memory flag: the route clears it before the final save(), so a failed
    // save would look "already settled" and the refund could never be retried.
    if (txn) {
      try {
        await Transaction.updateOne({ _id: txn._id, refundProcessing: true }, { $set: { refundProcessing: false } });
      } catch (restoreError) {
        console.error('Admin refund claim rollback failed:', restoreError.message);
      }
    }
    console.error('Admin refund error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// AUTO-SUSPENSION CHECK (for users with 3+ strikes)
// ============================================================

// POST /api/admin/auto-suspend - Check and auto-suspend users with 3+ strikes
router.post('/auto-suspend', async (req, res) => {
  try {
    // Account state is part of the filter, not a detail of the loop body: an
    // anonymized row is not a seller to discipline, and an administrator is a
    // platform lockout rather than a suspension. Privileged accounts need the
    // explicit console decision (which refuses admins too).
    const flaggedUsers = await User.find({
      'stats.strikes': { $gte: 3 },
      role: { $nin: ['suspended', 'admin'] },
      deletedAt: null,
    });
    let suspended = 0;

    for (const user of flaggedUsers) {
      user.previousRole = user.role;
      user.role = 'suspended';
      user.tokenVersion = (user.tokenVersion || 0) + 1;
      user.notifications.unshift({
        type: 'payout',
        message: `Your account has been automatically suspended due to ${user.stats.strikes} strikes. Please contact ${CONTACT_EMAIL}.`,
      });
      await user.save();
      await Listing.updateMany(
        { seller: user._id, status: 'active' },
        { $set: { status: 'draft', available: false, suspensionPaused: true } },
      );
      disconnectUser(user._id);
      suspended++;
    }

    res.json({ message: `Auto-suspension check complete. ${suspended} users suspended.`, suspended });
  } catch (error) {
    console.error('Auto-suspend error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// SETTLEMENT RECONCILIATION
// ============================================================
//
// Orders completed before the new-seller hold was recorded on the transaction
// can leave a seller's earnings stranded in `balance.pending` while the payout
// row claims the money was paid. No code path can decide this from the
// transaction alone, so finance gets an inventory of every affected order with
// the evidence behind each verdict — and the provably-withheld ones can be paid.

// GET /api/admin/settlements/audit - read-only inventory of unaccounted payouts
router.get('/settlements/audit', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 5000);
    const report = await reconcileSettlements({ apply: false, limit });
    // The nightly audit only emails its findings; a deployment with no mail or
    // webhook transport logs and skips. Report the live delivery path with the
    // findings so ops can see the queue in the panel AND know whether the alert
    // that is supposed to reach them is even configured.
    res.json({ ...report, alertDelivery: describeOperationalAlertDelivery() });
  } catch (error) {
    console.error('Settlement audit error:', error.message);
    res.status(500).json({ message: 'Failed to audit settlements' });
  }
});

// POST /api/admin/settlements/reconcile - pay the provably-withheld backlog.
// Paying money is a two-step, deliberate action: `apply` alone is not enough.
router.post('/settlements/reconcile', async (req, res) => {
  try {
    const { apply = false, confirm = false, limit } = req.body || {};
    // "false" is a truthy string: together with confirm:true it passed the
    // guard below AND was coerced to true, releasing held seller money. Only a
    // real boolean may describe whether this call pays.
    if (typeof apply !== 'boolean') {
      return res.status(400).json({
        message: 'apply must be a boolean. Run the audit first and review the findings.',
      });
    }
    if (apply && confirm !== true) {
      return res.status(400).json({
        message: 'Paying held settlements requires apply: true together with confirm: true. Run the audit first and review the findings.',
      });
    }
    const report = await reconcileSettlements({
      apply: Boolean(apply),
      limit: Math.min(Math.max(parseInt(limit, 10) || 500, 1), 5000),
    });
    res.json(report);
  } catch (error) {
    console.error('Settlement reconciliation error:', error.message);
    res.status(500).json({ message: 'Failed to reconcile settlements' });
  }
});

module.exports = router;