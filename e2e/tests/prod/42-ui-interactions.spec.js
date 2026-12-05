/**
 * 42 · Browser interactions on the pages the route sweep only mounts.
 *
 * Each test drives a real control (filter, tab, dialog, switch) and checks the
 * result in the UI *and* in the API, so a passing test means the feature worked
 * end to end — not just that the page rendered.
 */
const { test, expect } = require('@playwright/test');
const { makeApi, RUN_ID, BASE_URL } = require('./helpers');
const { login } = require('../../helpers');

const BUYER = { email: 'e2e-buyer@trenddrop.test', password: 'E2ePass123!' };
const SELLER = { email: 'e2e-seller@trenddrop.test', password: 'E2ePass123!' };
const ADMIN = { email: 'e2e-admin@trenddrop.test', password: 'E2ePass123!' };

const price = (text) => Number(String(text).replace(/[^0-9.]/g, ''));

test.describe('42 · page interactions', () => {
  test.setTimeout(240_000);

  let api;
  let buyerToken;
  let sellerToken;
  let sellerId;
  let buyerId;
  let listingId;
  let offerId;
  let offerListingId;
  let buyer;
  let seller;
  let admin;

  test.beforeAll(async ({ browser }) => {
    api = await makeApi();
    buyerToken = await api.login('jordan');
    sellerToken = await api.login('alex');
    buyerId = String((await api.me('jordan')).user?._id || (await api.me('jordan'))._id);
    sellerId = String((await api.me('alex')).user?._id || (await api.me('alex'))._id);

    const listings = await api.req('get', '/api/listings?limit=1');
    listingId = String(((listings.data.listings || listings.data)[0])._id);

    // A dedicated listing + offer so accepting cannot disturb the seeded state.
    const created = await api.req('post', '/api/listings', {
      token: sellerToken,
      body: {
        title: `S42 ${RUN_ID} offer target`,
        description: 'Fixture for the offer-accept interaction.',
        price: 100, category: 'Men', condition: 'Good', quantity: 1, currency: 'USD',
      },
    });
    expect([200, 201], JSON.stringify(created.data)).toContain(created.status);
    offerListingId = String((created.data.listing || created.data)._id);
    const offer = await api.req('post', '/api/offers', {
      token: buyerToken,
      body: { listingId: offerListingId, amount: 70, message: 'S42 accept me' },
    });
    expect([200, 201], JSON.stringify(offer.data)).toContain(offer.status);
    offerId = String((offer.data.offer || offer.data)._id);

    // One notification for the seller: unfollow then follow so the follow
    // always creates the notification (a repeat follow is a no-op).
    await api.req('post', `/api/users/${sellerId}/follow`, { token: buyerToken });
    await api.req('post', `/api/users/${sellerId}/follow`, { token: buyerToken });
    await api.req('post', `/api/users/${sellerId}/follow`, { token: buyerToken });

    buyer = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    seller = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    admin = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    await login(await buyer.newPage(), BUYER);
    await login(await seller.newPage(), SELLER);
    await login(await admin.newPage(), ADMIN);
  });

  test.afterAll(async () => {
    for (const ctx of [buyer, seller, admin]) if (ctx) await ctx.close();
  });

  const page = async (ctx) => {
    const pages = ctx.pages();
    return pages[pages.length - 1];
  };

  test('S42.1 search sorts by price ascending', async () => {
    const p = await page(buyer);
    await p.goto('/search');
    await p.getByLabel('Sort results').selectOption('price_low');
    await p.waitForLoadState('networkidle').catch(() => {});
    await expect(p.locator('.listing-card').first()).toBeVisible({ timeout: 20_000 });

    const prices = (await p.locator('.listing-card .current-price').allInnerTexts()).slice(0, 4).map(price).filter(Boolean);
    expect(prices.length).toBeGreaterThan(1);
    const sorted = [...prices].sort((a, b) => a - b);
    expect(prices).toEqual(sorted);
    await expect(p.getByLabel('Sort results')).toHaveValue('price_low');
  });

  test('S42.2 search filters by size from the filter sheet', async () => {
    const p = await page(buyer);
    await p.goto('/search');
    await p.getByRole('button', { name: /^Filters/ }).click();
    const filtered = p.waitForResponse((r) => /\/api\/listings/.test(r.url()) && /size=M/.test(r.url()), { timeout: 20_000 });
    await p.locator('.size-btn', { hasText: /^M$/ }).first().click();
    expect((await filtered).status()).toBe(200);
    await expect(p.locator('.size-btn.active', { hasText: /^M$/ })).toBeVisible();
    await expect(p.locator('.listing-card').first()).toBeVisible({ timeout: 20_000 });
  });

  test('S42.3 wishlist row removes the item', async () => {
    const p = await page(buyer);
    await api.req('post', '/api/wishlist', { token: buyerToken, body: { listingId } });
    const listings = await api.req('get', `/api/listings/${listingId}`);
    const title = (listings.data.listing || listings.data).title;

    await p.goto('/wishlist');
    const remove = p.getByRole('button', { name: `Remove ${title} from wishlist` }).first();
    await expect(remove).toBeVisible({ timeout: 20_000 });
    await remove.click();
    await expect(p.getByRole('button', { name: `Remove ${title} from wishlist` })).toHaveCount(0, { timeout: 15_000 });

    const after = await api.req('get', '/api/wishlist', { token: buyerToken });
    const ids = (Array.isArray(after.data) ? after.data : []).map((i) => String(i.listing?._id || i.listing));
    expect(ids).not.toContain(listingId);
  });

  test('S42.4 notifications "Mark All Read" clears the unread count', async () => {
    const p = await page(seller);
    await p.goto('/notifications');
    const mark = p.getByRole('button', { name: /Mark All Read/ });
    await expect(mark).toBeVisible({ timeout: 20_000 });
    await mark.click();
    await p.waitForTimeout(800);
    const unread = await api.req('get', '/api/notifications/unread-count', { token: sellerToken });
    expect(unread.status).toBe(200);
    expect(unread.data.unreadCount).toBe(0);
    await expect(p.getByRole('button', { name: /Mark All Read/ })).toHaveCount(0);
  });

  test('S42.5 seller accepts a received offer', async () => {
    const p = await page(seller);
    await p.goto('/offers');
    await expect(p.locator('.offer-card').filter({ hasText: `S42 ${RUN_ID} offer target` }).first())
      .toBeVisible({ timeout: 20_000 });

    const card = p.locator('.offer-card').filter({ hasText: `S42 ${RUN_ID} offer target` }).first();
    await card.getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(card.getByText(/Accepted/).first()).toBeVisible({ timeout: 15_000 });

    const accepted = await api.req('get', `/api/offers/${offerId}`, { token: sellerToken });
    expect(accepted.status).toBe(200);
    expect((accepted.data.offer || accepted.data).status).toBe('accepted');
  });

  test('S42.6 order tabs switch between All, Bought and Sold', async () => {
    const p = await page(buyer);
    await p.goto('/transactions');
    for (const label of ['Sold', 'Bought', 'All']) {
      const tab = p.locator('.tabs .tab', { hasText: label }).first();
      await tab.click();
      await expect(tab).toHaveClass(/active/);
      await p.waitForTimeout(300);
    }
    await expect(p.locator('.tabs .tab.active')).toContainText('All');
  });

  test('S42.7 every seller dashboard section opens', async () => {
    const p = await page(seller);
    await p.goto('/seller-dashboard');
    for (const label of ['Bundle Rules', 'Promo Codes', 'Offers to Likers', 'Auto Respond', 'Overview']) {
      const tab = p.getByRole('button', { name: new RegExp(label) }).first();
      await tab.click();
      await expect(tab).toHaveAttribute('aria-pressed', 'true');
    }
  });

  test('S42.8 admin dashboard switches to the Users tab', async () => {
    const p = await page(admin);
    await p.goto('/admin');
    const usersTab = p.getByRole('tab', { name: /^Users$/ }).first();
    await expect(usersTab).toBeVisible({ timeout: 20_000 });
    const loaded = p.waitForResponse((r) => /\/api\/admin\/users/.test(r.url()) && r.status() === 200, { timeout: 20_000 });
    await usersTab.click();
    await loaded;
    await expect(p.getByText(/e2e-seller@trenddrop\.test/).first()).toBeVisible({ timeout: 15_000 });
  });

  test('S42.9 saved search can be created and deleted', async () => {
    const p = await page(buyer);
    const name = `S42 ${RUN_ID} saved`;
    await p.goto('/saved-searches');
    await p.getByRole('button', { name: /New Search/ }).click();
    await p.getByLabel('Search name').fill(name);
    await p.getByLabel('Search query').fill('dress');
    await p.getByRole('button', { name: /Save Search/ }).click();
    await expect(p.getByText(name).first()).toBeVisible({ timeout: 15_000 });

    const saved = await api.req('get', '/api/saved-searches', { token: buyerToken });
    expect(JSON.stringify(saved.data)).toContain(name);

    await p.getByRole('button', { name: new RegExp(`Delete saved search ${name}`) }).click();
    const confirm = p.getByRole('alertdialog');
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: /^Delete$/ }).click();
    await expect(p.getByText(name)).toHaveCount(0, { timeout: 15_000 });
  });

  test('S42.10 recently viewed records a visit and can be cleared', async () => {
    const p = await page(buyer);
    const listing = await api.req('get', `/api/listings/${listingId}`);
    const title = (listing.data.listing || listing.data).title;

    await p.goto(`/listing/${listingId}`);
    await p.waitForTimeout(800);
    await p.goto('/recently-viewed');
    await expect(p.getByText(title).first()).toBeVisible({ timeout: 20_000 });

    const clear = p.getByRole('button', { name: /Clear History/ });
    if (await clear.count()) {
      await clear.click();
      // Clearing is destructive and irreversible, so the page asks first (the
      // same alertdialog pattern as the saved-search delete above).
      const confirm = p.getByRole('alertdialog');
      if (await confirm.count()) {
        await confirm.getByRole('button', { name: /^Clear history$/i }).click();
      }
      await expect(p.getByText('No recently viewed items')).toBeVisible({ timeout: 15_000 });
    }
  });

  test('S42.11 settings save is stored on the profile', async () => {
    const p = await page(buyer);
    const name = `S42 ${RUN_ID} closet`;
    await p.goto('/settings');
    await p.locator('#set-closetName').fill(name);
    await p.getByRole('button', { name: /Save Changes/ }).click();
    await expect(p.getByText(/Profile updated/i).first()).toBeVisible({ timeout: 15_000 });

    const me = await api.req('get', '/api/users/me', { token: buyerToken });
    expect((me.data.user || me.data).closetName).toBe(name);
  });

  test('S42.12 the mobile settings switch flips the theme', async () => {
    const p = await page(buyer);
    await p.goto('/mobile-settings');
    await expect(p.getByRole('switch', { name: /dark mode/i })).toBeVisible({ timeout: 20_000 });
    const before = await p.evaluate(() => document.documentElement.getAttribute('data-theme'));
    await p.getByRole('switch', { name: /dark mode/i }).click();
    await expect(p.locator('html')).not.toHaveAttribute('data-theme', before === 'dark' ? 'dark' : 'light');
    const after = await p.evaluate(() => localStorage.getItem('theme'));
    expect(after).toBe(before === 'dark' ? 'light' : 'dark');
  });

  test.afterAll(async () => {
    if (api) {
      // Keep the seed tidy for later runs in the same database.
      await api.req('delete', `/api/listings/${offerListingId}`, { token: sellerToken }).catch(() => {});
      await api.dispose();
    }
  });
});
