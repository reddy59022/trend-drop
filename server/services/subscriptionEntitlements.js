const Subscription = require('../models/Subscription');

// Paid plans reduce the platform fee on a seller's sales. These are server-side
// entitlements: the browser can never submit its own rate.
const PLATFORM_FEE_PERCENT = {
  free: 8,
  basic: 6,
  pro: 5,
  enterprise: 4,
};

const FREE_PLATFORM_FEE_PERCENT = PLATFORM_FEE_PERCENT.free;

/**
 * The platform fee percentage for a seller's current, paid-for period.
 * A subscription row without a settled payment or a future endDate is not an
 * entitlement; expired rows fall back to the free rate.
 */
async function sellerPlatformFeePercent(sellerId) {
  if (!sellerId) return FREE_PLATFORM_FEE_PERCENT;
  // A plan cancelled at period end is still paid through its endDate (Stripe
  // semantics): dropping it to the free rate the moment it is cancelled takes
  // back a period the seller already paid for. Only rows whose paid period has
  // actually run out fall back to free.
  const subscription = await Subscription.findOne({
    seller: sellerId,
    status: { $in: ['active', 'cancelled'] },
  })
    .sort({ endDate: -1, updatedAt: -1 })
    .lean();

  if (!subscription || subscription.tier === 'free' || !subscription.paymentIntentId) {
    return FREE_PLATFORM_FEE_PERCENT;
  }
  if (!subscription.endDate || new Date(subscription.endDate).getTime() <= Date.now()) {
    return FREE_PLATFORM_FEE_PERCENT;
  }
  return PLATFORM_FEE_PERCENT[subscription.tier] ?? FREE_PLATFORM_FEE_PERCENT;
}

module.exports = {
  PLATFORM_FEE_PERCENT,
  FREE_PLATFORM_FEE_PERCENT,
  sellerPlatformFeePercent,
};
