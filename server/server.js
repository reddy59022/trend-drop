const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { sanitizeRequest } = require('./middleware/requestSanitizer');
const { loginThrottle } = require('./middleware/loginThrottle');
const { errorHandler } = require('./middleware/errorHandler');
// Mongoose is needed for the health‑check endpoint.
const mongoose = require('mongoose');
const { render: renderMetrics } = require('./utils/metrics');
const { assertProductionLegalConfig } = require('./config/legal');
const { createGuestIntentLimiter } = require('./middleware/guestIntentRateLimit');
assertProductionLegalConfig();
// Load environment variables from .env ONLY in non-production, non-test environments.
// This prevents the local development NODE_ENV=development setting from overriding
// the production value set by Render.
// CRITICAL: In test mode, .env MUST NOT be loaded — jest.setup.js deliberately
// deletes STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET so tests use mock payment
// intents (global.__mockPaymentIntents). Re-loading .env here would re-introduce
// the real Stripe key and cause tests to hit the live Stripe API (real
// requires_payment_method intents → confirm-batch 400).
if (process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test') {
  require('dotenv').config();
}

// Transactional email must not silently ship from the personal fallback
// sender in production (server/docs/email-sender-setup.md).
const { warnIfSenderNotConfigured } = require('./config/email');
warnIfSenderNotConfigured();

const connectDB = require('./config/db');
const { initCronJobs } = require('./config/cron');
const { initializeWebSocket } = require('./websocket');
const { runPlatformAdminBootstrap } = require('./utils/adminGrant');
const http = require('http');

// Connect to MongoDB
const dbReady = connectDB();

// Production launched with no administrator at all, and every admin route
// requires the role, so there was no in-app way to create the first one. This
// recorded one-shot grants the configured owner account admin access on the
// first production boot; the AdminGrant marker makes it never repeat, so a
// later deliberate demotion sticks. No-op outside production.
if (process.env.NODE_ENV === 'production') {
  dbReady
    .then(() => runPlatformAdminBootstrap())
    .then((result) => {
      if (result.status === 'granted') {
        console.log('Platform admin bootstrap: owner account granted admin access');
      } else if (result.status === 'user_missing') {
        console.log('Platform admin bootstrap: owner account not registered yet; will retry on next boot');
      } else if (result.status !== 'already_granted' && result.status !== 'already_admin') {
        console.warn(`Platform admin bootstrap skipped: ${result.status}`);
      }
    })
    .catch((error) => console.error('Platform admin bootstrap error:', error.message));
}

// Initialize cron jobs for auto-expiration, auto-complete, reserve release
initCronJobs();

const app = express();

// Create HTTP server for Socket.io (must be before route mounting)
const server = http.createServer(app);

// Trust proxy for rate limiting behind reverse proxies (Render, Heroku, etc.)
app.set('trust proxy', 1);

// ====== Production Security & Rate Limiting ======

// General API rate limit: 1000 requests per 15 minutes per IP (~1.1 req/s).
// A marketplace SPA makes multiple API calls per page view (feed, listings,
// notifications, search), so a 100/15min cap would throttle legitimate users.
// 1000/15min still blocks scripted abuse while allowing normal browsing.
// Clients back off from a 429 only if told how long to wait. Express-rate-limit
// sends RateLimit-Reset in its standard headers, but Retry-After is the header
// HTTP clients and CDNs actually honour, so set it explicitly.
const withRetryAfter = (message) => (req, res, next, options) => {
  res.set('Retry-After', String(Math.ceil(options.windowMs / 1000)));
  res.status(options.statusCode).json(message);
};

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  message: { message: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: withRetryAfter({ message: 'Too many requests, please try again later.' }),
});

// Stricter rate limit for auth endpoints (login/register)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { message: 'Too many auth attempts, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: withRetryAfter({ message: 'Too many auth attempts, please try again later.' }),
});

