const express = require('express');
const router = express.Router();
const ShopBoost = require('../models/ShopBoost');
const Listing = require('../models/Listing');
const { auth } = require('../middleware/auth');
const {
  SHOP_BOOST_DURATION_DAYS,
  SHOP_BOOST_PRIORITY_SCORE,
  applyShopBoostToSeller,
  removeShopBoostFromSeller,
  boostShopConfig,
} = require('../services/shopBoostService');

const DEFAULT_DURATION_MS = SHOP_BOOST_DURATION_DAYS * 24 * 60 * 60 * 1000;

// POST /api/shop-boost - Activate "boost whole shop" for the current seller.
router.post('/', auth, async (req, res) => {
  try {
    // Validate the purchased period instead of silently rewriting it: `7.5` was
    // stored verbatim (a fractional paid period) and a non-numeric value bought
    // the default period the seller never asked for.
    const { durationDays } = req.body || {};
    let days = SHOP_BOOST_DURATION_DAYS;
    if (durationDays !== undefined && durationDays !== null && durationDays !== '') {
      const parsed = Number(durationDays);
      if (!Number.isInteger(parsed) || parsed < 7 || parsed > 90) {
        return res.status(400).json({
          message: 'durationDays must be a whole number between 7 and 90',
        });
      }
      days = parsed;
    }

    // Renewing a live shop boost must ADD to the time already paid for.
    // Resetting endDate to now+days destroyed the unused remainder, so a
    // seller who renewed a day early silently lost those days.
    const existing = await ShopBoost.findOne({ seller: req.user._id });
    const now = Date.now();
    const currentEnd = existing?.active && existing.endDate
      ? new Date(existing.endDate).getTime()
      : 0;
    const base = currentEnd > now ? currentEnd : now;

    // Upsert instead of find-then-create: two concurrent activations raced on
    // the unique seller index and the loser answered E11000 as a 500.
    const shopBoost = await ShopBoost.findOneAndUpdate(
      { seller: req.user._id },
      {
        $set: {
          active: true,
          tier: boostShopConfig.tier,
          startDate: currentEnd > now && existing.startDate ? existing.startDate : new Date(),
          endDate: new Date(base + days * 24 * 60 * 60 * 1000),
          durationDays: days,
          feePercent: boostShopConfig.feePercent,
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );

    // Materialize onto every active listing right away, and make the paid
    // period reach the listings: the old call used the fixed 30-day default, so
    // a 90-day purchase stopped surfacing boosted items on day 30.
    await applyShopBoostToSeller(
      req.user._id,
      SHOP_BOOST_PRIORITY_SCORE,
      new Date(base + days * 24 * 60 * 60 * 1000),
    );

    const boosted = await Listing.countDocuments({
      seller: req.user._id,
      available: true,
      sold: false,
      'boost.active': true,
    });

    res.json({ message: 'Shop boost enabled — every listing is boosted.', shopBoost, boostedListings: boosted });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PATCH /api/shop-boost/deactivate - Turn off the shop boost.
router.patch('/deactivate', auth, async (req, res) => {
  try {
    // Upsert: concurrent first deactivations raced the unique seller index.
    const shopBoost = await ShopBoost.findOneAndUpdate(
      { seller: req.user._id },
      { $setOnInsert: { active: false } },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );

    if (!shopBoost.active) {
      return res.json({ message: 'Shop boost is already disabled.', shopBoost });
    }

    shopBoost.active = false;
    await shopBoost.save();
    await removeShopBoostFromSeller(req.user._id);

    res.json({ message: 'Shop boost disabled. Listings restored to normal.', shopBoost });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/shop-boost - Current seller's shop boost status.
router.get('/', auth, async (req, res) => {
  try {
    // Upsert instead of findOne-then-create: two concurrent first reads both
    // saw no row and the loser hit the unique seller index (E11000 -> 500).
    const shopBoost = await ShopBoost.findOneAndUpdate(
      { seller: req.user._id },
      { $setOnInsert: { active: false } },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );

    // Count boosted listings (same logic as POST endpoint) so the frontend
    // can display the count on page reload.
    const boosted = shopBoost.active
      ? await Listing.countDocuments({
          seller: req.user._id,
          available: true,
          sold: false,
          'boost.active': true,
        })
      : 0;

    res.json({ shopBoost, boostedListings: boosted });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/shop-boost/status/:sellerId - Public status for a seller's shop.
router.get('/status/:sellerId', async (req, res) => {
  try {
    const shopBoost = await ShopBoost.findOne({
      seller: req.params.sellerId,
      active: true,
      endDate: { $gt: new Date() },
    });
    res.json({ active: Boolean(shopBoost), tier: shopBoost ? shopBoost.tier : null, seller: req.params.sellerId });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;