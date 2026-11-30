/**
 * Per-account login throttle.
 *
 * The IP limiter in server.js stops a single host from hammering /login, but a
 * distributed credential-stuffing run rotates IPs and would never trip it.
 * This throttle keys on the submitted email: after `max` failed attempts the
 * account's login endpoint is paused for `blockMs`, regardless of source IP.
 *
 * Design notes:
 *  - Only failed attempts (4xx) are counted; a successful login clears the
 *    record so a user who mistypes once is not penalised later.
 *  - State is in-memory and therefore per instance. That is deliberate: it is
 *    a cheap second layer, not the source of truth. A multi-instance deploy
 *    still gets per-instance protection and the IP limiter in front.
 *  - The map is bounded so an attacker cannot exhaust memory with random
 *    emails; expired records are pruned on write.
 *  - A short block window (5 min) limits the denial-of-service an attacker can
 *    cause by deliberately locking a known account.
 */

const MAX_TRACKED_ACCOUNTS = 10000;

const createLoginThrottle = ({
  max = 10,
  windowMs = 10 * 60 * 1000,
  blockMs = 5 * 60 * 1000,
  now = () => Date.now(),
} = {}) => {
  const failures = new Map();

  const keyFor = (req) => {
    const email = req.body && req.body.email;
    return typeof email === 'string' ? email.trim().toLowerCase().slice(0, 254) : '';
  };

  const prune = (ts) => {
    if (failures.size <= MAX_TRACKED_ACCOUNTS) return;
    for (const [key, record] of failures) {
      if ((record.blockedUntil || 0) <= ts && ts - record.firstAt > windowMs) {
        failures.delete(key);
      }
    }
    // Still oversized (all records active): drop the oldest insertion order.
    while (failures.size > MAX_TRACKED_ACCOUNTS) {
      const oldest = failures.keys().next().value;
      if (oldest === undefined) break;
      failures.delete(oldest);
    }
  };

  const middleware = (req, res, next) => {
    const key = keyFor(req);
    if (!key) return next();

    const ts = now();
    const record = failures.get(key);
    if (record && record.blockedUntil > ts) {
      const retryAfter = Math.ceil((record.blockedUntil - ts) / 1000);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({
        message: 'Too many failed login attempts for this account. Please try again later.',
      });
    }

    res.on('finish', () => {
      const finishedAt = now();
      // Only credential failures count. 429/5xx must not extend the block.
      if (res.statusCode >= 200 && res.statusCode < 400) {
        failures.delete(key);
        return;
      }
      if (![400, 401, 403].includes(res.statusCode)) return;

      const current = failures.get(key);
      if (!current || finishedAt - current.firstAt > windowMs) {
        failures.set(key, { firstAt: finishedAt, count: 1, blockedUntil: 0 });
        prune(finishedAt);
        return;
      }
      current.count += 1;
      if (current.count >= max) {
        current.blockedUntil = finishedAt + blockMs;
      }
    });

    return next();
  };

  middleware.reset = () => failures.clear();
  middleware.failureCount = (email) => {
    const record = failures.get(String(email || '').trim().toLowerCase());
    return record ? record.count : 0;
  };

  return middleware;
};

const loginThrottle = createLoginThrottle();

module.exports = { createLoginThrottle, loginThrottle };
