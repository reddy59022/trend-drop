const mongoose = require('mongoose');
const {
  assertSafeDatabase,
  assertConnectedDatabaseIsSafe,
  parseMongoTarget,
} = require('./dbSafety');

// Connect to MongoDB.
// Precedence:
//   1. MONGO_URI    (production / Render)
//   2. MONGODB_URI  (used by tests and local tooling; the app MUST honor it too so
//                    tests and the app under test always share the same database)
//   3. Local fallback
// In test mode, prefer a dedicated test database so test runs never touch dev data.
// Startup logging below names the database/environment/host (never credentials).
const cleanUri = (uri) => (typeof uri === 'string' ? uri.trim().replace(/^"+|"+$/g, '') : '');

let rawUri = process.env.MONGO_URI || process.env.MONGODB_URI;
if (process.env.NODE_ENV === 'test') {
  // Tests use MONGODB_URI convention; never let tests point at the dev DB name.
  rawUri = cleanUri(process.env.MONGODB_URI);
  if (!rawUri || (rawUri.includes('/trend-drop') && !rawUri.includes('trend-drop-test'))) {
    rawUri = 'mongodb://localhost:27017/trend-drop-test';
  }
}
const mongoUri = cleanUri(rawUri) || 'mongodb://localhost:27017/trend-drop';
const startupTarget = parseMongoTarget(mongoUri);

// Startup visibility: a mis-set MONGO_URI must be obvious in the logs. The host
// and database name are operational facts; credentials are never printed.
if (process.env.NODE_ENV !== 'test') {
  console.log(
    `MongoDB target: database=${startupTarget.database || '(driver default)'} `
    + `environment=${process.env.NODE_ENV || 'development'} host=${startupTarget.host || 'unknown'}`,
  );
}

const RETRY_COUNT = 3;
const RETRY_DELAY_MS = 2000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Connection-level errors (index build failures, socket drops) are emitted on
// the connection EventEmitter — an unhandled 'error' event would crash the
// process. Log them instead; a failed unique-index build (e.g. legacy
// duplicate rows) must degrade to "no index", never to a dead server.
if (mongoose.connection.listenerCount('error') === 0) {
  mongoose.connection.on('error', (err) => {
    console.error('MongoDB connection error (non-fatal):', err && err.message);
  });
}

const connectDB = async () => {
  // Fail closed before anything else: a local process must never reach the
  // production database just because it copied production's connection string.
  // This runs even when another connection is already open (tests import the
  // app after connecting), so the configured URI is always checked.
  try {
    assertSafeDatabase(mongoUri);
  } catch (error) {
    console.error(`FATAL: ${error.message}`);
    throw error;
  }

  if (mongoose.connection.readyState !== 0) {
    // If mongoose is already connected (e.g., a test suite explicitly connected
    // to its own URI), honor the existing connection instead of re-connecting.
    // This prevents `Can't call openUri() on an active connection with
    // different connection strings` across worker-process reuse. The connected
    // database is still checked before the app starts serving.
    assertConnectedDatabaseIsSafe(mongoose.connection);
    return mongoose.connection;
  }

  let lastError;

  for (let attempt = 1; attempt <= RETRY_COUNT; attempt++) {
    try {
      // useNewUrlParser/useUnifiedTopology are Mongoose 7 defaults; passing
      // them is deprecated and may log warnings — rely on the defaults.
      const conn = await mongoose.connect(mongoUri);
      // The URI may omit a database path, in which case the driver opens its
      // own default; verify what was actually opened, not what we asked for.
      try {
        assertConnectedDatabaseIsSafe(conn.connection);
      } catch (error) {
        console.error(`FATAL: ${error.message}`);
        await mongoose.disconnect().catch(() => {});
        throw error;
      }
      // Avoid logging after Jest test teardown (suppress noisy post-test output).
      if (process.env.NODE_ENV !== 'test') {
        console.log(
          `MongoDB Connected: ${conn.connection.host} `
          + `database=${conn.connection.name || '(driver default)'} `
          + `environment=${process.env.NODE_ENV || 'development'}`,
        );
      }
      return conn;
    } catch (error) {
      // A database-identity refusal is permanent: retrying re-dials the same
      // forbidden target and buries the real reason. Surface it immediately.
      if (['PROTECTED_DB_REFUSED', 'DEV_DB_IN_PRODUCTION', 'DATABASE_NAME_REQUIRED'].includes(error.code)) {
        console.error(`FATAL: ${error.message}`);
        throw error;
      }
      lastError = error;
      if (process.env.NODE_ENV !== 'test') {
        console.error(`MongoDB connection attempt ${attempt}/${RETRY_COUNT} failed:`, error.message);
      }
      if (attempt < RETRY_COUNT) {
        await sleep(RETRY_DELAY_MS);
      }
    }
  }

  // All retries exhausted.
  if (process.env.NODE_ENV === 'production') {
    console.error(
      `FATAL: Could not connect to MongoDB after ${RETRY_COUNT} attempts (${mongoUri}). ` +
      'Refusing to start the server without a database. Check MONGO_URI/MONGODB_URI.'
    );
    process.exit(1);
  }

  // Development: surface the error so server.js can handle it (server stays
  // up for health checks, but the failure is visible).
  if (process.env.NODE_ENV !== 'test') {
    console.warn('MongoDB connection failed in development:', lastError.message);
  }
  throw lastError;
};

module.exports = connectDB;
