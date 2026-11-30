/**
 * Whether an account may publish listings.
 *
 * Requirement: a seller must finish onboarding and register the address their
 * items ship from before creating a listing, because TrendDrop buys the label
 * from that origin and never substitutes a platform address.
 *
 * `firstListing` is intentionally not a required step: it is completed by
 * publishing the listing this gate protects, so requiring it would deadlock a
 * new seller. Every other onboarding step is required.
 */
const User = require('../models/User');
const { isShipFromComplete } = require('./shipFromAddress');
const { isUnderReview } = require('./sellerModeration');

const REQUIRED_ONBOARDING_STEPS = ['profileSetup', 'shippingSetup', 'paymentSetup', 'tipsReview'];

const MESSAGES = {
  SELLER_NOT_FOUND: 'Seller account not found.',
  SELLER_UNDER_REVIEW: 'Your account is under review, so listings are paused. Save a valid ship-from address in Settings or contact support.',
  SELLER_SUSPENDED: 'Your account is suspended and cannot publish listings.',
  SHIP_FROM_REQUIRED: 'Add the address your items ship from in Settings before creating a listing. TrendDrop ships from your address, not a platform address.',
  ONBOARDING_INCOMPLETE: 'Finish seller onboarding before creating a listing.',
};

const evaluateSellerReadiness = (user) => {
  const issues = [];
  const push = (code) => issues.push({ code, message: MESSAGES[code] });

  if (!user) {
    return { ready: false, issues: [{ code: 'SELLER_NOT_FOUND', message: MESSAGES.SELLER_NOT_FOUND }], user: null };
  }
  if (isUnderReview(user)) {
    issues.push({
      code: 'SELLER_UNDER_REVIEW',
      message: user.moderation?.requiresAdminReview
        ? 'Your account is under trust review after a buyer issue on an early order. Listings stay hidden until a TrendDrop reviewer clears the account.'
        : MESSAGES.SELLER_UNDER_REVIEW,
    });
  } else if (user.role === 'suspended') {
    push('SELLER_SUSPENDED');
  }

  if (!isShipFromComplete(user.shippingAddress)) push('SHIP_FROM_REQUIRED');

  const steps = user.onboarding?.steps || {};
  const missingSteps = REQUIRED_ONBOARDING_STEPS.filter((step) => !steps[step]?.completed);
  if (missingSteps.length > 0) {
    issues.push({
      code: 'ONBOARDING_INCOMPLETE',
      message: MESSAGES.ONBOARDING_INCOMPLETE,
      missingSteps,
    });
  }

  return { ready: issues.length === 0, issues, user };
};

const loadSellerReadiness = async (userId) => {
  const user = await User.findById(userId).select('shippingAddress moderation onboarding role');
  return evaluateSellerReadiness(user);
};

const sendSellerNotReady = (res, readiness) => {
  const first = readiness.issues[0];
  const blocked = ['SELLER_UNDER_REVIEW', 'SELLER_SUSPENDED', 'SELLER_NOT_FOUND'].includes(first.code);
  return res.status(blocked ? 403 : 428).json({
    code: first.code,
    message: first.message,
    issues: readiness.issues,
  });
};

/** Express middleware: block creating or republishing listings. */
const requireSellerReady = async (req, res, next) => {
  try {
    const readiness = await loadSellerReadiness(req.user._id);
    if (!readiness.ready) {
      return sendSellerNotReady(res, readiness);
    }
    req.sellerReadiness = readiness;
    return next();
  } catch (error) {
    console.error('Seller readiness check failed:', error.message);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** Express middleware: block any listing mutation while the account is flagged. */
const blockFlaggedSeller = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id).select('moderation role');
    const readiness = evaluateSellerReadiness(user);
    const blocking = readiness.issues.find((issue) => ['SELLER_UNDER_REVIEW', 'SELLER_SUSPENDED'].includes(issue.code));
    if (blocking) return sendSellerNotReady(res, { issues: [blocking] });
    return next();
  } catch (error) {
    console.error('Seller moderation check failed:', error.message);
    return res.status(500).json({ message: 'Server error' });
  }
};

const markFirstListingComplete = async (userId) => {
  try {
    await User.updateOne(
      { _id: userId, 'onboarding.steps.firstListing.completed': { $ne: true } },
      {
        $set: {
          'onboarding.steps.firstListing.completed': true,
          'onboarding.steps.firstListing.completedAt': new Date(),
        },
      },
    );
  } catch (error) {
    console.error('Could not record first listing onboarding step:', error.message);
  }
};

module.exports = {
  REQUIRED_ONBOARDING_STEPS,
  evaluateSellerReadiness,
  loadSellerReadiness,
  sendSellerNotReady,
  requireSellerReady,
  blockFlaggedSeller,
  markFirstListingComplete,
};
