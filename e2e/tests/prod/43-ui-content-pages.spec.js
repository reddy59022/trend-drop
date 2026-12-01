/**
 * 43 · Content and tab interactions on pages the route sweep only mounts.
 *
 * Auctions (tab filter), the help centre (FAQ disclosure) and the legal centre
 * (document rendering) are read-mostly screens, so the meaningful browser
 * assertion is the interaction itself, not a write.
 */
const { test, expect } = require('@playwright/test');
const { makeApi, BASE_URL } = require('./helpers');
const { login } = require('../../helpers');

const BUYER = { email: 'e2e-buyer@trenddrop.test', password: 'E2ePass123!' };

test.describe('43 · content page interactions', () => {
  let api;
  let context;
  let page;

  test.beforeAll(async ({ browser }) => {
    api = await makeApi();
    context = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    await login(page, BUYER);
  });

  test.afterAll(async () => {
    if (context) await context.close();
    if (api) await api.dispose();
  });

  test('S43.1 auctions filter Active, Upcoming and Ended', async () => {
    await page.goto('/auctions');
    const tabs = page.locator('.auction-tabs button');
    await expect(tabs.first()).toBeVisible({ timeout: 20_000 });
    for (const label of ['Active', 'Upcoming', 'Ended']) {
      const tab = tabs.filter({ hasText: label }).first();
      await tab.click();
      await expect(tab).toHaveClass(/active/);
    }
  });

  test('S43.2 help centre FAQ rows expand', async () => {
    await page.goto('/help');
    const faq = page.locator('details').first();
    await expect(faq).toBeVisible({ timeout: 20_000 });
    await expect(faq).not.toHaveAttribute('open', '');
    await faq.locator('summary, .faq-question, summary *').first().click();
    await expect(faq).toHaveAttribute('open', '');
    await expect(faq).toContainText(/./);
  });

  test('S43.3 help centre quick links navigate to the linked screen', async () => {
    await page.goto('/help');
    const card = page.locator('a.glass-card').first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    const href = await card.getAttribute('href');
    await card.click();
    await expect(page).toHaveURL(new RegExp(href.replace(/[/?]/g, '\\$&')));
    await expect(page.locator('main#main-content')).toContainText(/./);
  });

  test('S43.4 legal centre opens a document with its sections', async () => {
    await page.goto('/legal');
    const docLink = page.locator('a[href*="/legal/"]').first();
    await expect(docLink).toBeVisible({ timeout: 20_000 });
    const href = await docLink.getAttribute('href');
    await docLink.click();
    await expect(page).toHaveURL(new RegExp('/legal/'));
    const main = page.locator('main#main-content');
    await expect(main).toContainText(/terms|privacy|cookies|returns|seller|buyer/i, { timeout: 20_000 });
    expect(await page.title()).not.toContain('Page not found');
    expect(href).toContain('/legal/');
  });
});
