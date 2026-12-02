/**
 * Jest config for the Australia release journey.
 *
 * Unlike the unit/integration config, this suite runs against a REAL MongoDB on
 * the developer's machine (mongodb://127.0.0.1:27017/trend-drop-test-au) instead
 * of mongodb-memory-server, so the full seller/buyer/platform journeys exercise
 * the same driver, indexes and persistence the app uses in production. The
 * database name must contain "trend-drop-test" (config/db.js refuses anything
 * else in test mode) and the setup file points MONGODB_URI at it before the app
 * is imported.
 *
 * Run with: npm run test:au
 */
module.exports = {
  rootDir: __dirname,
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/au/**/*.test.js'],
  setupFilesAfterEnv: ['<rootDir>/tests/au/setup.js'],
  testTimeout: 180000,
  maxWorkers: 1,
  verbose: true,
};
