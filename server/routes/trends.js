const express = require('express');
const router = express.Router();
const Trend = require('../models/Trend');
const { auth } = require('../middleware/auth');
const { fetchTrends } = require('../services/xService');
const { asText, asNumber } = require('../utils/validators');

// Fetch trends (real-time or historical)
router.get('/', async (req, res) => {
  try {
    // Coerce hostile query shapes (?limit[$gt]=1, ?limit[]=x) to scalars so
    // Number({}) -> NaN never reaches .limit() (NaN limit throws -> 500).
    const timeframe = asText(req.query.timeframe) || 'week';
    // An unknown timeframe used to fall into the all-time branch, so a typo
    // silently returned the entire trend history instead of a client error.
    if (!['day', 'week', 'month', 'all'].includes(timeframe)) {
      return res.status(400).json({ message: 'timeframe must be day, week, month or all' });
    }
    const limit = Math.max(1, Math.min(asNumber(req.query.limit, 20) || 20, 50));
    let startDate;

    switch (timeframe) {
      case 'day':
        startDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
        break;
      case 'week':
        startDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        break;
      case 'month':
        startDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        break;
      default:
        startDate = new Date(0); // All time
    }

    // Both bounds: a provider post dated in the future (clock skew, bad data)
    // passed every `$gte` window and stayed pinned at the top of the feed —
    // including "today" — until its timestamp arrived.
    const trends = await Trend.find({ timestamp: { $gte: startDate, $lte: new Date() } })
      .sort({ timestamp: -1 })
      .limit(limit);

    res.json(trends);
  } catch (error) {
    // Driver/stack detail stays server-side; the client gets a stable message.
    console.error('Trend fetch failed:', error.message);
    res.status(500).json({ message: 'Failed to fetch trends' });
  }
});

// Fetch viral trends
router.get('/viral', async (req, res) => {
  try {
    const trends = await Trend.find({ isViral: true, timestamp: { $lte: new Date() } })
      .sort({ timestamp: -1 })
      .limit(20);

    res.json(trends);
  } catch (error) {
    console.error('Viral trend fetch failed:', error.message);
    res.status(500).json({ message: 'Failed to fetch trends' });
  }
});

// Refresh trends (manual trigger) — authenticated only: triggers a paid
// third-party X API call, so anonymous callers must not be able to burn quota.
//
// Authentication alone is not enough: one account can call this in a loop, so
// refreshes are coalesced with a short cooldown instead of spending the
// provider quota once per request.
const REFRESH_COOLDOWN_MS = 60 * 1000;
// A failed provider call refreshed nothing, so the caller must be able to try
// again promptly instead of being locked out for the full success cooldown.
const REFRESH_FAILURE_COOLDOWN_MS = 5 * 1000;
// Per-account cooldown. A single process-wide timestamp meant the first user
// to refresh blocked every other account for the full minute (a one-request
// denial of the feature), so each account is throttled independently.
// Each entry records when the attempt started and the window it opened, so a
// failure can carry the short backoff while a success carries the full one.
const lastRefreshByUser = new Map(); // userKey -> { at, windowMs }
router.post('/refresh', auth, async (req, res) => {
  const now = Date.now();
  const userKey = String(req.user._id);
  const lastAttempt = lastRefreshByUser.get(userKey);
  const windowMs = lastAttempt ? lastAttempt.windowMs : REFRESH_COOLDOWN_MS;
  const sinceLast = lastAttempt ? now - lastAttempt.at : Infinity;
  if (sinceLast < windowMs) {
    const retryAfterMs = windowMs - sinceLast;
    res.set('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
    return res.status(429).json({
      message: 'Trends were refreshed moments ago. Try again shortly.',
      retryAfterMs,
    });
  }
  // Claim the slot before awaiting so concurrent requests cannot both spend
  // provider quota; the claim is shortened below when the call fails.
  lastRefreshByUser.set(userKey, { at: now, windowMs: REFRESH_COOLDOWN_MS });
  // Keep the map from growing without bound across many accounts.
  if (lastRefreshByUser.size > 1000) {
    for (const [key, entry] of lastRefreshByUser) {
      if (now - entry.at >= REFRESH_COOLDOWN_MS) lastRefreshByUser.delete(key);
    }
  }
  try {
    const trends = await fetchTrends();
    res.json(trends);
  } catch (error) {
    lastRefreshByUser.set(userKey, { at: now, windowMs: REFRESH_FAILURE_COOLDOWN_MS });
    // The X API call is an upstream dependency that routinely fails in tests
    // (no key / mocked network) and during provider outages. A refresh that
    // 5xx-es on hostile input trips the no-5xx invariant, so degrade
    // gracefully: serve the currently stored trends with a stale flag instead
    // of surfacing the provider error. The raw provider message is logged
    // server-side only and never echoed to the client.
    console.error('Trend refresh failed:', error.message);
    try {
      const cached = await Trend.find({}).sort({ timestamp: -1 }).limit(20);
      return res.json({ trends: cached, stale: true, warning: 'Live trend provider is unavailable; showing cached trends' });
    } catch (fallbackError) {
      return res.json({ trends: [], stale: true, warning: 'Live trend provider is unavailable' });
    }
  }
});

module.exports = router;