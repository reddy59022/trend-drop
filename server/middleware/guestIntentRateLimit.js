/**
 * Per-IP rate limit for the public guest checkout authorization endpoint.
 *
 * WHY: POST /api/payments/guest-intent is the only payment route reachable
 * without an account. Every call mints a card authorization, which costs a
 * provider round-trip and, if abused, is a card-testing and hold-spamming
 * vector. The global API budget (1000 requests / 15 min per IP) is far too
 * loose to bound that: one script could create hundreds of live holds.
 *
 * The budget is deliberately small — a real guest needs one hold per attempt,
 * maybe two after correcting an address — while still leaving room for a
 * couple of retries.
 */
const rateLimit = require('express-rate-limit');

const GUEST_INTENT_WINDOW_MS = 10 * 60 * 1000;
const GUEST_INTENT_MAX = 5;

const createGuestIntentLimiter = () => rateLimit({
  windowMs: GUEST_INTENT_WINDOW_MS,
  max: GUEST_INTENT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    // Clients and CDNs honour Retry-After; without it a browser just keeps
    // retrying and the guest sees a generic failure.
    res.set('Retry-After', String(Math.ceil(options.windowMs / 1000)));
    res.status(options.statusCode).json({
      code: 'GUEST_CHECKOUT_RATE_LIMITED',
      message: 'Too many guest checkout attempts from this address. Please wait a few minutes, or sign in to continue.',
    });
  },
  // The limit is proven explicitly in tests/guestIntentRateLimit.test.js. The
  // rest of the suite issues many guest authorizations from one address and
  // must not be throttled, so the limiter only runs in tests that opt in.
  skip: () => process.env.NODE_ENV === 'test' && process.env.FORCE_GUEST_INTENT_LIMIT !== '1',
});

module.exports = { createGuestIntentLimiter, GUEST_INTENT_MAX, GUEST_INTENT_WINDOW_MS };
