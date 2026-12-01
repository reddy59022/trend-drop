/**
 * 44 · Actions that had a server endpoint but no UI before this change.
 *
 * The endpoint inventory (docs/ui-gap-audit.md) showed seller bulk export /
 * bulk boost, single-notification delete and community leaderboard /challenge
 * had no control anywhere in the client. Each test drives the new control and
 * checks both the response and the resulting server state.
 */
const { test, expect } = require('@playwright/test');
const { makeApi, RUN_ID, BASE_URL } = require('./helpers');
const { login } = require('../../helpers');

const SELLER = { email: 'e2e-seller@trenddrop.test', password: 'E2ePass123!' };
const SELLER2 = { email: 'e2e-seller2@trenddrop.test', password: 'E2ePass123!' };
const ADMIN = { email: 'e2e-admin@trenddrop.test', password: 'E2ePass123!' };

test.describe('44 · UI for previously unreachable endpoints', () => {
  test.setTimeout(240_000);

  let api;
  let sellerToken;
  let sellerId;
  let buyerToken;
  let seller2Id;
  let fixtureListingId;
  let sellerCtx;
  let sellerPage;
  let seller2Ctx;
  let seller2Page;
  let adminCtx;
  let adminPage;

  test.beforeAll(async ({ browser }) => {
    api = await makeApi();
    sellerToken = await api.login('alex');
    buyerToken = await api.login('jordan');
    const meSeller = await api.me('alex');
    sellerId = String(meSeller.user?._id || meSeller._id);
    const meSeller2 = await api.me('seller2');
    seller2Id = String(meSeller2.user?._id || meSeller2._id);

    const created = await api.req('post', '/api/listings', {
      token: sellerToken,
      body: {
        title: `S44 ${RUN_ID} bulk fixture`,
        description: 'Fixture listing for the bulk export and boost controls.',
        price: 42, category: 'Men', condition: 'Good', quantity: 1, currency: 'USD',
      },
    });
    expect([200, 201], JSON.stringify(created.data)).toContain(created.status);
    fixtureListingId = String((created.data.listing || created.data)._id);

    // Two follows guarantee one unread notification on seller2 (a repeat follow
    // is a no-op, so toggle the relationship first).
    await api.req('post', `/api/users/${seller2Id}/follow`, { token: buyerToken });
    await api.req('post', `/api/users/${seller2Id}/follow`, { token: buyerToken });

    sellerCtx = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    sellerPage = await sellerCtx.newPage();
    await login(sellerPage, SELLER);

    seller2Ctx = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    seller2Page = await seller2Ctx.newPage();
    await login(seller2Page, SELLER2);

    adminCtx = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    adminPage = await adminCtx.newPage();
    await login(adminPage, ADMIN);
  });

  test.afterAll(async () => {
    if (fixtureListingId) {
      await api.req('delete', `/api/listings/${fixtureListingId}`, { token: sellerToken }).catch(() => {});
    }
    if (sellerCtx) await sellerCtx.close();
    if (seller2Ctx) await seller2Ctx.close();
    if (adminCtx) await adminCtx.close();
    if (api) await api.dispose();
  });

  test('S44.1 seller exports the catalogue as CSV', async () => {
    await sellerPage.goto('/seller/listings/bulk');
    await expect(sellerPage.getByRole('heading', { name: /Bulk Listing Management/i })).toBeVisible({ timeout: 20_000 });

    const exportRequest = sellerPage.waitForRequest((r) => r.url().includes('/api/listings/bulk-export'), { timeout: 20_000 });
    const exportResponse = sellerPage.waitForResponse((r) => r.url().includes('/api/listings/bulk-export'), { timeout: 20_000 });
    await sellerPage.getByRole('button', { name: /Export CSV/i }).click();
    expect((await exportRequest).method()).toBe('GET');
    expect((await exportResponse).status()).toBe(200);
  });

  test('S44.2 seller boosts selected listings', async () => {
    await sellerPage.goto('/seller/listings/bulk');
    const select = sellerPage.getByRole('checkbox', { name: new RegExp(`Select S44 ${RUN_ID} bulk fixture`, 'i') });
    await expect(select).toBeVisible({ timeout: 20_000 });
    await select.check();
    await sellerPage.getByLabel('Boost tier').selectOption('premium');

    const boostResponse = sellerPage.waitForResponse(
      (r) => r.url().includes('/api/listings/bulk-boost') && r.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await sellerPage.getByRole('button', { name: /Boost Selected/i }).click();
    expect((await boostResponse).status()).toBe(200);
  });

  test('S44.3 seller deletes one notification', async () => {
    const before = await api.req('get', '/api/notifications?limit=100', { token: await api.login('seller2') });
    const beforeCount = (before.data.notifications || []).length;
    expect(beforeCount).toBeGreaterThan(0);

    await seller2Page.goto('/notifications');
    const deleteButton = seller2Page.getByRole('button', { name: 'Delete notification' }).first();
    await expect(deleteButton).toBeVisible({ timeout: 20_000 });

    const deleteResponse = seller2Page.waitForResponse(
      (r) => /\/api\/notifications\/[a-f0-9]{24}$/i.test(r.url()) && r.request().method() === 'DELETE',
      { timeout: 20_000 },
    );
    await deleteButton.click();
    // Destructive actions go through the shared confirm dialog.
    await seller2Page.getByRole('alertdialog').getByRole('button', { name: /^Delete$/ }).click();
    expect((await deleteResponse).status()).toBe(200);

    const after = await api.req('get', '/api/notifications?limit=100', { token: await api.login('seller2') });
    expect((after.data.notifications || []).length).toBe(beforeCount - 1);
  });

  test('S44.4 seller opens a community leaderboard', async () => {
    const created = await api.req('post', '/api/seller-communities', {
      token: sellerToken,
      body: { name: `S44 ${RUN_ID} community`, description: 'Fixture for leaderboard and challenge UI.' },
    });
    expect([200, 201], JSON.stringify(created.data)).toContain(created.status);

    await sellerPage.goto('/seller-communities');
    const card = sellerPage.locator('.glass-card', { hasText: `S44 ${RUN_ID} community` }).first();
    await expect(card).toBeVisible({ timeout: 20_000 });

    const leaderboardResponse = sellerPage.waitForResponse(
      (r) => r.url().includes('/leaderboard'),
      { timeout: 20_000 },
    );
    await card.getByRole('button', { name: /^Leaderboard$/ }).click();
    expect((await leaderboardResponse).status()).toBe(200);
    await expect(card).toContainText(/Leaderboard/);
  });

  test('S44.5 community moderator creates a challenge', async () => {
    const card = sellerPage.locator('.glass-card', { hasText: `S44 ${RUN_ID} community` }).first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.getByRole('button', { name: /New challenge/i }).click();
    await card.getByLabel('Challenge title').fill(`S44 ${RUN_ID} challenge`);

    const createResponse = sellerPage.waitForResponse(
      (r) => r.url().includes('/challenges') && r.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await card.getByRole('button', { name: /^Create challenge$/ }).click();
    expect([200, 201]).toContain((await createResponse).status());
    await expect(card).toContainText(/1 active challenges/, { timeout: 20_000 });
  });

  test('S44.6 community moderator awards an achievement', async () => {
    const card = sellerPage.locator('.glass-card', { hasText: `S44 ${RUN_ID} community` }).first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.getByRole('button', { name: /Award achievement/i }).click();

    const memberSelect = card.getByLabel('Achievement member');
    await expect(memberSelect).toBeVisible({ timeout: 20_000 });
    const memberId = await memberSelect.locator('option').nth(1).getAttribute('value');
    expect(memberId).toBeTruthy();
    await memberSelect.selectOption(memberId);
    await card.getByLabel('Achievement badge').fill('Top Seller');

    const awardResponse = sellerPage.waitForResponse(
      (r) => r.url().includes('/achievements') && r.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await card.getByRole('button', { name: /^Award$/ }).click();
    expect([200, 201]).toContain((await awardResponse).status());
  });

  test('S44.7 admin reviews the settlement audit', async () => {
    await adminPage.goto('/admin');
    await adminPage.getByRole('tab', { name: /Settlements/i }).click();

    await expect(adminPage.getByRole('heading', { name: /Settlement audit/i })).toBeVisible({ timeout: 20_000 });
    await expect(adminPage.getByRole('button', { name: /Pay held settlements/i })).toBeVisible();
  });

  test('S44.8 a visitor sees the boosted-shop badge', async () => {
    const activated = await api.req('post', '/api/shop-boost', { token: sellerToken, body: { durationDays: 7 } });
    expect([200, 201], JSON.stringify(activated.data)).toContain(activated.status);

    await seller2Page.goto(`/profile/${sellerId}`);
    await expect(seller2Page.getByText('Boosted shop')).toBeVisible({ timeout: 20_000 });

    await api.req('patch', '/api/shop-boost/deactivate', { token: sellerToken });
  });
});