// Apply rate limiters (disabled in test mode)
if (process.env.NODE_ENV !== 'test' && !process.env.DISABLE_RATE_LIMIT) {
  app.use('/api/', apiLimiter);
  app.use('/api/auth/login', authLimiter);
  app.use('/api/auth/register', authLimiter);
  // These endpoints send email. Without a limiter they are an email-bombing
  // and account-enumeration oracle (20 sends / 15 min per IP).
  app.use('/api/auth/forgot-password', authLimiter);
  app.use('/api/auth/resend-verification', authLimiter);
}

// Public card-authorization endpoint: no account required and one provider
// call per request. It gets its own small per-IP budget on top of the global
// API cap, because a scripted burst would otherwise mint unlimited holds.
app.use('/api/payments/guest-intent', createGuestIntentLimiter());

// Performance: Gzip compression (reduces response size by ~70%)
app.use(compression({
  level: 6,
  threshold: 1024, // Only compress responses > 1KB
  filter: (req, res) => {
    if (req.headers['x-no-compression']) return false;
    return compression.filter(req, res);
  },
}));

// Security headers
//
// CSP was previously disabled. It is now enforced with an explicit allow-list
// covering the third parties the SPA actually loads (Stripe Elements, Google /
// Apple / Facebook sign-in, Google Fonts) and the API/WebSocket origins it
// talks to. Inline script is NOT allowed; inline styles are (CRA and several UI
// libraries inject style tags at runtime). `upgrade-insecure-requests` is only
// added on real HTTPS deployments: the in-memory E2E harness runs in production
// mode over plain http://localhost and would otherwise rewrite its own asset
// URLs to https.
const isProduction = process.env.NODE_ENV === 'production';
const cspDirectives = {
  defaultSrc: ["'self'"],
  baseUri: ["'self'"],
  objectSrc: ["'none'"],
  frameAncestors: ["'none'"],
  formAction: ["'self'"],
  scriptSrc: [
    "'self'",
    'https://js.stripe.com',
    'https://accounts.google.com',
    'https://appleid.cdn-apple.com',
    'https://connect.facebook.net',
  ],
  styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
  fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
  imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
  mediaSrc: ["'self'", 'blob:', 'https:'],
  connectSrc: ["'self'", 'https:', 'wss:'],
  frameSrc: [
    'https://js.stripe.com',
    'https://hooks.stripe.com',
    'https://m.stripe.network',
    'https://accounts.google.com',
    'https://appleid.apple.com',
    'https://www.facebook.com',
  ],
  workerSrc: ["'self'", 'blob:'],
  manifestSrc: ["'self'"],
};
if (isProduction && !process.env.E2E_IN_MEMORY) {
  cspDirectives.upgradeInsecureRequests = [];
}
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: { useDefaults: false, directives: cspDirectives },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));
// The app uses the camera/microphone for live selling and virtual try-on, so
// those two stay same-origin only. Everything else the browser can expose is
// switched off for this origin.
// Stripe's Payment Element (loaded from js.stripe.com) probes the Payment
// Request API inside its own frame. Chromium 140 reports that as a policy
// violation in the page console unless the frame's origin is delegated
// `payment`, so the Stripe origins are allow-listed explicitly.
app.use((req, res, next) => {
  res.set('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(self), payment=(self "https://js.stripe.com" "https://hooks.stripe.com" "https://checkout.stripe.com"), usb=(), interest-cohort=()');
  next();
});

// Logging. Never mount morgan in test mode: a full server jest run issues
// tens of thousands of supertest requests, and a "dev"-format line per request
// floods the terminal (which makes IDEs sluggish and masks real test output).
if (process.env.NODE_ENV !== 'test') {
  app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
}

