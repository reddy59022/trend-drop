/**
 * New-seller probation and buyer-issue escalation.
 *
 * Requirement (enterprise trust & safety):
 *   For a newly joined seller, a buyer issue on any of their first
 *   PROBATION_ORDER_LIMIT (5) orders, OR five distinct buyer issues inside the
 *   first ISSUE_RATE_ORDER_LIMIT (20) orders, must automatically flag the
 *   seller, hide every purchasable listing and block further selling until an
 *   admin reviews the account. Anything beyond that window goes through the
 *   normal dispute/returns process without auto-flagging.
 *
 * "Buyer issue" = a buyer-initiated return request, order dispute, escrow
 * dispute, or card chargeback. Seller-filed disputes never count.
 *
 * The flag is deliberately an admin hold (`requiresAdminReview`), not the
 * ship-from `suspicious` flag: saving a new address must never clear it.
 */
const Transaction = require('../models/Transaction');
const Listing = require('../models/Listing');
const User = require('../models/User');
const { increment } = require('./metrics');
const { hideSellerListings } = require('./sellerModeration');
const { isShipFromComplete } = require('./shipFromAddress');

const PROBATION_ORDER_LIMIT = 5;
// Repeated-issue threshold: five distinct buyer issues across the first
// twenty orders is a pattern, not bad luck, and also puts the closet on hold.
const ISSUE_RATE_ORDER_LIMIT = 20;
const ISSUE_RATE_THRESHOLD = 5;

// Orders that never happened (cancelled before fulfilment) do not extend or
// end a seller's probation.
const NON_ORDER_STATUSES = [
  'cancelled',
  'cancelled_by_buyer',
  'cancelled_by_seller',
  'auto_cancelled',
];

const ISSUE_LABELS = {
  return_requested: 'Return request',
  order_dispute: 'Order dispute',
  escrow_dispute: 'Escrow dispute',
  chargeback: 'Card chargeback',
};

/** How many real orders this seller has received so far. */
const countSellerOrders = (sellerId) => Transaction.countDocuments({
  seller: sellerId,
  status: { $nin: NON_ORDER_STATUSES },
});

/**
 * Position of one order in the seller's order history (1 = first order).
 *
 * Probation is defined by the order, not by when the buyer complains: an issue
 * raised on order #2 still counts after the seller has shipped 20 more orders.
 * Order ids are not a reliable sequence, so compare creation timestamps.
 * Returns null when the order does not belong to this seller.
 */
const orderPosition = async (sellerId, orderId) => {
  if (!orderId) return countSellerOrders(sellerId);
  const order = await Transaction.findById(orderId).select('seller createdAt');
  if (!order || String(order.seller) !== String(sellerId)) return null;
  return Transaction.countDocuments({
    seller: sellerId,
    status: { $nin: NON_ORDER_STATUSES },
    // Timestamp first; ObjectId breaks ties for orders created in the same
    // millisecond (ids are monotonic within the process).
    $or: [
      { createdAt: { $lt: order.createdAt } },
      { createdAt: order.createdAt, _id: { $lte: order._id } },
    ],
  });
};

const isOnProbation = async (sellerId) => (await countSellerOrders(sellerId)) <= PROBATION_ORDER_LIMIT;

const addSellerNotification = (user, message, transactionId) => {
  if (!user) return;
  user.notifications = user.notifications || [];
  user.notifications.unshift({
    type: 'system',
    transaction: transactionId || undefined,
    message,
    read: false,
    createdAt: new Date(),
  });
  // Bound the embedded array so an abused account cannot grow the document
  // indefinitely (the app keeps the newest 200 notifications).
  if (user.notifications.length > 200) user.notifications.length = 200;
};

/**
 * Record a buyer issue and, when the seller is still inside probation, put the
 * whole closet on admin hold.
 *
 * Idempotent per (issueType, order): a retried webhook or a buyer opening both
 * the return and the dispute path cannot produce duplicate evidence or
 * notifications. A seller already on admin hold is left untouched.
 *
 * Never throws into the caller's request path; failures are logged and
 * returned so a buyer's legitimate return/dispute still succeeds even if the
 * trust pipeline has a transient database problem.
 *
 * @returns {Promise<{flagged:boolean, reason:string, orderCount?:number, hiddenListings?:number}>}
 */
