const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const { currencies } = require('../config/currencies');
const { sellerPlatformFeePercent } = require('../services/subscriptionEntitlements');

// Analytics aggregates are reported in USD so a JPY/EUR sale cannot be
// mistaken for the same numeric amount of dollars. Rates are quoted per USD.
const toUsdCents = (amount, currency = 'USD') => {
  const value = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;
  // `currencies` is keyed by upper-case ISO code. A row written as 'eur' used
  // to miss the lookup and be valued at rate 1, reporting a 108.70 EUR sale as
  // 108.70 USD (8.7% too much).
  const key = String(currency || 'USD').toUpperCase();
  const rate = Number(currencies[key]?.rate) || 1;
  return Math.round((value / rate) * 100);
};
const fromUsdCents = (cents) => Math.round(cents) / 100;

// Only settled sales are revenue. Returns, disputes, chargebacks, and every
// cancellation state are excluded so a seller cannot report money that was
// later unwound or is still at risk.
const NON_REVENUE_STATUSES = [
  'cancelled',
  'cancelled_by_buyer',
  'cancelled_by_seller',
  'auto_cancelled',
  'refunded',
  'returned',
  'disputed',
  'chargeback_open',
  'chargeback_lost',
];

// GET /api/analytics/dashboard - Get seller analytics dashboard
router.get('/dashboard', auth, async (req, res) => {
  try {
    // Get transaction stats
    const transactions = await Transaction.find({ seller: req.user._id, status: { $nin: NON_REVENUE_STATUSES } });
    
    // Get listing stats. A soft-deleted listing (written when the seller's
    // account is closed) is no longer inventory: counting it inflated the
    // catalogue size and the active/sold split forever.
    const listings = await Listing.find({ seller: req.user._id, status: { $ne: 'deleted' } });
    const activeListings = listings.filter(l => l.status === 'active').length;
    const soldListings = listings.filter(l => l.status === 'sold').length;
    
    // Calculate revenue
    // `totalRevenue` is seller net earnings. It is already net of the
    // platform fee, so applying the fee a second time would under-report the
    // seller and misstate platform economics.
    const totalRevenue = fromUsdCents(transactions.reduce(
      (cents, t) => cents + toUsdCents(t.paymentBreakdown?.sellerEarnings ?? t.amount ?? 0, t.currency),
      0
    ));
    const platformRevenue = fromUsdCents(transactions.reduce(
      (cents, t) => cents + toUsdCents(t.paymentBreakdown?.platformFee ?? 0, t.currency),
      0
    ));

    // Checkout charges the platform's plan fee for every seller. Reporting a
    // hardcoded 8% told a Pro (5%) or Basic (6%) seller they had paid a rate
    // the payment ledger never applied.
    const platformFee = (await sellerPlatformFeePercent(req.user._id)) / 100;
    
    const stats = {
      totalListings: listings.length,
      activeListings,
      soldListings,
      totalRevenue,
      reportingCurrency: 'USD',
      platformFeePercent: platformFee * 100,
      // Seller earnings are already net; never subtract the platform fee twice.
      netRevenue: totalRevenue,
      platformRevenue,
      totalTransactions: transactions.length,
      recentTransactions: transactions.slice(0, 5),
      inventoryForecast: Math.max(0, activeListings - soldListings),
    };
    
    res.json(stats);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch analytics dashboard' });
  }
});

// GET /api/analytics/sales - Get sales analytics
router.get('/sales', auth, async (req, res) => {
  try {
    const transactions = await Transaction.find({ seller: req.user._id, status: { $nin: NON_REVENUE_STATUSES } })
      .sort({ createdAt: -1 })
      .limit(30);
    
    const salesData = transactions.map(t => {
      // Legacy transactions may not have `amount`; use the authoritative
      // item subtotal before falling back to the legacy field.
      const currency = String(t.currency || 'USD').toUpperCase();
      const amount = t.paymentBreakdown?.subtotal ?? t.itemPrice ?? t.amount ?? 0;
      return {
        date: t.createdAt,
        // The sale's own amount and unit, plus the USD reporting value so a
        // chart can total the series without adding yen to euros.
        amount,
        currency,
        amountUsd: fromUsdCents(toUsdCents(amount, currency)),
        status: t.status,
      };
    });
    
    res.json(salesData);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch sales analytics' });
  }
});

