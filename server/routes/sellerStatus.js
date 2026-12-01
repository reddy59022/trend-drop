/**
 * GET /api/seller/status — the single source the UI reads.
 *
 * Everything is counted from live rows on every call (orders, hidden listings,
 * verification, moderation), so a chip rendered from this endpoint cannot
 * disagree with the publishing gate or the trust escalation.
 */
const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const User = require('../models/User');
const Listing = require('../models/Listing');
const SellerVerification = require('../models/SellerVerification');
const { buildSellerStatus } = require('../utils/sellerStatus');
const { countSellerOrders } = require('../utils/sellerProbation');

router.get('/status', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('role onboarding shippingAddress moderation');
    if (!user) return res.status(404).json({ message: 'User not found' });

    const [verification, ordersReceived, hiddenListings] = await Promise.all([
      SellerVerification.findOne({ seller: req.user._id }),
      countSellerOrders(req.user._id),
      Listing.countDocuments({ seller: req.user._id, moderationHidden: true }),
    ]);

    // Personalized and time-sensitive: never serve it from a cache.
    res.set('Cache-Control', 'no-store');
    return res.json(buildSellerStatus({ user, verification, ordersReceived, hiddenListings }));
  } catch (error) {
    console.error('Seller status error:', error.message);
    return res.status(500).json({ message: 'Could not load seller status' });
  }
});

module.exports = router;
