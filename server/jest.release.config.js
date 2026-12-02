/**
 * Release gate (CI): the country release journeys on mongodb-memory-server.
 *
 * Same suites as `npm run test:release:local`, but the database is the
 * in-memory MongoDB started by the project's globalSetup, so GitHub Actions
 * needs no external service. Run once per market: a fresh globalSetup per run
 * keeps each country's database isolated.
 */
module.exports = {
  rootDir: __dirname,
  testEnvironment: 'node',
  globalSetup: '<rootDir>/jest.globalSetup.js',
  globalTeardown: '<rootDir>/jest.globalTeardown.js',
  testMatch: ['<rootDir>/tests/countries/**/*.release.test.js'],
  setupFilesAfterEnv: ['<rootDir>/tests/local/setup-ci.js'],
  testTimeout: 240000,
  maxWorkers: 1,
  verbose: true,
};