// GET /api/analytics/inventory - Get inventory analytics
router.get('/inventory', auth, async (req, res) => {
  try {
    const listings = await Listing.find({ seller: req.user._id, status: { $ne: 'deleted' } });
    
    const inventoryData = {
      total: listings.length,
      active: listings.filter(l => l.status === 'active').length,
      sold: listings.filter(l => l.status === 'sold').length,
      draft: listings.filter(l => l.status === 'draft').length,
      // Null-prototype map: categories come from listing data, so a category
      // named `constructor`/`toString`/`__proto__` resolved to an inherited
      // Object member and the count became a string (or mutated the object's
      // prototype). A null prototype makes every key an own, numeric entry.
      byCategory: Object.create(null),
    };
    
    // Group by category
    listings.forEach(l => {
      const key = String(l.category ?? 'uncategorized');
      inventoryData.byCategory[key] = (inventoryData.byCategory[key] || 0) + 1;
    });
    
    res.json(inventoryData);
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch inventory analytics' });
  }
});

// POST /api/analytics/forecast - Get inventory forecast
router.post('/forecast', auth, async (req, res) => {
  try {
    // The forecast is a forward-looking rate. Counting every listing the seller
    // ever sold divided by 30 told a long-standing seller to expect dozens of
    // sales a week (60 lifetime sales → 14/week) no matter how quiet the shop
    // had become. Only the last 30 days describe the current run rate.
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const soldRecently = await Listing.countDocuments({
      seller: req.user._id,
      status: 'sold',
      updatedAt: { $gte: since },
    });

    // Simple forecast based on the recent sales rate
    const avgDailySales = soldRecently / 30;
    const forecast = {
      predictedSales: Math.round(avgDailySales * 7), // Next 7 days
      recommendedStock: Math.max(10, Math.round(avgDailySales * 14)),
    };
    
    res.json(forecast);
  } catch (error) {
    res.status(500).json({ message: 'Failed to generate forecast' });
  }
});