// CORS for all platforms
app.use(cors({
  origin: [
    'http://localhost:3000',
    'http://localhost:8100',   // Capacitor dev server
    'http://10.0.2.2:8100',   // Android emulator localhost
    'http://127.0.0.1:8100',  // iOS simulator
    'https://trend-drop.onrender.com',
    // Capacitor native origins — WKWebView (iOS) uses capacitor://localhost,
    // Android WebView with androidScheme 'https' uses https://localhost.
    // Without these, every API call from release native builds is CORS-blocked.
    'capacitor://localhost',
    'https://localhost',
    // Android WebView fallback origin names
    'http://localhost',
  ],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// Stripe webhook MUST use raw body - mount before express.json()
app.use('/api/payments/webhook', require('./routes/stripeWebhook'));
// EasyPost tracker webhook also needs the raw body for HMAC verification.
app.use('/api/shipping/easypost-webhook', require('./routes/easypostWebhook'));

// Body parsing with optimized limits
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Strip MongoDB operator keys and prototype-pollution keys from every parsed
// request before any router can reach a query with them.
app.use(sanitizeRequest);
// Per-account brute-force throttle (the IP limiter above cannot see through a
// distributed credential-stuffing run). Mounted after body parsing so it can
// key on the submitted email.
if (!process.env.DISABLE_LOGIN_THROTTLE) {
  app.use('/api/auth/login', loginThrottle);
}

// ============================================================
// Static asset caching (SPA):
//  - /static/*  : CRA emits content-hashed filenames -> cache
//                 immutable for a year (safe: hash changes on change)
//  - index.html : MUST revalidate on every load. The old blanket
//                 "maxAge 30d + immutable" let browsers/Playwright
//                 freeze on stale shells referencing deleted bundles
//                 after every rebuild/deploy.
//  - other public files (favicon, placeholder art): revalidate.
const CLIENT_BUILD_DIR = path.join(__dirname, '../client/build');
const staticOptions = {
  etag: true,
  lastModified: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.js')) res.set('Content-Type', 'application/javascript');
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (filePath.includes(`${path.sep}static${path.sep}`) || filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
};
// Serve the SPA shell for a client-route: always revalidated HTML.
//
// E2E harness only: when E2E_STRIPE_STUB=1 the shell also loads a stub
// Stripe.js (server/e2e/stripeStub.js) so the checkout card form can mount in
// the in-memory suite, which runs on placeholder keys. The stub is inert unless
// a page asks for it with ?e2eStripe=1, and this whole branch is off in
// production deployments.
const E2E_STRIPE_STUB = process.env.E2E_STRIPE_STUB === '1';
const E2E_STRIPE_STUB_PATH = '/__e2e/stripe-stub.js';
const sendSpa = (res) => {
  res.setHeader('Cache-Control', 'no-cache');
  if (!E2E_STRIPE_STUB) {
    res.sendFile(path.join(CLIENT_BUILD_DIR, 'index.html'));
    return;
  }
  const html = fs.readFileSync(path.join(CLIENT_BUILD_DIR, 'index.html'), 'utf8')
    .replace('</body>', `<script src="${E2E_STRIPE_STUB_PATH}"></script></body>`);
  res.type('html').send(html);
};

if (E2E_STRIPE_STUB) {
  // Shell requests must also carry the stub script, so register these before
  // the static middleware that would otherwise serve index.html untouched.
  app.get(E2E_STRIPE_STUB_PATH, (req, res) => {
    res.type('application/javascript').sendFile(path.join(__dirname, 'e2e', 'stripeStub.js'));
  });
  app.get(['/', '/index.html'], (req, res) => sendSpa(res));
}

if (process.env.NODE_ENV === 'production') {
  app.use(express.static(CLIENT_BUILD_DIR, staticOptions));
}

// Performance: Set cache headers for API responses (must be BEFORE routes)
// DEFAULT: no-store. Only opt-in caching for genuinely public, read-only
// catalog endpoints. Everything user-specific (cart, offers, messages,
// notifications, wishlist, orders, payouts, …) must never be cached — a
// 5-minute stale cart response was served from browser cache after the user
// added an item (found by E2E: add-to-cart then refresh lost the item).
// '/listings' and '/search' are deliberately NOT listed: the catalog is
// domestic-only, so those URLs return a different payload per resolved market
// (and per listing write). A shared cache could serve one country's catalogue
// to another visitor and hold a stale "Items live" count; the in-process
// marketplace-stats cache absorbs their read load instead.
const PUBLIC_CACHE_PATHS = [
  '/trends',
  '/trend-forecast',
  '/size-guides',
  '/shipping',
  '/pricehistory',
  '/seller-communities',
  '/brands',
  '/colors',
];
app.use('/api', (req, res, next) => {
  // Match on a PATH SEGMENT boundary. A bare prefix made `/shipping` also
  // match `/shipping-insurance/*` (a per-user, authenticated route), which an
  // unauthenticated call answered with `Cache-Control: public, max-age=60`.
  const isPublic = PUBLIC_CACHE_PATHS.some((p) => req.path === p || req.path.startsWith(`${p}/`));
  // Never let a shared/browser cache store an authenticated response. Paths
  // such as /listings/my and /seller-communities/:id share a prefix with
  // public catalog routes but contain private, per-user data.
  const hasCredentials = Boolean(req.headers.authorization || req.headers.cookie);
  if (req.method === 'GET' && isPublic && !hasCredentials) {
    res.set('Cache-Control', 'public, max-age=60'); // 60s for catalog data
  } else {
    res.set('Cache-Control', 'no-store');
  }
  // Do NOT stamp an ETag here. `res.set('ETag', '')` sent an empty entity tag
  // on every API response — not a valid ETag (RFC 9110 requires a quoted
  // value), and it suppressed Express's own conditional-request handling.
  next();
});

// Global ObjectId param validation: turns invalid IDs into 400 responses
// instead of 500 CastErrors, across every route. Mounted before all
// routers so no route can be reached with a malformed :id-style param
// (see utils/validators.js).
const { assertObjectId, sanitizeQuery } = require('./utils/validators');
app.use('/api', sanitizeQuery);
app.use('/api', assertObjectId);

// ===========================================================================
// Market availability gate (Feature 1) — USA + European countries only.
// Enforced for every /api route EXCEPT the ones a blocked visitor must be
// able to reach: auth (so existing unsupported-country users can still log
// in and see the region message), marketplace config (so the client can
// render the block screen), and public feature config.
// ===========================================================================
const { requireSupportedRegion } = require('./middleware/marketAccess');
const { requireCurrentLegal } = require('./middleware/legalConsent');
app.use('/api', (req, res, next) => {
  if (
    req.path.startsWith('/auth') ||
    req.path.startsWith('/marketplace') ||
    req.path.startsWith('/config') ||
    req.path.startsWith('/legal') ||
    // Admin tooling must stay reachable when the operator is travelling or
    // resolving a market incident from a region we have not launched in. The
    // routes themselves still require a valid admin token.
    req.path.startsWith('/admin')
  ) {
    return next();
  }
  return requireSupportedRegion(req, res, next);
});
// Authenticated sessions must accept the current legal versions before using
// protected API capabilities; public browsing and legal routes remain open.
app.use('/api', requireCurrentLegal);

// API Routes
app.use('/api/auth', require('./routes/auth'));
// Seller identity verification (KYC) and reinstatement requests.
app.use('/api/verification', require('./routes/verification'));
app.use('/api/seller', require('./routes/sellerStatus'));
// Marketplace region endpoints (never region-gated)
app.use('/api/marketplace', require('./routes/marketplace'));
// Public feature flags (Feature 2) — never region-gated so blocked-region
// clients can still read what features they would get.
app.use('/api/config', require('./routes/features'));
// Public, versioned legal documents must remain reachable before login and
// from unsupported-region screens; acceptance endpoints remain authenticated.
app.use('/api/legal', require('./routes/legal'));
// Bulk listing management routes MUST be mounted before main listings route to avoid ID conflict
app.use('/api/listings', require('./routes/bulkListings'));
app.use('/api/listings', require('./routes/listings'));
// Analytics and onboarding routes MUST be mounted before /api/users/:id
// to avoid the users router's /:id catch-all swallowing /me/* paths.
app.use('/api/users/me', require('./routes/analytics'));
app.use('/api/users/me', require('./routes/onboarding'));
app.use('/api/users', require('./routes/users'));
app.use('/api/offers', require('./routes/offers'));
app.use('/api/transactions', require('./routes/transactions'));
app.use('/api/ratings', require('./routes/ratings'));
app.use('/api/messages', require('./routes/messages'));
app.use('/api/wishlist', require('./routes/wishlist'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/pricehistory', require('./routes/pricehistory'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/orders', require('./routes/orderLifecycle'));
app.use('/api/payouts', require('./routes/payouts'));
app.use('/api/shipping', require('./routes/shipping'));
// Boost configuration endpoint (client needs to fetch tier info, fees, etc.)
app.use('/api/boost', require('./routes/boost'));
// Shop Boost routes (Feature 3 — boost whole shop toggle)
app.use('/api/shop-boost', require('./routes/shopBoost'));
// Admin routes (user management, platform oversight)
// Legal counsel policy-pack lifecycle must be mounted before the broader admin
// router, whose adminAuth middleware would reject legal_counsel users.
app.use('/api/admin/legal', require('./routes/legalAdmin'));
// Identity verification review must be mounted before the broader admin router.
app.use('/api/admin/verifications', require('./routes/verificationAdmin'));
app.use('/api/admin', require('./routes/admin'));
// Saved search routes
app.use('/api/saved-searches', require('./routes/savedSearch'));
// Collection / storefront routes
app.use('/api/collections', require('./routes/collections'));
// Size guide routes
app.use('/api/size-guides', require('./routes/sizeGuides'));
// Promo / coupon code routes
app.use('/api/promos', require('./routes/promos'));
// Auction/Bidding System routes (v27.0)
app.use('/api/auctions', require('./routes/auctions'));
// Price Suggestion AI routes (v28.0)
app.use('/api/price-suggestions', require('./routes/priceSuggestions'));
// Cart / Abandoned Cart Recovery routes (v29.0)
app.use('/api/cart', require('./routes/cart'));
// Referral Program routes (v30.0)
app.use('/api/referrals', require('./routes/referrals'));
// Shipping Insurance routes (v31.0)
app.use('/api/shipping-insurance', require('./routes/shippingInsurance'));
// Fraud detection routes
app.use('/api/fraud', require('./routes/fraudDetection'));
// Returns & Refund Management routes
app.use('/api/returns', require('./routes/returns'));
// Escrow service routes (v26.0)
app.use('/api/escrow', require('./routes/escrow'));
// Onboarding routes (client uses the /api/onboarding base path)
app.use('/api/onboarding', require('./routes/onboarding'));
// Parties / Social Selling Events routes (v37.0)
app.use('/api/parties', require('./routes/parties'));
// Recently Viewed Items routes (v38.0)
app.use('/api/recently-viewed', require('./routes/recentlyViewed'));
// Seller Badges / Verification routes (v39.0)
app.use('/api/seller-badges', require('./routes/sellerBadges'));
// Virtual Try-On routes (v41.0)
app.use('/api/virtual-try-on', require('./routes/virtualTryOn'));
// Mobile Experience routes (v42.0)
app.use('/api/mobile', require('./routes/mobile'));
// Community comments routes (v43.0)
app.use('/api/comments', require('./routes/comments'));
// Advanced Search routes (v44.0)
app.use('/api/search', require('./routes/search'));
// Offer Sharing routes (v45.0)
app.use('/api/offer-sharing', require('./routes/offerSharing'));
// AI Stylist routes (v46.0)
app.use('/api/ai-stylist', require('./routes/aiStylist'));
// Live Shopping Events routes (v47.0)
app.use('/api/live-events', require('./routes/liveEvents'));
// AR Showrooms routes (v48.0)
app.use('/api/ar-showrooms', require('./routes/arShowrooms'));
// Social Commerce routes (v49.0)
app.use('/api/social-commerce', require('./routes/socialCommerce'));
// Advanced Analytics routes (v50.0)
app.use('/api/analytics', require('./routes/analytics'));
// Subscription routes (v51.0)
app.use('/api/subscriptions', require('./routes/subscriptions'));
// Cross-Border routes (v52.0)
app.use('/api/cross-border', require('./routes/crossBorder'));
// Trend Forecast routes (v53.0)
app.use('/api/trend-forecast', require('./routes/trendForecast'));
// Video Shopping routes (v54.0)
app.use('/api/video-shopping', require('./routes/videoShopping'));
// Seller Communities routes (v55.0)
app.use('/api/seller-communities', require('./routes/sellerCommunities'));
// Inventory Management routes (v56.0)
app.use('/api/inventory', require('./routes/inventory'));
// Loyalty Program routes (v57.0)
app.use('/api/loyalty', require('./routes/loyalty'));
// Vendors routes (v58.0)
app.use('/api/vendors', require('./routes/vendors'));
// Advanced Shipping routes (v59.0)
// Enterprise API routes (v60.0)
app.use('/api/enterprise', require('./routes/enterpriseApi'));
// Trend Tracking routes (v61.0)
app.use('/api/trends', require('./routes/trends'));
app.use('/api/notifications', require('./routes/notifications'));

// ---------------------------------------------------------------------------
// Deep link verification endpoints (TD-2.4) — must be defined before the
// SPA fallback so Android App Links / iOS Universal Links verification
// fetches resolve to JSON, not index.html. Key-gated: 404 (JSON) until
// ANDROID_SHA256_FINGERPRINTS / IOS_TEAM_ID are set on the deployment.
// ---------------------------------------------------------------------------
app.use(require('./routes/wellKnown'));

// ---------------------------------------------------------------------------
// Health check endpoints (must be defined before the SPA fallback)
// ---------------------------------------------------------------------------
app.get('/health', (req, res) => {
  // Liveness is operational state: never cache it in a CDN or browser.
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'ok' });
});

// Prometheus scrapes this endpoint. It contains only bounded operational
// counters and process uptime; no user, payment-intent, or seller identifiers.
// Optional bearer protection: set METRICS_TOKEN on the deployment to keep the
// operational counters private. Unset keeps the current open behaviour for
// Render scraping. Comparison hashes both sides first so length is not leaked.
const METRICS_TOKEN = process.env.METRICS_TOKEN;
app.get('/metrics', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (METRICS_TOKEN) {
    const provided = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
    if (!crypto.timingSafeEqual(digest(provided), digest(METRICS_TOKEN))) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
  }
  res.type('text/plain; version=0.0.4; charset=utf-8');
  res.send(renderMetrics());
});

const checkMongoReadiness = async () => {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return { ok: false, message: 'MongoDB not connected' };
  }
  try {
    await mongoose.connection.db.admin().ping();
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error.message };
  }
};

