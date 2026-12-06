const Referral = require('../models/Referral');
const User = require('../models/User');
const { convertPriceFloor } = require('../config/currencies');

class ReferralError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const normalizeCode = (code) => (typeof code === 'string' ? code.trim().toUpperCase() : '');

/**
 * Attribute an authenticated account to a referral code and credit that
 * account's signup reward exactly once.
 *
 * Both the public /api/referrals/apply endpoint and email verification use
 * this path. Keeping one implementation means a referral link carried through
 * registration cannot bypass the self-referral, expiry, use-cap, or
 * one-referrer-per-account rules.
 */
async function applyReferralCode({ userId, code }) {
  const normalizedCode = normalizeCode(code);
  if (!normalizedCode) {
    throw new ReferralError(400, 'Referral code is required');
  }

  const referral = await Referral.findOne({ code: normalizedCode });
  if (!referral) {
    throw new ReferralError(404, 'Invalid referral code');
  }
  if (referral.status !== 'active') {
    throw new ReferralError(400, 'Referral code is not active');
  }
  if (referral.expiresAt && referral.expiresAt < new Date()) {
    throw new ReferralError(400, 'Referral code has expired');
  }
  if (referral.maxUses && referral.uses >= referral.maxUses) {
    throw new ReferralError(400, 'Referral code has reached maximum uses');
  }
  if (String(referral.referrer) === String(userId)) {
    throw new ReferralError(400, 'You cannot use your own referral code');
  }

  // A code belongs to an account that is still in good standing. A suspended
  // or deleted account's code kept recruiting new members and paid the invitee
  // bonus out of platform funds, while the referrer could never be paid.
  const referrer = await User.findById(referral.referrer).select('deletedAt role').lean();
  if (!referrer || referrer.deletedAt || referrer.role === 'suspended') {
    throw new ReferralError(400, 'This referral code is no longer available');
  }

  // An account may be attributed to only one referrer. Check both the
  // attribution ledger and the per-code history so a partial historical write
  // can never be reused to pay twice.
  const alreadyLinked = await Referral.exists({
    $or: [{ 'referredUsers.user': userId }, { referred: userId }],
  });
  if (alreadyLinked) {
    throw new ReferralError(400, 'User already used a referral code');
  }

  // This atomic claim is what serializes two simultaneous requests using
  // different codes: exactly one can set referralApplied false -> true.
  const referralUser = await User.findOneAndUpdate(
    { _id: userId, referralApplied: { $ne: true } },
    { $set: { referralApplied: true, referredBy: referral.referrer } },
    { new: true },
  );
  if (!referralUser) {
    throw new ReferralError(400, 'User already used a referral code');
  }

  const usageFilter = {
    _id: referral._id,
    status: 'active',
    'referredUsers.user': { $ne: userId },
  };
  if (referral.expiresAt) usageFilter.expiresAt = { $gt: new Date() };
  if (referral.maxUses !== null && referral.maxUses !== undefined) {
    usageFilter.uses = { $lt: referral.maxUses };
  }

  const appliedReferral = await Referral.findOneAndUpdate(
    usageFilter,
    {
      $set: { referred: userId },
      $inc: { uses: 1 },
      $push: {
        referredUsers: {
          user: userId,
          createdAt: new Date(),
          rewardGiven: false,
        },
      },
    },
    { new: true },
  );
  if (!appliedReferral) {
    // The code expired or hit its use cap after the account attribution was
    // reserved; release it so the user can still apply a valid code.
    await User.updateOne(
      { _id: userId, referralApplied: true, referredBy: referral.referrer },
      { $set: { referralApplied: false, referredBy: null } },
    );
    throw new ReferralError(400, 'User already used a referral code');
  }

  // rewardAmount is a platform amount quoted in USD. Crediting the raw number
  // into a EUR/AUD/INR balance paid €10 for a $10 reward (more than promised),
  // so the reward is converted — truncated, never rounded up — into the
  // invited member's own currency and the credit names that currency.
  const parsedReward = Number(referral.rewardAmount);
  const invitedUser = await User.findById(userId).select('currency').lean();
  const creditCurrency = (invitedUser?.currency || 'USD').toUpperCase();
  const rewardAmount = Number.isFinite(parsedReward) && parsedReward > 0
    ? convertPriceFloor(parsedReward, creditCurrency)
    : 0;
  let creditedUser = null;
  if (rewardAmount > 0) {
    creditedUser = await User.findByIdAndUpdate(
      userId,
      { $inc: { 'balance.available': rewardAmount, 'balance.totalEarned': rewardAmount } },
      { new: true },
    );
    await Referral.updateOne(
      { _id: referral._id, 'referredUsers.user': userId },
      { $set: { 'referredUsers.$.rewardGiven': true } },
    );
  }

  return {
    referral: appliedReferral,
    rewardAmount,
    currency: creditCurrency,
    newBalance: creditedUser?.balance?.available,
  };
}

module.exports = { applyReferralCode, ReferralError, normalizeCode };
