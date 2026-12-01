/**
 * 49 · Overlay and keyboard contract.
 *
 * The drawer covers the whole phone screen, so it has to behave like an
 * overlay, not like an expanded section: Escape must close it, focus must come
 * back to the button that opened it, and the page behind it must not scroll
 * under the finger. A keyboard user must also be able to bypass the header
 * navigation, and the account popover must close the same way.
 *
 * These rules are invisible in a screenshot and were missing from every other
 * spec: the drawer could only be dismissed by tapping its own X, and flicking
 * the sheet scrolled the page behind it.
 */
const { test, expect } = require('@playwright/test');
const { makeApi, BASE_URL } = require('./helpers');

const PHONE = { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const DESKTOP = { viewport: { width: 1440, height: 900 } };

let buyerToken = '';

test.beforeAll(async () => {
  const api = await makeApi();
  buyerToken = await api.login('jordan');
});

test.describe('49 · overlay and keyboard contract', () => {
  test('S49.1 Escape closes the phone drawer and focus returns to its button', async ({ browser }) => {
    const context = await browser.newContext({ ...PHONE, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('token', t), buyerToken);
    await page.goto('/search');
    await page.waitForSelector('h1');

    const toggle = page.getByRole('button', { name: /toggle menu/i });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.navbar-menu')).toBeVisible();

    await page.keyboard.press('Escape');

    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.navbar-menu')).toBeHidden();
    await expect(toggle).toBeFocused();
    await context.close();
  });

  test('S49.2 the page behind the open drawer does not scroll', async ({ browser }) => {
    const context = await browser.newContext({ ...PHONE, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('token', t), buyerToken);
    await page.goto('/search');
    await page.waitForSelector('h1');

    await page.getByRole('button', { name: /toggle menu/i }).click();
    await expect(page.locator('.navbar-menu')).toBeVisible();

    // A finger drag on the sheet must not move the document underneath it.
    await page.mouse.move(195, 500);
    await page.mouse.wheel(0, 900);
    await page.waitForTimeout(250);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await page.evaluate(() => getComputedStyle(document.body).overflowY)).toBe('hidden');
    await context.close();
  });

  test('S49.3 a keyboard user can skip the header and land in the content', async ({ browser }) => {
    const context = await browser.newContext({ ...DESKTOP, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.goto('/');
    await page.waitForSelector('h1');

    await page.keyboard.press('Tab');
    const skip = page.locator('.skip-to-content');
    await expect(skip).toBeFocused();
    await expect(skip).toBeVisible();

    await page.keyboard.press('Enter');
    await expect(page.locator('#main-content')).toBeFocused();
    await context.close();
  });

  test('S49.5 tapping an account row leaves the drawer closed on the new page', async ({ browser }) => {
    const context = await browser.newContext({ ...PHONE, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('token', t), buyerToken);
    await page.goto('/');
    await page.waitForSelector('h1');

    const toggle = page.getByRole('button', { name: /toggle menu/i });
    await toggle.click();
    await page.getByRole('link', { name: /^transactions$/i }).click();
    await expect(page).toHaveURL(/\/transactions/);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.navbar-menu')).toBeHidden();
    expect(await page.evaluate(() => getComputedStyle(document.body).overflowY)).not.toBe('hidden');
    await context.close();
  });

  test('S49.6 logging out from the drawer closes it and lands signed out', async ({ browser }) => {
    const context = await browser.newContext({ ...PHONE, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('token', t), buyerToken);
    await page.goto('/');
    await page.waitForSelector('h1');

    const toggle = page.getByRole('button', { name: /toggle menu/i });
    await toggle.click();
    await page.getByRole('button', { name: /^logout$/i }).click();

    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate(() => localStorage.getItem('token'))).toBeFalsy();
    expect(await page.evaluate(() => getComputedStyle(document.body).overflowY)).not.toBe('hidden');
    await context.close();
  });

  test('S49.4 Escape closes the desktop account menu', async ({ browser }) => {
    const context = await browser.newContext({ ...DESKTOP, baseURL: BASE_URL });
    const page = await context.newPage();
    await page.addInitScript((t) => localStorage.setItem('token', t), buyerToken);
    await page.goto('/');
    await page.waitForSelector('h1');

    const trigger = page.getByRole('button', { name: /profile menu/i }).first();
    await trigger.click();
    // The wrapper is always on the page; the list it renders is the menu.
    const menu = page.locator('.user-menu .nav-dropdown-menu');
    await expect(menu).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');

    await page.keyboard.press('Escape');

    await expect(menu).toBeHidden();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toBeFocused();
    await context.close();
  });
});
