const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const Referral = require('../models/Referral');
const User = require('../models/User');
const { applyReferralCode, ReferralError } = require('../services/referrals');
const { convertPriceFloor } = require('../config/currencies');

// ===================== REFERRAL PROGRAM =====================
// Track referrals with unique codes and reward both parties

// GET /api/referrals/settings - Get referral program settings (public)
router.get('/settings', (req, res) => {
  res.json({
    enabled: true,
    rewardAmount: 10, // USD
    currency: 'USD',
    maxUsesPerCode: null, // Unlimited
    expiresInDays: 30, // Referral codes expire after 30 days
  });
});

// POST /api/referrals/generate - Generate a new referral code
router.post('/generate', auth, async (req, res) => {
  try {
    // Expire stale codes before looking for a reusable one, otherwise an
    // expired active record is returned forever and no fresh code is issued.
    await Referral.updateMany(
      { referrer: req.user._id, status: 'active', expiresAt: { $ne: null, $lt: new Date() } },
      { $set: { status: 'expired' } },
    );

    // Check if user already has an active referral code
    const existing = await Referral.findOne({ referrer: req.user._id, status: 'active' });

    if (existing) {
      return res.json({ referral: existing });
    }

    const code = await Referral.generateCode(req.user._id);

    const referral = await Referral.create({
      referrer: req.user._id,
      code,
      uses: 0,
      maxUses: null,
      rewardAmount: 10,
      currency: 'USD',
      status: 'active',
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
    });

    res.status(201).json({ referral });
  } catch (error) {
    console.error('Generate referral error:', error);
    res.status(500).json({ message: 'Failed to generate referral code' });
  }
});

// POST /api/referrals/apply - Apply a referral code to the signed-in account.
// Authentication is required: the old public route accepted any userId, so an
// attacker could attach arbitrary victims to their code and claim a cash
// reward for people who never used it.
router.post('/apply', auth, async (req, res) => {
  try {
    const { code, userId } = req.body || {};

    if (userId !== undefined && userId !== null && String(userId) !== String(req.user._id)) {
      return res.status(403).json({ message: 'You can only apply a referral code to your own account' });
    }

    const result = await applyReferralCode({ userId: req.user._id, code });
    res.json({
      valid: true,
      rewardAmount: result.rewardAmount,
      currency: result.currency,
      newBalance: result.newBalance,
    });
  } catch (error) {
    if (error instanceof ReferralError) {
      return res.status(error.status).json({ message: error.message });
    }
    console.error('Apply referral error:', error);
    res.status(500).json({ message: 'Failed to apply referral code' });
  }
});

// GET /api/referrals/my - Get user's referral stats (authenticated)
router.get('/my', auth, async (req, res) => {
  try {
    // Prefer the code the user can actually share right now. Reading the first
    // document let an older expired code shadow the active one.
    const referral = await Referral.findOne({ referrer: req.user._id, status: 'active' })
      || await Referral.findOne({ referrer: req.user._id }).sort({ createdAt: -1 });

    const stats = {
      code: referral?.code || null,
      uses: referral?.uses || 0,
      rewardClaimed: referral?.rewardClaimed || false,
      referredUsers: referral?.referredUsers?.length || 0,
      rewardAmount: referral?.rewardAmount || 10,
      status: referral?.status || 'none',
    };

    res.json({ stats });
  } catch (error) {
    console.error('Get referral stats error:', error);
    res.status(500).json({ message: 'Failed to get referral stats' });
  }
});