const handleBuyerIssue = async ({
  sellerId,
  issueType,
  orderId = null,
  buyerId = null,
  detail = '',
} = {}) => {
  try {
    if (!sellerId || !ISSUE_LABELS[issueType]) {
      return { flagged: false, reason: 'invalid_issue' };
    }

    const user = await User.findById(sellerId).select('moderation notifications shippingAddress deletedAt role');
    if (!user || user.deletedAt) return { flagged: false, reason: 'seller_not_found' };

    // Already escalated (probation hold or spam): record nothing new.
    if (user.moderation?.requiresAdminReview || user.moderation?.status === 'spam') {
      return { flagged: false, reason: 'already_under_review' };
    }

    const orderCount = await orderPosition(sellerId, orderId);
    if (orderCount === null) return { flagged: false, reason: 'order_not_found' };
    if (orderCount > ISSUE_RATE_ORDER_LIMIT) {
      return { flagged: false, reason: 'issue_window_complete', orderCount };
    }

    const evidence = Array.isArray(user.moderation?.issueEvidence) ? user.moderation.issueEvidence : [];
    const sameIssue = orderId && evidence.some((entry) => (
      entry.issueType === issueType && String(entry.orderId) === String(orderId)
    ));
    if (sameIssue) {
      return { flagged: false, reason: 'duplicate_issue', orderCount };
    }

    const label = ISSUE_LABELS[issueType];
    const now = new Date();
    const issueCount = evidence.length + 1;
    const isProbationIssue = orderCount <= PROBATION_ORDER_LIMIT;
    const isRepeatedIssue = issueCount >= ISSUE_RATE_THRESHOLD;

    // Outside the first five orders a single issue is recorded but does not
    // hide the closet. Five issues inside the first twenty orders do.
    if (!isProbationIssue && !isRepeatedIssue) {
      user.moderation = {
        ...(user.moderation?.toObject ? user.moderation.toObject() : (user.moderation || {})),
        issueEvidence: [
          ...evidence,
          {
            issueType,
            orderId: orderId || null,
            buyerId: buyerId || null,
            detail: String(detail || '').slice(0, 300),
            at: now,
          },
        ].slice(-20),
      };
      await user.save();
      return { flagged: false, reason: 'issue_recorded', orderCount, issueCount };
    }

    const flagReason = isProbationIssue ? `buyer_issue_${issueType}` : 'buyer_issue_threshold';
    const reviewIssueType = isProbationIssue ? issueType : 'buyer_issue_threshold';
    const summary = isProbationIssue
      ? `${label} on order ${orderCount} of ${PROBATION_ORDER_LIMIT}`
      : `${issueCount} buyer issues within the first ${ISSUE_RATE_ORDER_LIMIT} orders (latest: ${label} on order ${orderCount})`;

    user.moderation = {
      ...(user.moderation?.toObject ? user.moderation.toObject() : (user.moderation || {})),
      status: 'suspicious',
      reason: flagReason,
      detail: `${summary}: ${String(detail || '').slice(0, 380)}`.slice(0, 500),
      flaggedAt: now,
      flaggedBy: 'system:seller_probation',
      hiddenListingsAt: now,
      autoFlagged: true,
      requiresAdminReview: true,
      clearedAt: null,
      review: {
        state: 'pending',
        issueType: reviewIssueType,
        orderId: orderId || null,
        buyerId: buyerId || null,
        orderNumber: orderCount,
        triggeredAt: now,
        reviewedAt: null,
        reviewedBy: null,
        note: '',
      },
      issueEvidence: [
        ...evidence,
        {
          issueType,
          orderId: orderId || null,
          buyerId: buyerId || null,
          detail: String(detail || '').slice(0, 300),
          at: now,
        },
      ].slice(-20),
    };

    addSellerNotification(
      user,
      isProbationIssue
        ? `Your account is under trust review after a ${label.toLowerCase()} on one of your first ${PROBATION_ORDER_LIMIT} orders. Your listings are hidden from buyers until a TrendDrop reviewer clears the account. Upload identity documents to request reinstatement.`
        : `Your account is under trust review after ${issueCount} buyer issues within your first ${ISSUE_RATE_ORDER_LIMIT} orders. Your listings are hidden until a TrendDrop reviewer clears the account. Upload identity documents to request reinstatement.`,
      orderId,
    );
    await user.save();

    const hiddenListings = await hideSellerListings(user._id);
    increment('trenddrop_seller_probation_flags_total', { issue_type: reviewIssueType });

    console.warn(
      `[trust] Seller ${user._id} auto-flagged (${reviewIssueType}) on order ${orderId || 'n/a'} ` +
      `(order #${orderCount}, ${issueCount} issue(s)); hid ${hiddenListings} listings pending admin review.`,
    );
    return {
      flagged: true,
      reason: isProbationIssue ? 'probation_flagged' : 'threshold_flagged',
      orderCount,
      issueCount,
      hiddenListings,
    };
  } catch (error) {
    console.error('[trust] Buyer-issue escalation failed:', error.message);
    return { flagged: false, reason: 'error' };
  }
};

