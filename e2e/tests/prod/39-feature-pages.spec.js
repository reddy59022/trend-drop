/**
 * PROD/IN-MEMORY E2E — 39: feature pages that previously had no browser
 * coverage. These assertions exercise the real forms and destructive actions,
 * not just their GET endpoints.
 */
const { test } = require('@playwright/test');
const { makeApi, RUN_ID, expect, isMemory } = require('./helpers');
const { login } = require('../../helpers');

test.describe('39 · Feature page interactions', () => {
  test.skip(!isMemory(), 'These flows create fixtures with the in-memory seller account');
  test.setTimeout(180_000);

  test('video shopping accepts a real URL, renders it, and deletes it', async ({ page }) => {
    const api = await makeApi();
    const sellerToken = await api.login('alex');
    const title = `S39 ${RUN_ID} video listing`;
    const made = await api.req('post', '/api/listings', {
      token: sellerToken,
      body: {
        title, description: 'Video page fixture', price: 42, category: 'Men',
        condition: 'Good', quantity: 1, shipsFrom: 'US', currency: 'USD',
        images: ['/img/placeholders/listing.svg'],
      },
    });
    expect([200, 201], JSON.stringify(made.data)).toContain(made.status);
    await api.dispose();

    await login(page, { email: 'e2e-seller@trenddrop.test', password: 'E2ePass123!' });
    await page.goto('/video-shopping');
    await page.getByRole('button', { name: /Upload New Video/i }).click();
    await page.getByLabel(/Listing this video is for/i).selectOption({ label: title });
    await page.getByLabel(/Video URL/i).fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    const posted = page.waitForResponse(
      (r) => r.url().endsWith('/api/video-shopping/upload') && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: /^Add video$/i }).click();
    expect((await posted).status()).toBe(201);
    await expect(page.getByText(/Video added to your shop/i)).toBeVisible();
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    await expect(page.locator('iframe[title="' + title + '"]')).toBeVisible();

    await page.getByRole('button', { name: new RegExp(`Delete video ${title}`, 'i') }).click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toBeVisible();
    const removed = page.waitForResponse(
      (r) => /\/api\/video-shopping\/[^/]+$/.test(r.url()) && r.request().method() === 'DELETE',
    );
    await confirm.getByRole('button', { name: /^Delete$/i }).click();
    expect((await removed).status()).toBe(200);
    await expect(page.getByText('No videos yet')).toBeVisible();
  });

  test('AI stylist creates and deletes an outfit', async ({ page }) => {
    await login(page, { email: 'e2e-seller@trenddrop.test', password: 'E2ePass123!' });
    await page.goto('/ai-stylist');
    await page.getByRole('button', { name: /My Outfits/i }).click();
    await page.getByRole('button', { name: /Create Outfit/i }).click();

    const name = `S39 ${RUN_ID} outfit`;
    await page.getByLabel(/Outfit name/i).fill(name);
    const created = page.waitForResponse(
      (r) => r.url().endsWith('/api/ai-stylist/outfits') && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: /^Create$/i }).click();
    expect((await created).status()).toBe(200);
    await expect(page.getByRole('heading', { name })).toBeVisible();

    const removed = page.waitForResponse(
      (r) => /\/api\/ai-stylist\/outfits\/[^/]+$/.test(r.url()) && r.request().method() === 'DELETE',
    );
    await page.getByRole('button', { name: new RegExp(`Delete outfit ${name}`, 'i') }).click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: /^Delete$/i }).click();
    expect((await removed).status()).toBe(200);
    await expect(page.getByRole('heading', { name })).toBeHidden();
  });

  test('vendors creates a row from a real listing and invites a co-vendor by email', async ({ page }) => {
    const api = await makeApi();
    const sellerToken = await api.login('alex');
    const title = `S39 ${RUN_ID} vendor listing`;
    const made = await api.req('post', '/api/listings', {
      token: sellerToken,
      body: {
        title, description: 'Vendor page fixture', price: 35, category: 'Men',
        condition: 'Good', quantity: 2, shipsFrom: 'US', currency: 'USD',
        images: ['/img/placeholders/listing.svg'],
      },
    });
    expect([200, 201], JSON.stringify(made.data)).toContain(made.status);
    await api.dispose();

    await login(page, { email: 'e2e-seller@trenddrop.test', password: 'E2ePass123!' });
    await page.goto('/vendors');
    await page.getByRole('button', { name: /Create Vendor Listing/i }).click();
    await page.getByLabel(/Listing to open for co-vendors/i).selectOption({ label: title });
    const created = page.waitForResponse(
      (r) => r.url().endsWith('/api/vendors') && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: /^Create$/i }).click();
    expect((await created).status()).toBe(201);
    await expect(page.getByRole('heading', { name: title })).toBeVisible();

    // Earlier specs also have vendor rows; manage the one this test just made.
    const card = page.locator('.glass-card', { has: page.getByRole('heading', { name: title }) });
    await card.getByRole('button', { name: /Manage Vendors/i }).click();
    const dialog = page.getByRole('dialog', { name: /Manage Vendors/i });
    await expect(dialog).toBeVisible();
    await page.getByLabel(/Invite a seller by email/i).fill('e2e-buyer@trenddrop.test');
    const invited = page.waitForResponse(
      (r) => /\/api\/vendors\/[^/]+\/invite$/.test(r.url()) && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: /Invite seller/i }).click();
    expect((await invited).status()).toBe(200);
    await expect(dialog.getByText(/E2E Buyer/)).toBeVisible();
  });

  test('mobile settings never fabricates a push token on the web', async ({ page }) => {
    await login(page, { email: 'e2e-buyer@trenddrop.test', password: 'E2ePass123!' });
    const pushRequests = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/mobile/push-token')) pushRequests.push(request);
    });
    await page.goto('/mobile-settings');
    await expect(page.getByText(/Push notifications are registered by the TrendDrop iOS and Android apps/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /Register Push Token/i })).toHaveCount(0);
    expect(pushRequests).toHaveLength(0);
  });

  test('enterprise registers the URL the seller enters, not a placeholder domain', async ({ page }) => {
    await login(page, { email: 'e2e-seller@trenddrop.test', password: 'E2ePass123!' });
    await page.goto('/enterprise');
    const url = `https://hooks.example.com/trenddrop-${RUN_ID}`;
    await page.getByLabel(/HTTPS URL/i).fill(url);
    const registered = page.waitForResponse(
      (r) => r.url().endsWith('/api/enterprise/webhook') && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: /Register Webhook/i }).click();
    const response = await registered;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON().url).toBe(url);
    await expect(page.getByText(/Webhook registered/i)).toBeVisible();
  });
});