// ===== SellerAnalytics page endpoints (mounted at /api/users/me/analytics/*) =====
// GET /api/users/me/analytics/overview?period=7d|30d|90d|1y
router.get('/analytics/overview', auth, async (req, res) => {
  try {
    const period = req.query.period || '30d';
    const days = period === '7d' ? 7 : period === '90d' ? 90 : period === '1y' ? 365 : 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const transactions = await Transaction.find({ seller: req.user._id, createdAt: { $gte: since } })
      .populate('buyer', 'name')
      .sort({ createdAt: -1 });
    const listings = await Listing.find({ seller: req.user._id, status: { $ne: 'deleted' } });

    const paidTxns = transactions.filter(t => !NON_REVENUE_STATUSES.includes(t.status));
    // `??`, not `||`: a sale that nets exactly 0 is 0, not the gross amount.
    const totalRevenue = fromUsdCents(paidTxns.reduce(
      (cents, t) => cents + toUsdCents(t.paymentBreakdown?.sellerEarnings ?? t.amount ?? 0, t.currency),
      0
    ));
    const totalSales = paidTxns.length;
    const totalViews = listings.reduce((sum, l) => sum + (l.views || 0), 0);
    // Views are a lifetime counter while sales are windowed, and sold items
    // leave the listing collection — so the raw ratio can report a conversion
    // of several hundred percent. A conversion is a proportion by definition.
    const conversionRate = totalViews > 0
      ? Math.min(100, (totalSales / totalViews) * 100)
      : 0;

    const rated = listings.filter(l => (l.averageRating || 0) > 0);
    const avgRating = rated.length ? rated.reduce((s, l) => s + l.averageRating, 0) / rated.length : 0;
    const totalRatings = listings.reduce((s, l) => s + (l.numRatings || 0), 0);

    res.json({
      overview: {
        totalRevenue,
        reportingCurrency: 'USD',
        totalSales,
        avgOrderValue: totalSales > 0 ? totalRevenue / totalSales : 0,
        totalViews,
        conversionRate,
        avgRating,
        totalRatings,
        activeListings: listings.filter(l => l.status === 'active').length,
        soldListings: listings.filter(l => l.status === 'sold').length,
        // Reporting is USD, so each row is folded here — the UI shows these
        // beside a USD label and must never receive a raw foreign amount. The
        // original amount and currency travel along for auditability.
        recentActivity: transactions.slice(0, 5).map((t) => {
          const originalCurrency = String(t.currency || 'USD').toUpperCase();
          const originalSellerEarnings = t.paymentBreakdown?.sellerEarnings ?? t.amount ?? 0;
          return {
            buyer: t.buyer,
            sellerEarnings: fromUsdCents(toUsdCents(originalSellerEarnings, originalCurrency)),
            currency: 'USD',
            originalCurrency,
            originalSellerEarnings,
            createdAt: t.createdAt,
          };
        }),
      },
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch analytics overview' });
  }
});

// GET /api/users/me/analytics/revenue?period=...
router.get('/analytics/revenue', auth, async (req, res) => {
  try {
    const period = req.query.period || '30d';
    const days = period === '7d' ? 7 : period === '90d' ? 90 : period === '1y' ? 365 : 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const transactions = await Transaction.find({
      seller: req.user._id,
      status: { $nin: NON_REVENUE_STATUSES },
      createdAt: { $gte: since },
    }).sort({ createdAt: 1 });

    const buckets = {};
    transactions.forEach(t => {
      const key = t.createdAt.toISOString().slice(0, 10);
      if (!buckets[key]) buckets[key] = { date: key, revenue: 0, sales: 0 };
      buckets[key].revenue = fromUsdCents(
        toUsdCents(buckets[key].revenue, 'USD')
        + toUsdCents(t.paymentBreakdown?.sellerEarnings || t.amount || 0, t.currency)
      );
      buckets[key].sales += 1;
    });

    res.json({ reportingCurrency: 'USD', revenue: Object.values(buckets) });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch revenue data' });
  }
});

// GET /api/users/me/analytics/top-listings?period=...
router.get('/analytics/top-listings', auth, async (req, res) => {
  try {
    const period = req.query.period || '30d';
    const days = period === '7d' ? 7 : period === '90d' ? 90 : period === '1y' ? 365 : 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    // Seller earnings are stored in each sale's own currency, so grouping by
    // the raw number ranked €92 (=$100) below $95 and reported a total in no
    // currency at all. Group per currency first, then fold into USD — the same
    // reporting currency the dashboard and revenue series use.
    const grouped = await Transaction.aggregate([
      { $match: { seller: req.user._id, status: { $nin: NON_REVENUE_STATUSES }, createdAt: { $gte: since } } },
      {
        $group: {
          _id: { listing: '$listing', currency: { $ifNull: ['$currency', 'USD'] } },
          // Sales recorded before the breakdown existed carry their value on
          // `amount`/`itemPrice`; summing only the nested field reported them
          // as sales worth $0 in the ranking.
          revenue: {
            $sum: {
              $ifNull: ['$paymentBreakdown.sellerEarnings', { $ifNull: ['$amount', '$itemPrice'] }],
            },
          },
          sales: { $sum: 1 },
        },
      },
    ]);

    const byListing = new Map();
    for (const row of grouped) {
      const key = String(row._id.listing);
      const revenueUsd = fromUsdCents(toUsdCents(row.revenue, row._id.currency));
      const existing = byListing.get(key);
      if (existing) {
        existing.revenue = fromUsdCents(
          toUsdCents(existing.revenue, 'USD') + toUsdCents(revenueUsd, 'USD'),
        );
        existing.sales += row.sales;
      } else {
        byListing.set(key, { listingId: row._id.listing, revenue: revenueUsd, sales: row.sales });
      }
    }

    const ranked = [...byListing.values()]
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 10);

    const result = [];
    for (const t of ranked) {
      const listing = await Listing.findById(t.listingId).select('title images price currency').lean();
      result.push({ listing, revenue: t.revenue, sales: t.sales });
    }

    res.json({ reportingCurrency: 'USD', topListings: result });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch top listings' });
  }
});

module.exports = router;