/**
 * Admin decision: clear the probation hold and restore exactly the listings
 * moderation hid. If the seller still lacks a valid ship-from address, nothing
 * is restored yet: the account is cleared of the trust hold but the ordinary
 * ship-from gate keeps the closet offline.
 */
const reinstateSeller = async (user, adminId, note = '') => {
  if (!user) return { restoredListings: 0, cleared: false };
  const now = new Date();
  user.moderation = {
    ...(user.moderation?.toObject ? user.moderation.toObject() : (user.moderation || {})),
    status: 'clear',
    reason: '',
    detail: '',
    autoFlagged: false,
    requiresAdminReview: false,
    clearedAt: now,
    hiddenListingsAt: null,
    review: {
      ...(user.moderation?.review?.toObject ? user.moderation.review.toObject() : (user.moderation?.review || {})),
      state: 'cleared',
      reviewedAt: now,
      reviewedBy: adminId || null,
      note: String(note || '').slice(0, 500),
    },
  };
  addSellerNotification(
    user,
    'Your account review is complete and your listings have been restored. Thank you for your patience.',
    null,
  );
  await user.save();

  if (!isShipFromComplete(user.shippingAddress)) {
    return { restoredListings: 0, cleared: true, shipFromIncomplete: true };
  }

  const restored = await Listing.updateMany(
    {
      seller: user._id,
      moderationHidden: true,
      sold: { $ne: true },
      quantity: { $gt: 0 },
    },
    { $set: { status: 'active', available: true, moderationHidden: false } },
  );
  return { restoredListings: restored.modifiedCount, cleared: true };
};

/**
 * Admin decision: uphold the trust flag. The account is marked spam and the
 * closet stays hidden. Spam is never auto-cleared.
 */
const upholdSellerFlag = async (user, adminId, note = '') => {
  if (!user) return { hiddenListings: 0, upheld: false };
  const now = new Date();
  user.moderation = {
    ...(user.moderation?.toObject ? user.moderation.toObject() : (user.moderation || {})),
    status: 'spam',
    autoFlagged: true,
    requiresAdminReview: false,
    review: {
      ...(user.moderation?.review?.toObject ? user.moderation.review.toObject() : (user.moderation?.review || {})),
      state: 'upheld',
      reviewedAt: now,
      reviewedBy: adminId || null,
      note: String(note || '').slice(0, 500),
    },
  };
  addSellerNotification(
    user,
    'Your account has been suspended after trust review. Listings stay hidden. Contact support if you believe this is a mistake.',
    null,
  );
  await user.save();
  const hiddenListings = await hideSellerListings(user._id);
  return { hiddenListings, upheld: true };
};

module.exports = {
  PROBATION_ORDER_LIMIT,
  ISSUE_RATE_ORDER_LIMIT,
  ISSUE_RATE_THRESHOLD,
  ISSUE_LABELS,
  NON_ORDER_STATUSES,
  countSellerOrders,
  orderPosition,
  isOnProbation,
  handleBuyerIssue,
  reinstateSeller,
  upholdSellerFlag,
};