// POST /api/referrals/claim - Claim referral reward
router.post('/claim', auth, async (req, res) => {
  try {
    // A code expiring must not forfeit rewards already earned with it. Look
    // for the active code first, then fall back to a code that has referred
    // users even if its share link has expired.
    let existing = await Referral.findOne({ referrer: req.user._id, status: 'active' });
    if (!existing) {
      existing = await Referral.findOne({
        referrer: req.user._id,
        $or: [{ 'referredUsers.0': { $exists: true } }, { referred: { $ne: null } }],
      }).sort({ createdAt: -1 });
    }
    if (!existing) {
      return res.status(404).json({ message: 'No active referral found' });
    }
    if (existing.rewardClaimed) {
      return res.status(400).json({ message: 'Referral reward already claimed' });
    }

    // A freshly generated code has zero successful referrals. Paying then
    // would let every user mint the referral bonus without referring anyone.
    const candidateUserIds = existing.referredUsers?.length
      ? existing.referredUsers.map((entry) => entry.user)
      : (existing.referred ? [existing.referred] : []);
    // Never pay for a deleted or suspended account. Otherwise a referrer can
    // create an account, apply their own code, delete the account, and still
    // collect a cash reward for the empty shell.
    const eligibleUsers = candidateUserIds.length
      ? await User.find({
          _id: { $in: candidateUserIds },
          deletedAt: null,
          role: { $ne: 'suspended' },
          emailVerified: true,
        }).select('_id').lean()
      : [];
    if (eligibleUsers.length === 0) {
      return res.status(400).json({ message: 'No completed referrals to claim' });
    }

    // Atomic single-claim: flip rewardClaimed false->true ONLY if still
    // false. Check-then-save raced under concurrency (both 200, double
    // credit); this serializes claims in the DB so exactly one wins.
    const referral = await Referral.findOneAndUpdate(
      { _id: existing._id, rewardClaimed: { $ne: true } },
      { $set: { rewardClaimed: true } },
      { new: true }
    );

    if (!referral) {
      return res.status(400).json({ message: 'Referral reward already claimed' });
    }

    // Credit once for every eligible referred user. The UI and referral policy
    // expose rewardAmount per successful referral, so paying only one amount
    // would silently shortchange referrers with multiple conversions.
    // The policy reward is USD; the balance it is paid into is local money.
    // Paying the USD number as euros overpaid every non-US referrer.
    const referrer = await User.findById(req.user._id).select('currency').lean();
    const creditCurrency = (referrer?.currency || 'USD').toUpperCase();
    const eligibleIds = new Set(eligibleUsers.map((user) => String(user._id)));
    const rewardPerUser = convertPriceFloor(referral.rewardAmount, creditCurrency);
    const rewardTotal = Math.round(rewardPerUser * eligibleUsers.length * 100) / 100;
    let user;
    try {
      user = await User.findByIdAndUpdate(
        req.user._id,
        { $inc: { 'balance.available': rewardTotal, 'balance.totalEarned': rewardTotal } },
        { new: true }
      );
    } catch (creditError) {
      // The claim was flipped to true before the money moved. A failed credit
      // would otherwise burn the reward permanently (the retry answers "already
      // claimed"), so the claim is released and the referrer can try again.
      await Referral.updateOne(
        { _id: referral._id },
        { $set: { rewardClaimed: false } },
      ).catch(() => {});
      throw creditError;
    }

    // Mark all referred users as having received reward
    if (referral.referredUsers && referral.referredUsers.length > 0) {
      for (const referredUser of referral.referredUsers) {
        if (!referredUser.rewardGiven && eligibleIds.has(String(referredUser.user))) {
          referredUser.rewardGiven = true;
        }
      }
      await referral.save();
    }

    res.json({
      message: `Reward of ${rewardTotal} ${creditCurrency} claimed successfully`,
      currency: creditCurrency,
      newBalance: user.balance.available,
    });
  } catch (error) {
    console.error('Claim referral error:', error);
    res.status(500).json({ message: 'Failed to claim referral reward' });
  }
});

// GET /api/referrals/:code - Validate a referral code (public)
router.get('/:code', async (req, res) => {
  try {
    // Apply normalises the code (trim + uppercase); validating it did not, so a
    // share link copied with a stray space failed here while /apply accepted it.
    const requestedCode = String(req.params.code || '').trim().toUpperCase();
    if (!requestedCode) {
      return res.status(404).json({ valid: false, message: 'Invalid referral code' });
    }
    const referral = await Referral.findOne({ code: requestedCode });

    if (!referral) {
      return res.status(404).json({ valid: false, message: 'Invalid referral code' });
    }

    if (referral.status !== 'active') {
      return res.status(400).json({ valid: false, message: 'Referral code not active' });
    }

    // Expiry must be honored here too (parity with POST /apply): without
    // this an expired code still validated as usable.
    if (referral.expiresAt && referral.expiresAt < new Date()) {
      return res.status(400).json({ valid: false, message: 'Referral code has expired' });
    }

    res.json({
      valid: true,
      rewardAmount: referral.rewardAmount,
      currency: referral.currency,
    });
  } catch (error) {
    console.error('Validate referral error:', error);
    res.status(500).json({ message: 'Failed to validate referral code' });
  }
});

module.exports = router;