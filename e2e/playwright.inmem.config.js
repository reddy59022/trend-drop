/**
 * In-memory E2E Playwright config — runs the FULL suite against a locally
 * booted server backed by MongoMemoryServer. Zero dependence on the
 * production database or any external service (Stripe, Cloudinary, etc. are
 * mocked/placeholder). The webServer starts server/e2eServer.js which:
 *   1. Spins up an in-memory MongoDB (mongodb-memory-server)
 *   2. Seeds a faithful replica of production state (users, listings,
 *      transactions, orders, payouts, badges, auctions, promos, ...)
 *   3. Boots the real Express app on port 5001
 *
 * Run:  npm run test:e2e  (uses this config)  OR  npx playwright test --config=e2e/playwright.inmem.config.js
 */
const { defineConfig } = require('@playwright/test');
const path = require('path');

const PORT = 5001;

// One run id for the whole invocation. Workers compute it once at load time, so
// a worker that Playwright restarts mid-suite used to invent a new id, write a
// fresh state file, and make every later spec that reads cross-spec ids (user
// ids, seeded listings) fail as though the suite had just started.
const RUN_ID = process.env.E2E_RUN_ID || `inmem-${Date.now()}`;
process.env.E2E_RUN_ID = RUN_ID;

module.exports = defineConfig({
  testDir: './tests/prod',
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,           // serial: scenario order matters (listings → cart → checkout → lifecycle)
  retries: 0,
  // Paths in a Playwright config resolve relative to THIS file's directory, not
  // the CWD. Prefixing with "e2e/" therefore produced e2e/e2e/reports/…, which
  // is why the generated HTML reports used to be committed to the repo.
  reporter: [['list'], ['html', { outputFolder: './reports/inmem', open: 'never' }]],
  outputDir: './test-results/inmem',

  webServer: {
    command: `node ${path.resolve(__dirname, '../server/e2eServer.js')}`,
    port: PORT,
    timeout: 120_000,
    reuseExistingServer: !process.env.CI,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      E2E_PORT: String(PORT),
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
    { name: 'inmem-e2e', use: { browserName: 'chromium' } },
    // The accessibility gate runs a second time in the dark theme. The theme
    // has its own token values, so a colour that passes on white can still
    // fail on #08081A; the app picks dark from prefers-color-scheme when no
    // theme is saved, so colorScheme alone switches it. Only the axe spec runs
    // here — the rest of the suite is theme-independent.
    {
      name: 'a11y-dark',
      testMatch: /37-a11y\.spec\.js/,
      use: { browserName: 'chromium', colorScheme: 'dark' },
    },
  ],
});