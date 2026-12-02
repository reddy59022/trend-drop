/**
 * Environment for the Australia release journey.
 *
 * Runs before every test file in this config and BEFORE the app is imported, so
 * connectDB() opens the local MongoDB the developer is running on the Mac. This
 * file deliberately does not touch mongodb-memory-server (the default jest
 * setup starts one); the point of this suite is the real local database.
 *
 * Safety: the database name contains "trend-drop-test", which config/dbSafety
 * and config/db.js both require for a dropped/cleared test database. Nothing
 * outside that name is ever opened or dropped.
 */
const path = require('path');

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = 'fallback_secret_change_me';
// Keep the Stripe SDK uninitialised so /payments/test-confirm uses the hermetic
// mock intent registry (a real card authorisation is not possible in CI).
process.env.SKIP_STRIPE_INIT = 'true';

const LOCAL_URI = process.env.AU_E2E_MONGODB_URI
  || 'mongodb://127.0.0.1:27017/trend-drop-test-au';

if (!/trend-drop-test/.test(LOCAL_URI)) {
  // Never let a mistyped URI point the clearing hooks at a real database.
  throw new Error(`AU e2e refuses to run against non-test database: ${LOCAL_URI}`);
}
process.env.MONGODB_URI = LOCAL_URI;
process.env.MONGO_URI = LOCAL_URI;

// The app's legal-consent gate is bypassed in NODE_ENV=test; the AU marketplace
// gate is asserted explicitly in the suite through /api/marketplace/status.
module.exports = { LOCAL_URI, repoRoot: path.join(__dirname, '..', '..') };