// Liveness (`/health`) intentionally stays process-only. Deployments should
// use `/readyz` to decide whether this instance can safely receive traffic.
app.get('/readyz', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const mongo = await checkMongoReadiness();
  if (!mongo.ok) {
    return res.status(503).json({
      status: 'not_ready',
      mongo: 'disconnected',
      // Driver errors can contain host names and topology details; keep those
      // server-side in production.
      message: isProduction ? 'Database unavailable' : mongo.message,
    });
  }
  return res.json({ status: 'ready', mongo: 'connected', uptime: process.uptime() });
});

app.get('/health/mongo', async (req, res) => {
  // Ensure Mongoose is connected before trying to ping.
  if (mongoose.connection.readyState !== 1) {
    const msg = 'MongoDB not connected';
    console.warn('MongoDB health check warning:', msg);
    return res.status(500).json({ status: 'error', message: msg });
  }
  try {
    // `db` is defined when the connection is open.
    await mongoose.connection.db.admin().ping();
    res.json({ status: 'ok', mongo: 'connected' });
  } catch (e) {
    console.error('MongoDB health check failed:', e.message);
    res.status(500).json({ status: 'error', message: e.message });
  }
});

// ---------------------------------------------------------------------------
// Unmatched /api/* requests must fail as JSON, never fall through to the SPA
// shell. Every API router is mounted above this point, so anything arriving
// here has no handler. Without this guard the production SPA catch-all below
// answered such requests with `200 text/html` (the client's index.html),
// which breaks fetch callers that expect a parseable body and silently hides
// typo'd/removed endpoints from monitoring.
// ---------------------------------------------------------------------------
app.use('/api', (req, res) => {
  res.status(404).json({ message: 'Not found' });
});

