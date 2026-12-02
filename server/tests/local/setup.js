/**
 * Environment for the country release journeys (AU, IT, ...).
 *
 * Runs before every test file in jest.local.js and BEFORE the app is imported,
 * so connectDB() opens the MongoDB running on this Mac. This deliberately does
 * not start mongodb-memory-server: the point is the developer's real database,
 * with the same driver, indexes and persistence as production.
 *
 * Safety: the database name contains "trend-drop-test", which config/dbSafety
 * and config/db.js both require before a database may be dropped/cleared.
 * Nothing outside that name is ever opened or dropped.
 */
process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = 'fallback_secret_change_me';
// Keep the Stripe SDK uninitialised so /payments/test-confirm uses the hermetic
// mock intent registry (a real card authorisation is not possible here).
process.env.SKIP_STRIPE_INIT = 'true';

const LOCAL_URI = process.env.LOCAL_E2E_MONGODB_URI
  || 'mongodb://127.0.0.1:27017/trend-drop-test-local';

if (!/trend-drop-test/.test(LOCAL_URI)) {
  throw new Error(`Release e2e refuses to run against non-test database: ${LOCAL_URI}`);
}
process.env.MONGODB_URI = LOCAL_URI;
process.env.MONGO_URI = LOCAL_URI;

module.exports = { LOCAL_URI };
