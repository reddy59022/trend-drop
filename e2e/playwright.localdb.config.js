/**
 * Local-database E2E Playwright config — the SAME full suite as
 * playwright.inmem.config.js, but the harness (server/e2eServer.js) talks to a
 * real MongoDB server on this machine instead of MongoMemoryServer.
 *
 * Setup (macOS):
 *   brew tap mongodb/brew && brew install mongodb-community@7.0
 *   scripts/local-mongo.sh start                   # forks mongod on :27017
 *
 * Run:
 *   npm run test:e2e:localdb                       # mongodb://127.0.0.1:27017
 *   E2E_MONGO_URI=mongodb://127.0.0.1:27018 npm run test:e2e:localdb
 *
 * The harness drops and re-seeds the `trenddrop-e2e` database on that server,
 * so the run always starts from the same state the in-memory run gets. It never
 * touches any other database on the server.
 *
 * The database is only the target of this config: the specs themselves are the
 * same files CI runs in-memory (e2e/tests/prod), which is why a green local-db
 * run and a green CI run cover the same feature set.
 */
const { defineConfig } = require('@playwright/test');
const path = require('path');

const PORT = 5003;
const MONGO_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27017';

// Stable per invocation: a restarted worker must reuse the same state file.
const RUN_ID = process.env.E2E_RUN_ID || `localdb-${Date.now()}`;
process.env.E2E_RUN_ID = RUN_ID;

module.exports = defineConfig({
  testDir: './tests/prod',
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { outputFolder: './reports/localdb', open: 'never' }]],
  outputDir: './test-results/localdb',

  webServer: {
    command: `node ${path.resolve(__dirname, '../server/e2eServer.js')}`,
    port: PORT,
    timeout: 120_000,
    // Never reuse: a stale server would keep an old seed and point at the wrong
    // database, and this config exists precisely to prove storage behaviour.
    reuseExistingServer: false,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      E2E_PORT: String(PORT),
      E2E_MONGO_URI: MONGO_URI,
      E2E_RUN_ID: RUN_ID,
    },
  },

  use: {
    baseURL: `http://localhost:${PORT}`,
    headless: true,
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
  },

  projects: [
    { name: 'localdb-e2e', use: { browserName: 'chromium' } },
    // Same second pass the in-memory config runs: the axe gate in dark mode.
    {
      name: 'a11y-dark',
      testMatch: /37-a11y\.spec\.js/,
      use: { browserName: 'chromium', colorScheme: 'dark' },
    },
  ],
});