// Serve static files in production (SPA fallback)
if (process.env.NODE_ENV === 'production') {
  // ============================================================
  // GET /verify-email - Handle email verification via link click
  // This endpoint is hit directly from the verification email URL.
  // It verifies the token (pending user or existing user) and then
  // redirects to the frontend with a success indicator.
  // ============================================================
  app.get('/verify-email', async (req, res, next) => {
    const token = req.query.token;
    // NOTE: never log verification tokens or user documents (PII / credentials)
    if (!token) {
      // No token: serve the branded SPA /verify-email page (not a raw 400) so
      // the React VerifyEmail screen explains the missing/invalid link.
      return sendSpa(res);
    }

    const { verifyEmailToken, VerificationError } = require('./services/emailVerification');
    try {
      // Use the SAME service as /api/auth/verify-email. The old production-only
      // copy created a user without legal consent records and bypassed the
      // referral attribution, so the emailed link produced weaker accounts
      // than the tested API path.
      await verifyEmailToken(token);
      const base = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
      return res.redirect(`${base}/login?verified=1`);
    } catch (error) {
      if (error instanceof VerificationError) {
        // Invalid/expired/suspended: serve the branded SPA so React shows the
        // styled "Verification Failed" state instead of a bare text error.
        return sendSpa(res);
      }
      return next(error);
    }
  });

  // Serve static files in production (SPA fallback)
  app.use(express.static(CLIENT_BUILD_DIR, staticOptions));
  // SPA fallback for client-side routing. Serve index.html for any path that
  // isn't a static asset (React Router handles the rest). Keep this AFTER the
  // static middleware so real JS/CSS/image files are served directly, not
  // rewritten to index.html.
  app.get('*', (req, res, next) => {
    // If the request matches an existing static FILE, let express.static serve
    // it normally (avoids serving stale pages when users hardcode /static/js/...).
    // Must be a real file: the build directory itself also "exists" and must not
    // suppress the no-cache policy on the SPA shell.
    const staticPath = path.join(CLIENT_BUILD_DIR, req.path);
    const isStaticFile = fs.existsSync(staticPath) && fs.statSync(staticPath).isFile();
    if (!isStaticFile) res.set('Cache-Control', 'no-cache');
    // If this is the SPA catch-all and no static file matched, serve index.html.
    if (req.method === 'GET' && !path.extname(req.path)) {
      sendSpa(res);
      return;
    }
    next();
  });
} else {
  // Development root endpoint
  app.get('/', (req, res) => {
    res.json({ message: 'TrendDrop API is running' });
  });
}

// Structured error handler: client mistakes stay 4xx, internal failures are
// logged with a stack but never echoed to the caller in production.
app.use(errorHandler);

// Use a non‑default port to avoid clashes during development and test runs.
// The original default (5000) often remains bound after a test suite crashes,
// causing the server to fail to start. Switching to 5001 provides a clear
// separation and prevents `EADDRINUSE` errors.
const PORT = process.env.PORT || 5001;

// Initialize WebSocket server (only in production/development, not test)
if (process.env.NODE_ENV !== 'test') {
  initializeWebSocket(server);
}

// Only listen when not in test mode (tests import the app directly)
if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = app;
