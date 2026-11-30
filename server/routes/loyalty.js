const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const LoyaltyProgram = require('../models/LoyaltyProgram');

// GET /api/loyalty - Get user loyalty status
router.get('/', auth, async (req, res) => {
  try {
    let loyalty = await LoyaltyProgram.findOne({ user: req.user._id });

    if (!loyalty) {
      loyalty = await LoyaltyProgram.create({ user: req.user._id, points: 0, tier: 'Silver' });
    }

    res.json({
      ...loyalty.toObject(),
      currency: req.user.balance?.currency || 'USD',
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch loyalty status' });
  }
});

// POST /api/loyalty/earn - Closed.
//
// The old endpoint trusted a client-declared purchase amount (or a repeatable
// fixed-reason event), so any signed-in account could mint points that
// /redeem converted to a discount. Points are now awarded only by the order
// settlement service, keyed by transaction id.
router.post('/earn', auth, async (req, res) => {
  const { reason } = req.body || {};
  const knownReasons = ['purchase', 'referral', 'anniversary', 'review', 'signup'];
  if (typeof reason !== 'string' || !knownReasons.includes(reason)) {
    return res.status(400).json({ message: 'Invalid or missing earn reason' });
  }
  res.status(410).json({
    message: 'Points are awarded automatically after a completed purchase.',
  });
});

// POST /api/loyalty/redeem - Convert earned points into account credit.
// Points are only ever granted by a completed purchase, so this is a rebate,
// not a mint. The debit is atomic and the credit is applied in cents.
const crypto = require('crypto');
const User = require('../models/User');
const { tierForPoints } = require('../services/loyaltyAwards');
const POINTS_PER_DOLLAR = 100;

router.post('/redeem', auth, async (req, res) => {
  const amount = Number(req.body?.amount);
  if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({ message: 'Invalid redeem amount' });
  }

  const redemptionId = crypto.randomUUID();
  let loyalty;
  try {
    loyalty = await LoyaltyProgram.findOneAndUpdate(
      { user: req.user._id, points: { $gte: amount } },
      {
        $inc: { points: -amount },
        $push: {
          pointsHistory: {
            amount: -amount,
            reason: 'redemption',
            redemptionId,
          },
        },
      },
      { new: true },
    );
  } catch (error) {
    return res.status(500).json({ message: 'Failed to redeem points' });
  }

  if (!loyalty) {
    return res.status(400).json({ message: 'Insufficient points' });
  }

  const credit = Math.round((amount / POINTS_PER_DOLLAR) * 100) / 100;
  try {
    await User.updateOne(
      { _id: req.user._id },
      { $inc: { 'balance.available': credit } },
    );
  } catch (error) {
    // The debit happened first; restore it so a balance write failure cannot
    // silently consume the member's points.
    await LoyaltyProgram.updateOne(
      { user: req.user._id },
      {
        $inc: { points: amount },
        $pull: { pointsHistory: { redemptionId } },
      },
    ).catch(() => {});
    return res.status(500).json({ message: 'Failed to credit your account' });
  }

  const tier = tierForPoints(loyalty.points);
  if (loyalty.tier !== tier) {
    // The credit is already on the account. Tier display is bookkeeping, so a
    // failed tier write must never turn a successful redemption into a 500
    // (which invites the member to retry and spend more points).
    await LoyaltyProgram.updateOne(
      { _id: loyalty._id },
      { $set: { tier } },
    ).catch((error) => console.error('Loyalty tier update failed:', error.message));
  }

  return res.json({
    credit,
    points: loyalty.points,
    tier,
    currency: req.user.balance?.currency || 'USD',
  });
});

// GET /api/loyalty/history - Get points history
router.get('/history', auth, async (req, res) => {
  try {
    const loyalty = await LoyaltyProgram.findOne({ user: req.user._id });
    res.json(loyalty?.pointsHistory || []);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch history' });
  }
});

module.exports = router;
