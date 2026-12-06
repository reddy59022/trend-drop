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
const net = require('net');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const GUEST_INTENT_WINDOW_MS = 10 * 60 * 1000;
const GUEST_INTENT_MAX = 5;
// How many per-client budgets one connection may consume before the backstop
// refuses. A real edge node serves several guests; four budgets leaves room
// for legitimate retries while still bounding a spoofed-header run.
const GUEST_INTENT_BACKSTOP_FACTOR = 4;

/**
 * Who to charge this authorization to.
 *
 * The deployed app sits behind Cloudflare in front of Render, so `req.ip`
 * (trust proxy 1) resolves to a Cloudflare edge address that changes with the
 * edge node — every request looked like a new visitor and the budget never
 * ran out. Cloudflare overwrites `CF-Connecting-IP` on the way in, so it is
 * the real client.
 *
 * The header is only usable evidence when it is a single, syntactically valid
 * address. `net.isIP` is the authority (the old regex accepted pseudo-IPv6
 * strings such as `dead:beef`, which a direct caller could rotate freely).
 */
const isIpAddress = (value) => {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!v || v.length > 45) return false;
  return net.isIP(v) !== 0;
};

const clientKey = (req) => {
  const cf = req.headers['cf-connecting-ip'];
  // A direct caller can otherwise rotate an arbitrary address per request and
  // never exhaust the guest budget, so anything that is not a real single
  // address falls back to the resolved socket IP.
  //
  // Both branches go through ipKeyGenerator: it is a no-op for IPv4 and masks
  // an IPv6 address to its /64, so one subscriber cannot rotate addresses
  // inside their own subnet to mint fresh budgets.
  if (isIpAddress(cf)) return ipKeyGenerator(cf.trim());
  return ipKeyGenerator(req.ip);
};

const limitHandler = (req, res, next, options) => {
  // Clients and CDNs honour Retry-After; without it a browser just keeps
  // retrying and the guest sees a generic failure.
  res.set('Retry-After', String(Math.ceil(options.windowMs / 1000)));
  res.status(options.statusCode).json({
    code: 'GUEST_CHECKOUT_RATE_LIMITED',
    message: 'Too many guest checkout attempts from this address. Please wait a few minutes, or sign in to continue.',
  });
};

/**
 * Two buckets in series.
 *
 * The first is the per-client budget keyed on the CF header. The second is a
 * backstop keyed on the connection's own address: when the origin is reached
 * directly (no Cloudflare in front), the header is attacker-controlled, so
 * rotating it used to mint a fresh budget on every call with no upper bound.
 * The backstop does not stop the very first requests, it caps how far header
 * rotation can get.
 */
const createGuestIntentLimiter = () => {
  const shared = {
    windowMs: GUEST_INTENT_WINDOW_MS,
    standardHeaders: true,
    legacyHeaders: false,
    handler: limitHandler,
    // The limit is proven explicitly in tests/guestIntentRateLimit.test.js.
    // The rest of the suite issues many guest authorizations from one address
    // and must not be throttled, so the limiter only runs in tests that opt in.
    skip: () => process.env.NODE_ENV === 'test' && process.env.FORCE_GUEST_INTENT_LIMIT !== '1',
  };

  const perClient = rateLimit({
    ...shared,
    max: GUEST_INTENT_MAX,
    keyGenerator: clientKey,
  });

  const perConnection = rateLimit({
    ...shared,
    max: GUEST_INTENT_MAX * GUEST_INTENT_BACKSTOP_FACTOR,
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  });

  return (req, res, next) => perClient(req, res, (error) => {
    if (error) return next(error);
    return perConnection(req, res, next);
  });
};

module.exports = {
  createGuestIntentLimiter,
  clientKey,
  isIpAddress,
  GUEST_INTENT_MAX,
  GUEST_INTENT_WINDOW_MS,
  GUEST_INTENT_BACKSTOP_FACTOR,
};
