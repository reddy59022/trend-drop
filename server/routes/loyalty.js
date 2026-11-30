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

    res.json(loyalty);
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

// POST /api/loyalty/redeem - Closed until points can be applied atomically to
// a checkout total. Returning a discount here without debiting the order used
// to hand out value that no payment ever collected.
router.post('/redeem', auth, async (req, res) => {
  const amount = Number(req.body?.amount);
  if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({ message: 'Invalid redeem amount' });
  }
  res.status(410).json({
    message: 'Point redemption is not available yet. Points remain on your account.',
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
