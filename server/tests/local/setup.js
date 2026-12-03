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

// CI/GitHub Actions runs the same journeys on mongodb-memory-server (started by
// jest.release.config.js's globalSetup, which hands the URI over through a
// cache file). Locally they run against the developer's real MongoDB.
const fs = require('fs');
const path = require('path');
const MEMORY_URI_FILE = path.join(__dirname, '..', '..', 'node_modules', '.cache', 'trenddrop-test-mongo-uri');
let memoryUri = '';
if (process.env.RELEASE_MEMORY_DB === '1') {
  try {
    memoryUri = fs.readFileSync(MEMORY_URI_FILE, 'utf8').trim();
  } catch (error) {
    throw new Error(`Release CI needs the in-memory MongoDB URI file at ${MEMORY_URI_FILE}: ${error.message}`);
  }
  if (!memoryUri) throw new Error('Release CI found an empty in-memory MongoDB URI file');
}

// Under the release config the URI comes from the cache file above. Suites in
// tests/ that also import this file (payout currency, country release e2e)
// run inside the ordinary in-memory suite too, where jest.setup.js has already
// exported the MongoMemoryServer URI — use it instead of a localhost mongod the
// CI runner does not have. jest.local.js leaves both unset, so the developer's
// real MongoDB is still the fallback there.
const LOCAL_URI = memoryUri
  || process.env.LOCAL_E2E_MONGODB_URI
  || process.env.MONGODB_URI
  || process.env.MONGO_URI
  || 'mongodb://127.0.0.1:27017/trend-drop-test-local';

if (!/trend-drop-test/.test(LOCAL_URI)) {
  throw new Error(`Release e2e refuses to run against non-test database: ${LOCAL_URI}`);
}
process.env.MONGODB_URI = LOCAL_URI;
process.env.MONGO_URI = LOCAL_URI;

module.exports = { LOCAL_URI };
