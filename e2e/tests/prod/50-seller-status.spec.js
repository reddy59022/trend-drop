/**
 * 50 · Seller status, visible at top level.
 *
 * A seller had no single place to answer "is my closet live, and if not why?".
 * The status page, the badge in the account menu and the pill on the dashboard
 * and own profile all read /api/seller/status, which the server computes from
 * the same rows the publishing gate uses.
 *
 * This spec proves the UI renders that live state for two accounts in
 * different situations: a fully set-up seller (E2E Seller) and an account that
 * never onboarded (E2E Admin), plus the phone entry point.
 */
const { test, expect } = require('@playwright/test');
const { makeApi, BASE_URL, IS_PROD } = require('./helpers');

const PHONE = { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const DESKTOP = { viewport: { width: 1440, height: 900 } };

const tokens = {};

test.beforeAll(async () => {
  const api = await makeApi();
  tokens.alex = await api.login('alex');
  tokens.jordan = await api.login('jordan');
});

test.describe('50 · seller status', () => {
  test('S50.1 a ready seller sees a green status, the visibility message and live counts', async ({ browser }) => {
    const context = await browser.newContext({ ...DESKTOP, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('token', t), tokens.alex);
    await page.goto('/seller/status');
    await expect(page.getByRole('heading', { name: /seller status/i })).toBeVisible();
    await expect(page.locator('.seller-status-chip')).toHaveText(/ready to sell/i);
    await expect(page.locator('.seller-status-banner')).toContainText(/visible to buyers/i);

    // Onboarding and trust window are always on the page, with real numbers.
    await expect(page.getByRole('progressbar', { name: /onboarding progress/i })).toHaveAttribute('aria-valuenow', '100');
    await expect(page.locator('.seller-status-card').filter({ hasText: /trust window/i })).toContainText(/\d+ of 5 orders/);
    await expect(page.locator('.seller-status-card').filter({ hasText: /trust window/i })).toContainText(/first 20 orders/);
    await expect(page.getByRole('button', { name: /refresh seller status/i })).toBeVisible();
    await context.close();
  });

  test('S50.2 an account that never onboarded sees the warning and what blocks it', async ({ browser }) => {
    test.skip(IS_PROD, 'the production account set has no never-onboarded user');

    const context = await browser.newContext({ ...DESKTOP, baseURL: BASE_URL });
    const page = await context.newPage();
    const adminToken = await makeApi().then((api) => api.login('admin'));
    await page.addInitScript((t) => localStorage.setItem('token', t), adminToken);
    await page.goto('/seller/status');

    await expect(page.locator('.seller-status-chip')).toHaveText(/setup incomplete/i);
    await expect(page.locator('.seller-status-banner')).toContainText(/cannot see your listings/i);
    await expect(page.locator('body')).toContainText(/finish seller onboarding/i);
    const value = await page.getByRole('progressbar', { name: /onboarding progress/i }).getAttribute('aria-valuenow');
    expect(Number(value)).toBeLessThan(100);
    await context.close();
  });

  test('S50.3 the phone drawer reaches seller status in one tap', async ({ browser }) => {
    const context = await browser.newContext({ ...PHONE, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('token', t), tokens.alex);
    await page.goto('/');
    await page.waitForSelector('h1');

    await page.getByRole('button', { name: /toggle menu/i }).click();
    await page.getByRole('link', { name: /seller status/i }).click();

    await expect(page).toHaveURL(/\/seller\/status/);
    await expect(page.getByRole('heading', { name: /seller status/i })).toBeVisible();
    await expect(page.locator('.seller-status-chip')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await context.close();
  });

  test('S50.4 the dashboard pill is top level, colour coded and explains itself', async ({ browser }) => {
    const context = await browser.newContext({ ...DESKTOP, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('token', t), tokens.alex);
    await page.goto('/seller-dashboard');

    const pill = page.getByRole('link', { name: /seller status:/i }).first();
    await expect(pill).toBeVisible();
    await expect(pill).toHaveAttribute('href', '/seller/status');
    await expect(pill).toHaveAttribute('title', /listings are visible to buyers/i);
    await context.close();
  });

  test('S50.5 the member sees the pill on their own profile', async ({ browser }) => {
    const context = await browser.newContext({ ...DESKTOP, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('token', t), tokens.alex);
    const api = await makeApi();
    const me = await api.req('get', '/api/users/me', { token: tokens.alex });
    const id = me.data?.user?._id || me.data?._id || me.data?.id;
    expect(id, 'the signed-in user id is needed to open the own profile').toBeTruthy();

    await page.goto(`/profile/${id}`);
    await expect(page.getByRole('link', { name: /seller status:/i }).first()).toBeVisible();
    await context.close();
  });

  test('S50.6 refresh reflects the server instead of a cached value', async ({ browser }) => {
    const context = await browser.newContext({ ...DESKTOP, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('token', t), tokens.alex);
    await page.goto('/seller/status');
    await expect(page.locator('.seller-status-chip')).toHaveText(/ready to sell/i);

    const [response] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith('/api/seller/status')),
      page.getByRole('button', { name: /refresh seller status/i }).click(),
    ]);
    expect(response.status()).toBe(200);
    expect(response.headers()['cache-control'] || '').toMatch(/no-store/);
    await expect(page.locator('.seller-status-chip')).toHaveText(/ready to sell/i);
    await context.close();
  });
});
