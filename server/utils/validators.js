const mongoose = require('mongoose');

/**
 * Coerce a query/body value to a plain string for use in $regex / string
 * filters. Express query parsing yields objects/arrays for hostile inputs
 * like `?q[$gt]=` or `?q[]=x`; passing those straight into Mongoose throws
 * CastError -> 500. Arrays join with space; objects and other non-strings
 * collapse to '' (which callers treat as absent).
 */
const asText = (value) => {
  if (typeof value === 'string') return value;
  // Repeated params arrive as arrays and every scalar entry is part of the
  // search text. Keeping only strings dropped numeric entries entirely, so
  // `?q[]=12` collapsed to '' — which callers read as "no query" and answered
  // with the whole catalog.
  if (Array.isArray(value)) {
    return value
      .filter((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      .map((v) => String(v).trim())
      .filter((v) => v !== '')
      .join(' ');
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
};

/**
 * Coerce a query/body value to a finite number, falling back to `fallback`
 * when the value is missing, an object/array, or not numeric. Guards
 * `Number({})` -> NaN paths that later throw CastError -> 500 (e.g.
 * `?minPrice[$gt]=1` landing in a price range filter as NaN).
 */
const asNumber = (value, fallback) => {
  if (Array.isArray(value)) value = value.find((v) => v !== undefined && v !== null && v !== '');
  // Number('') and Number(null) are 0, not "missing". Returning 0 for an empty
  // `?limit=` reached Model.find().limit(0), which Mongo treats as NO limit —
  // the unbounded query this helper exists to prevent.
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'object') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

// Magic-string route segments that are intentionally not ObjectIds
// (e.g. GET /api/users/me, /api/users/self). Express matches these
// against `:id`-style params before the numeric/24-hex check would
// otherwise reject them with 400.
const MAGIC_PARAM_VALUES = new Set([
  'me', 'self', 'current', 'new', 'saved', 'featured', 'trending',
  'all', 'top', 'search', 'feed', 'recent', 'liked', 'profile',
  'stats', 'settings', 'balance', 'wallet', 'activity', 'reviews',
  'orders', 'payouts', 'wishlist', 'cart', 'history', 'inbox',
  'drafts', 'staff', 'mine', 'popular', 'followers', 'following',
]);

/**
 * Strict ObjectId check for values that arrive in a request (body or params).
 *
 * `mongoose.Types.ObjectId.isValid()` is NOT a safe gate for user input: it
 * returns true for any number (e.g. 123) and for ANY 12-character string, yet
 * Mongoose cannot cast a number into an ObjectId. Routes that guarded with it
 * therefore still reached `findById(123)` and threw a CastError -> 500.
 * Only the canonical 24-char hex form (what Mongoose produces and what clients
 * send back) and real ObjectId instances are accepted — both always cast.
 */
const isValidObjectId = (value) =>
  value instanceof mongoose.Types.ObjectId
  || (typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value));

/**
 * Express middleware that validates every ObjectId-style route param
 * (:id, :userId, :listingId, :orderId, :offerId, :conversationId,
 * :transactionId, :commentId, :sellerId, :categoryId, etc.) found on
 * req.params. If a param is present but not a valid MongoDB ObjectId,
 * respond 400 instead of letting Mongoose throw a CastError (500).
 * Mounted globally in server.js (`app.use('/api', assertObjectId)`).
 */
const assertObjectId = (req, res, next) => {
  const params = Object.entries(req.params || {});

  // Mounted-router middleware runs before child-router params are assigned,
  // so inspect the known ID-bearing URL shapes as well. This closes the gap
  // where `/api/pricehistory/not-an-id` and similar public routes reached
  // Mongoose before any router-level validator could run.
  const pathRules = [
    [/^\/ratings\/seller\/([^/]+)/, 'sellerId'],
    [/^\/ratings\/listing\/([^/]+)/, 'listingId'],
    [/^\/users\/([^/]+)\/(?:notifications)/, 'userId'],
    [/^\/users\/(?!search(?:\/|$)|me(?:\/|$)|feed(?:\/|$))([^/]+)/, 'id'],
    [/^\/messages\/conversation\/([^/]+)/, 'userId'],
    [/^\/messages\/read\/([^/]+)/, 'conversationId'],
    [/^\/messages\/(?!conversations(?:\/|$))([^/]+)/, 'conversationId'],
    [/^\/parties\/([^/]+)/, 'id'],
    [/^\/live-events\/stats\/([^/]+)/, 'hostId'],
    [/^\/live-events\/(?!upcoming(?:\/|$)|stats(?:\/|$))([^/]+)/, 'id'],
    [/^\/seller-communities\/([^/]+)/, 'id'],
    [/^\/ar-showrooms\/seller\/([^/]+)/, 'sellerId'],
    [/^\/ar-showrooms\/(?!seller(?:\/|$))([^/]+)/, 'id'],
    [/^\/virtual-try-on\/(?!settings(?:\/|$)|status(?:\/|$)|session(?:\/|$))([^/]+)/, 'listingId'],
    [/^\/social-commerce\/(?!available(?:\/|$)|connect(?:\/|$))([^/]+)/, 'id'],
    [/^\/inventory\/(?!sync(?:\/|$)|alerts(?:\/|$))([^/]+)/, 'id'],
    [/^\/seller-badges\/(?!me(?:\/|$)|verify(?:\/|$)|update-stats(?:\/|$))([^/]+)/, 'userId'],
    [/^\/video-shopping\/analytics\/([^/]+)/, 'id'],
    [/^\/video-shopping\/(?!public(?:\/|$)|upload(?:\/|$)|analytics(?:\/|$))([^/]+)/, 'id'],
    [/^\/wishlist\/(?:check\/)?([^/]+)/, 'listingId'],
    [/^\/admin\/users\/([^/]+)/, 'id'],
    [/^\/admin\/reports\/([^/]+)/, 'id'],
    [/^\/admin\/listings\/([^/]+)/, 'id'],
    [/^\/admin\/transactions\/([^/]+)/, 'id'],
    [/^\/admin\/seller-badges\/(?!pending(?:\/|$))([^/]+)/, 'userId'],
    [/^\/pricehistory\/([^/]+)/, 'listingId'],
    [/^\/listings\/user\/([^/]+)/, 'userId'],
    [/^\/listings\/(?!search(?:\/|$)|user(?:\/|$)|my(?:\/|$)|marketplace-stats(?:\/|$)|bulk(?:-|\/|$))([^/]+)/, 'id'],
    [/^\/comments\/(?!trending(?:\/|$)|hashtag(?:\/|$))([^/]+)/, 'id'],
    [/^\/recently-viewed\/(?!clear(?:\/|$))([^/]+)/, 'listingId'],
    [/^\/payouts\/process\/([^/]+)/, 'transactionId'],
    [/^\/listings\/([^/]+)\/(?:boost|deactivate-boost)/, 'id'],
    [/^\/saved-searches\/([^/]+)/, 'id'],
    [/^\/collections\/seller\/([^/]+)/, 'sellerId'],
    [/^\/collections\/[^/]+\/listings\/([^/]+)/, 'listingId'],
    [/^\/collections\/([^/]+)/, 'id'],
    [/^\/offers\/listing\/([^/]+)/, 'listingId'],
    [/^\/offers\/bulk\/([^/]+)/, 'listingId'],
    [/^\/offers\/bundle\/(?!apply(?:\/|$))([^/]+)/, 'id'],
    [/^\/offers\/(?!listing(?:\/|$)|bulk(?:\/|$)|bundle(?:\/|$)|to-likers(?:\/|$)|sent(?:\/|$)|received(?:\/|$))([^/]+)/, 'offerId'],
    [/^\/offer-sharing\/(?:to-likers)\/([^/]+)/, 'listingId'],
    [/^\/offer-sharing\/share\/([^/]+)/, 'offerId'],
    [/^\/promos\/(?!validate(?:\/|$))([^/]+)/, 'id'],
    [/^\/auctions\/(?!access(?:\/|$))([^/]+)/, 'id'],
    [/^\/transactions\/offer\/([^/]+)/, 'offerId'],
    [/^\/transactions\/(?!batch(?:\/|$)|guest(?:\/|$)|offer(?:\/|$))([^/]+)/, 'transactionId'],
    [/^\/shop-boost\/status\/([^/]+)/, 'sellerId'],
    [/^\/shipping-insurance\/([^/]+)\/(?:claim|refund)(?:\/|$)/, 'id'],
  ];

  const pathParam = pathRules.find(([pattern]) => pattern.test(req.path));
  const values = pathParam
    ? [[pathParam[1], req.path.match(pathParam[0])[1]]]
    : params;

  for (const [key, value] of values) {
    if (value === undefined || value === null || value === '') continue;
    if (!/Id$|^id$/i.test(key)) continue;
    if (MAGIC_PARAM_VALUES.has(String(value).toLowerCase())) continue;
    if (!isValidObjectId(value)) {
      const label = key === 'id' ? 'ID' : key.replace(/Id$/, ' ID');
      return res.status(400).json({ message: `Invalid ${label}`, param: key });
    }
  }
  next();
};

/**
 * Escape regex metacharacters so a user-supplied string can be embedded in a
 * MongoDB $regex safely. A hostile q like '*' or '(' makes $regex throw ->
 * 500; escaping turns it into a harmless literal match.
 */
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Global hostile-query sanitizer. Express' default ("extended") query parser
 * turns inputs like `?q[$gt]=x` or `?limit[]=1` into objects/arrays on
 * req.query; routes that forward those values into Mongoose ($regex, numeric
 * filters, skip/limit) then throw CastError -> 500. Defense-in-depth: this
 * middleware, mounted in server.js before every router, collapses any
 * object/array query value to its first scalar (objects without scalars are
 * deleted), so no route can ever see a hostile query shape regardless of
 * whether it coerces defensively itself. Legitimate clients always send
 * scalar query values, so collapsing is behavior-preserving for real
 * traffic; nested filter operators via query string were never a supported
 * API (filters travel in POST/PUT bodies).
 */
const sanitizeQuery = (req, _res, next) => {
  try {
    const q = req.query;
    if (q && typeof q === 'object') {
      for (const key of Object.keys(q)) {
        const v = q[key];
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') continue;
        if (Array.isArray(v)) {
          const first = v.find((e) => ['string', 'number', 'boolean'].includes(typeof e));
          if (first === undefined) delete q[key];
          else q[key] = first;
          continue;
        }
        if (v !== null && typeof v === 'object') {
          const scalars = Object.values(v).filter((e) => ['string', 'number', 'boolean'].includes(typeof e));
          if (scalars.length === 0) delete q[key];
          else q[key] = scalars[0];
          continue;
        }
        // null/undefined/functions/symbols: not legitimate query values.
        delete q[key];
      }
    }
  } catch (e) { /* sanitizer is best-effort — never fail a request over it */ }
  next();
};

module.exports = { assertObjectId, isValidObjectId, asText, asNumber, escapeRegex, sanitizeQuery };
