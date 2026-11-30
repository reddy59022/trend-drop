/**
 * Seller integrity enforcement for ship-from addresses.
 *
 * A seller's ship-from address is the origin of every label the platform buys,
 * so it is a trust signal, not a cosmetic profile field. When it goes bad the
 * whole closet becomes unsafe to buy from:
 *
 *   - an invalid address update flags the account `suspicious` (repeat
 *     offenders escalate to `spam`) and hides every live listing;
 *   - a missing address discovered at fulfilment pauses that seller's closet
 *     the same way, so buyers cannot keep hitting an unpurchasable item;
 *   - saving a valid address again clears the flag and restores exactly the
 *     listings moderation hid (never the seller's own drafts, sold rows or
 *     out-of-stock rows).
 */
const Listing = require('../models/Listing');

const REVIEW_STATUSES = ['suspicious', 'spam'];
const INVALID_ADDRESS_REASON = 'invalid_ship_from_address';
const MISSING_ADDRESS_REASON = 'missing_ship_from_address';
const SPAM_THRESHOLD = 3;

const isUnderReview = (user) => REVIEW_STATUSES.includes(user?.moderation?.status);

const hideSellerListings = async (sellerId) => {
  const result = await Listing.updateMany(
    { seller: sellerId, status: 'active' },
    { $set: { status: 'draft', available: false, moderationHidden: true } },
  );
  return result.modifiedCount;
};

/**
 * Flag a seller and take their closet offline.
 * @param {object} user mongoose user document
 * @param {{ reason?: string, detail?: string }} options
 * @returns {Promise<{ status: string, hiddenListings: number }>}
 */
const flagSellerForShipFrom = async (user, { reason = INVALID_ADDRESS_REASON, detail = '' } = {}) => {
  if (!user) return { status: 'clear', hiddenListings: 0 };
  // A probation/admin-review hold outranks ship-from automation. Hiding the
  // closet again is fine, but the hold must not be relabelled as a ship-from
  // issue, because a later valid address would then clear an admin hold.
  if (user.moderation?.requiresAdminReview) {
    await hideSellerListings(user._id);
    return { status: user.moderation.status, hiddenListings: 0, adminReviewHold: true };
  }
  // Only an invalid address the seller themselves submitted counts toward the
  // spam threshold. A missing address discovered at checkout must not escalate
  // because a buyer retried three times.
  const isInvalidAttempt = reason === INVALID_ADDRESS_REASON;
  const previousAttempts = Number(user.moderation?.invalidShipFromAttempts || 0);
  const attempts = isInvalidAttempt ? previousAttempts + 1 : previousAttempts;
  // Never downgrade an account already escalated for manual review.
  const alreadySpam = user.moderation?.status === 'spam';
  const status = alreadySpam || (isInvalidAttempt && attempts >= SPAM_THRESHOLD) ? 'spam' : 'suspicious';

  user.moderation = {
    ...(user.moderation?.toObject ? user.moderation.toObject() : (user.moderation || {})),
    status,
    reason,
    detail: String(detail || '').slice(0, 500),
    flaggedAt: new Date(),
    flaggedBy: 'system:ship_from_address',
    invalidShipFromAttempts: attempts,
    hiddenListingsAt: new Date(),
  };
  await user.save();

  const hiddenListings = await hideSellerListings(user._id);
  return { status, hiddenListings };
};

/**
 * Clear a ship-from flag after the seller saves a valid address.
 * Spam is escalated for manual review and is never cleared automatically;
 * repeated failures still restore nothing on their own.
 */
const clearShipFromFlag = async (user) => {
  // Only the seller's own ship-from flag is auto-clearable. An admin review
  // hold (buyer issue on an early order) stays until an admin decides.
  if (user.moderation?.requiresAdminReview) return { restoredListings: 0, cleared: false, adminReviewHold: true };
  if (user.moderation?.status !== 'suspicious') return { restoredListings: 0, cleared: false };
  if (![INVALID_ADDRESS_REASON, MISSING_ADDRESS_REASON].includes(user.moderation?.reason)) {
    return { restoredListings: 0, cleared: false };
  }

  user.moderation.status = 'clear';
  user.moderation.reason = '';
  user.moderation.detail = '';
  user.moderation.clearedAt = new Date();
  user.moderation.invalidShipFromAttempts = 0;
  await user.save();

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

module.exports = {
  REVIEW_STATUSES,
  INVALID_ADDRESS_REASON,
  MISSING_ADDRESS_REASON,
  SPAM_THRESHOLD,
  isUnderReview,
  hideSellerListings,
  flagSellerForShipFrom,
  clearShipFromFlag,
};
