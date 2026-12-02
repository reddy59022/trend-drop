/**
 * Jest config for the country release journeys (Australia, Italy, ...).
 *
 * These suites run against the REAL MongoDB running on the developer's machine
 * (see tests/au/setup.js, tests/it/setup.js) instead of mongodb-memory-server,
 * so the seller/buyer/platform journeys exercise the same driver, indexes and
 * persistence the app uses in production. Database names must contain
 * "trend-drop-test" (config/db.js refuses anything else in test mode).
 *
 * Run one market:  npm run test:au   |   npm run test:it
 * Run all markets: npm run test:local
 */
module.exports = {
  rootDir: __dirname,
  testEnvironment: 'node',
  testMatch: [
    '<rootDir>/tests/au/**/*.test.js',
    '<rootDir>/tests/it/**/*.test.js',
    '<rootDir>/tests/countries/**/*.test.js',
  ],
  setupFilesAfterEnv: ['<rootDir>/tests/local/setup.js'],
  testTimeout: 180000,
  maxWorkers: 1,
  verbose: true,
};
