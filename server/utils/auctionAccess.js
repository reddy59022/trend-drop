/**
 * Seller auction access rules.
 *
 * Auctions are a higher-risk selling format: bids are binding card holds and
 * the platform charges the winner automatically. A seller therefore has to
 * prove a track record before applying:
 *
 *   - at least 25 completed orders
 *   - fewer than 5 orders with a buyer issue
 *
 * The seller's application does not grant access. Only an admin approval does.
 * Metrics are always read from authoritative transaction and return records;
 * a client cannot send its own counts.
 */
const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const Return = require('../models/Return');
const AuctionAccessRequest = require('../models/AuctionAccessRequest');

const REQUIRED_COMPLETED_ORDERS = 25;
const MAX_ISSUE_ORDERS = 5;

// A transaction is a completed sale only after the order lifecycle finished it
// (delivery, return window and payout checks passed). Delivered but not yet
// completed orders are not counted as a successful finished order.
const COMPLETED_SALE_STATUSES = ['completed'];

// Buyer issues that make an order count against the seller. Cancellations are
// deliberately excluded: they are not a buyer-quality signal about the item.
const ISSUE_SALE_STATUSES = [
  'disputed',
  'dispute_resolved',
  'return_requested',
  'return_accepted',
  'return_rejected',
  'return_in_transit',
  'return_delivered',
  'returned',
  'chargeback_open',
  'chargeback_won',
  'chargeback_lost',
];

const asObjectId = (value) => (
  value instanceof mongoose.Types.ObjectId ? value : new mongoose.Types.ObjectId(String(value))
);

/**
 * Read the seller's authoritative auction-access metrics.
 *
 * Issue orders are distinct orders, not issue events: a return plus an internal
 * dispute on the same order counts once. Returns are included even when their
 * transaction status has not been updated yet.
 */
const getSellerAuctionMetrics = async (sellerId) => {
  const seller = asObjectId(sellerId);

  const [completedOrders, returnTransactions, issueStatusTransactions, disputedTransactions] = await Promise.all([
    Transaction.countDocuments({ seller, status: { $in: COMPLETED_SALE_STATUSES } }),
    Return.distinct('transaction', { seller }),
    Transaction.distinct('_id', { seller, status: { $in: ISSUE_SALE_STATUSES } }),
    Transaction.find({
      seller,
      $or: [
        { 'dispute.filedAt': { $exists: true, $ne: null }, 'dispute.filedBy': { $ne: seller } },
        { 'disputeInfo.openedAt': { $exists: true, $ne: null } },
      ],
    }).distinct('_id'),
  ]);

  const issueOrders = new Set(
    [...returnTransactions, ...issueStatusTransactions, ...disputedTransactions].map((id) => String(id)),
  );

  return {
    completedOrders,
    issueOrders: issueOrders.size,
    requiredCompletedOrders: REQUIRED_COMPLETED_ORDERS,
    maxIssueOrders: MAX_ISSUE_ORDERS,
  };
};

const metricsAreEligible = (metrics) => (
  metrics.completedOrders >= REQUIRED_COMPLETED_ORDERS
  && metrics.issueOrders < MAX_ISSUE_ORDERS
);

const serializeApplication = (request) => {
  if (!request) return null;
  const source = request.toObject ? request.toObject() : request;
  return {
    _id: source._id,
    status: source.status,
    completedOrders: source.completedOrders,
    issueOrders: source.issueOrders,
    appliedAt: source.appliedAt,
    reviewedAt: source.reviewedAt,
    decisionNote: source.decisionNote || '',
  };
};

/**
 * Build the seller-facing access state.
 *
 * `status` values:
 *   not_eligible / eligible — no live request, based on current metrics
 *   pending                — waiting for an admin
 *   approved               — auctions enabled
 *   rejected               — an admin declined; an eligible seller can reapply
 *   revoked                — access removed; reapplication is blocked
 */
const getSellerAuctionAccess = async (sellerId, providedMetrics) => {
  const seller = asObjectId(sellerId);
  const [metrics, latest] = await Promise.all([
    providedMetrics || getSellerAuctionMetrics(seller),
    AuctionAccessRequest.findOne({ seller }).sort({ createdAt: -1 }),
  ]);

  const eligible = metricsAreEligible(metrics);
  let status = eligible ? 'eligible' : 'not_eligible';

  if (latest) {
    if (latest.status === 'pending' || latest.status === 'approved' || latest.status === 'revoked') {
      status = latest.status;
    } else if (latest.status === 'rejected') {
      status = 'rejected';
    }
  }

  const canApply = (status === 'eligible' || status === 'rejected') && eligible;
  const canCreateAuction = status === 'approved';

  return {
    status,
    canApply,
    canCreateAuction,
    eligible,
    metrics,
    application: serializeApplication(latest),
  };
};

const sendAuctionAccessRequired = (res, access) => res.status(403).json({
  code: 'AUCTION_ACCESS_REQUIRED',
  message: 'Auction access is disabled. Apply after 25 completed orders with fewer than 5 issue orders, then wait for admin approval.',
  access,
});

/** Express middleware: only an admin-approved seller may create an auction. */
const requireAuctionAccess = async (req, res, next) => {
  try {
    const approved = await AuctionAccessRequest.findOne({
      seller: req.user._id,
      status: 'approved',
      active: true,
    }).select('_id');
    if (!approved) {
      const access = await getSellerAuctionAccess(req.user._id);
      return sendAuctionAccessRequired(res, access);
    }
    req.auctionAccess = approved;
    return next();
  } catch (error) {
    console.error('Auction access check failed:', error.message);
    return res.status(500).json({ message: 'Could not verify auction access' });
  }
};

module.exports = {
  REQUIRED_COMPLETED_ORDERS,
  MAX_ISSUE_ORDERS,
  COMPLETED_SALE_STATUSES,
  ISSUE_SALE_STATUSES,
  getSellerAuctionMetrics,
  metricsAreEligible,
  getSellerAuctionAccess,
  requireAuctionAccess,
  serializeApplication,
  sendAuctionAccessRequired,
};
