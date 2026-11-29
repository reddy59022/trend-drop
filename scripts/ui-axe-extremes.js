#!/usr/bin/env node
/**
 * Accessibility sweep at the two device extremes.
 *
 * The regular a11y gate runs at a single desktop viewport. Layout and target
 * size change with the viewport, so this runs axe at 320px (smallest phone
 * worth supporting) and 2560px (largest common desktop) over the same routes.
 *
 * Usage: node scripts/ui-axe-extremes.js --base http://localhost:5001
 */
const { chromium } = require('@playwright/test');
const { AxeBuilder } = require('@axe-core/playwright');

const argv = process.argv.slice(2);
const flag = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const BASE = flag('base', 'http://localhost:3000').replace(/\/$/, '');
const WIDTHS = flag('widths', '320,2560').split(',').map(Number);
const USER = { email: 'e2e-buyer@trenddrop.test', password: 'E2ePass123!' };

const ROUTES = [
  ['home', '/'],
  ['search', '/search?q=jacket'],
  ['cart', '/cart'],
  ['seller-dashboard', '/seller-dashboard'],
  ['settings', '/settings'],
  ['help', '/help'],
  ['login', '/login'],
  ['legal', '/legal'],
];

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();

  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(700);
  await page.locator('input[placeholder="you@example.com"]').fill(USER.email);
  await page.locator('input[placeholder="Enter your password"]').fill(USER.password);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await page.waitForTimeout(2500);

  let total = 0;
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width <= 414 ? 740 : 900 });
    for (const [name, route] of ROUTES) {
      await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1200);
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      const violations = results.violations.filter((v) => v.id !== 'region');
      total += violations.length;
      console.log(`${violations.length ? 'FAIL' : 'ok  '} ${width} ${name}${violations.length ? ` — ${violations.length}` : ''}`);
      for (const v of violations) {
        console.log(`      ${v.id} (${v.impact}): ${v.nodes.length} node(s) — ${v.nodes[0].target.join(' ')}`);
      }
    }
  }
  await browser.close();
  console.log(`\n${total} violation group(s) across ${WIDTHS.length} viewports.`);
  process.exit(total ? 1 : 0);
})();
