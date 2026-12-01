/**
 * PROD E2E — 37: accessibility gate (axe-core, WCAG 2.0/2.1/2.2 A + AA).
 *
 * WHY this exists: every audit pass so far found the same classes of defect by
 * hand — unnamed fields, nested interactive controls, colour-only state — and
 * nothing stopped them coming back on the next change. This spec makes the
 * audit repeatable: the routes below are audited in a real browser on every CI
 * run, and any violation fails the build with the rule, impact and selector.
 *
 * It also audits the two flows whose errors were wired to their fields (sell
 * wizard and checkout) *after* a failed submit, so the error summary, the
 * aria-invalid attributes and the described-by links are covered too, plus the
 * dialogs buyers act in (offer, report, message seller, preferences, the
 * destructive confirm) and the order receipt a completed purchase lands on.
 */
const { test } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { makeApi, expect, IS_PROD } = require('./helpers');

// WCAG 2.2 AA is the target the audit measured against.
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function audit(page, label) {
  // The gate runs in both themes (projects `inmem-e2e` and `a11y-dark`), and a
  // failure is only meaningful if the page really rendered in the project's
  // theme — so assert that first, then name the theme in the message.
  const theme = test.info().project.use.colorScheme === 'dark' ? 'dark' : 'light';
  const rendered = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  expect(rendered, `${label} must render in the ${theme} theme`).toBe(theme);

  // Freeze entrance animations first: axe samples the rendered colours, so a
  // card mid-fade reports its washed-out blended colours as a contrast failure
  // that no settled screen would show.
  await page.addStyleTag({ content: '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important}' });
  await page.waitForTimeout(120);

  // Stripe Elements paints its own iframe DOM (aria-hidden wrapper around a
  // focusable input); that markup is not ours and cannot be changed from here.
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).exclude('.StripeElement').analyze();
  const detail = violations
    .map((v) => [
      `${v.id} (${v.impact}) — ${v.help}`,
      ...v.nodes.slice(0, 4).map((n) => `    ${n.target.join(' ')} :: ${(n.failureSummary || '').split('\n').slice(0, 2).join(' ')}`),
    ].join('\n'))
    .join('\n');
  expect(violations, `Accessibility violations on ${label} [${theme}]:\n${detail}`).toEqual([]);
}

// The client reads the JWT from localStorage at boot, so seeding it before the
// first navigation is enough to be signed in for every route below.
async function signIn(context, accountKey) {
  const api = await makeApi();
  const token = await api.login(accountKey);
  await context.addInitScript((value) => {
    window.localStorage.setItem('token', value);
  }, token);
  await api.dispose();
}

test.describe('37 · Accessibility (axe-core)', () => {
  test('buyer routes are free of WCAG A/AA violations', async ({ page, context }) => {
    test.setTimeout(240_000);
    await signIn(context, 'jordan');

    const routes = [
      ['/', 'home'],
      ['/search?q=jacket', 'search results'],
      ['/wishlist', 'wishlist'],
      ['/cart', 'cart'],
      ['/transactions', 'transactions'],
      ['/settings', 'settings'],
      ['/notifications', 'notifications'],
      ['/messages', 'messages'],
    ];

    for (const [path, label] of routes) {
      await page.goto(path);
      // `networkidle` timed out whenever another spec shared the in-memory
      // server. The painted heading is the real signal that the screen is there.
      await page.waitForSelector('h1', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(300);
      await audit(page, `${label} (${path})`);
    }
  });

  test('a listing detail page and its offer dialog are clean', async ({ page, context }) => {
    test.setTimeout(120_000);
    await signIn(context, 'jordan');

    const api = await makeApi();
    const listings = await api.req('get', '/api/listings?status=active&limit=1');
    await api.dispose();
    const listing = listings.data?.listings?.[0];
    expect(listing?._id, 'the seeded catalogue must expose an active listing').toBeTruthy();

    await page.goto(`/listing/${listing._id}`);
    await page.waitForLoadState('networkidle');
    await audit(page, 'listing detail');
  });

  test('the sell wizard reports missing fields inline and in one summary', async ({ page, context }) => {
    test.setTimeout(120_000);
    await signIn(context, 'alex');

    await page.goto('/sell');
    await page.waitForSelector('h1');

    // Jump straight to the last step, the way the stepper allows, then publish
    // with nothing filled in: the seller must land on the first problem with
    // the field marked and every problem listed once.
    await page.getByRole('button', { name: /Step 5 of 5: Boost/i }).click();
    await page.getByRole('button', { name: /Publish Listing/i }).click();

    const summary = page.locator('#sell-error-summary');
    await expect(summary).toBeVisible();
    await expect(summary).toHaveAttribute('role', 'alert');
    await expect(summary).toContainText(/Add at least one photo or a video URL/i);
    await expect(summary).toContainText(/Enter a title/i);

    // The wizard opens the panel holding the first problem and marks it.
    await expect(page.getByRole('heading', { name: 'Step 1 of 5: Photos' })).toBeVisible();
    await expect(page.locator('#sell-media')).toHaveAttribute('aria-describedby', 'sell-media-error');
    await expect(page.locator('#sell-media-error')).toHaveText(/Add at least one photo or a video URL/i);

    await audit(page, 'sell wizard with validation errors');

    // Following a summary link opens the step that owns that field and marks it.
    await summary.getByRole('link', { name: /Enter a title/i }).click();
    await expect(page.getByRole('heading', { name: 'Step 2 of 5: Item Details' })).toBeVisible();
    await expect(page.locator('#list-title')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#list-title')).toHaveAttribute('aria-describedby', 'list-title-error');
    await expect(page.locator('#list-title-error')).toHaveText(/Enter a title/i);
  });

  test('checkout reports missing shipping details once and marks the fields', async ({ page, context }) => {
    test.setTimeout(180_000);
    await signIn(context, 'jordan');

    const api = await makeApi();
    const token = await api.login('jordan');
    const listings = await api.req('get', '/api/listings?status=active&limit=5');
    const listing = (listings.data?.listings || []).find((l) => l.seller?.email !== 'e2e-buyer@trenddrop.test')
      || listings.data?.listings?.[0];
    expect(listing?._id, 'the seeded catalogue must expose an active listing').toBeTruthy();
    const added = await api.req('post', '/api/cart/items', { token, body: { listingId: listing._id } });
    expect(added.status, JSON.stringify(added.data)).toBe(200);
    await api.dispose();

    // ?e2eStripe=1 asks the in-memory harness for its stub Stripe.js. Real
    // Stripe.js refuses to initialise Elements on the harness placeholder key,
    // so without the stub the card form (and its Pay button) never mounts.
    await page.goto('/cart?e2eStripe=1');
    await page.getByRole('button', { name: /Proceed to Checkout/i }).click();

    const pay = page.getByRole('button', { name: /^Pay / }).first();
    await expect(pay, 'the card form must mount on the stubbed Elements provider').toBeVisible();
    await pay.click();

    const summary = page.locator('#checkout-error-summary');
    await expect(summary).toBeVisible();
    await expect(summary).toHaveAttribute('role', 'alert');
    await expect(summary).toContainText(/Enter your full name/i);
    await expect(summary).toContainText(/Enter your ZIP or postal code/i);
    await expect(page.locator('#ship-fullName')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#ship-fullName')).toHaveAttribute('aria-describedby', 'ship-fullName-error');
    await expect(page.locator('#ship-fullName-error')).toHaveText(/Enter your full name/i);

    await audit(page, 'checkout with validation errors');

    // Typing clears that field's error, and only that one.
    await page.locator('#ship-fullName').fill('E2E Buyer');
    await expect(page.locator('#ship-fullName')).not.toHaveAttribute('aria-invalid', 'true');
    await expect(summary).not.toContainText(/Enter your full name/i);
    await expect(summary).toContainText(/Enter your street address/i);

    // A summary link focuses the field it names.
    await summary.getByRole('link', { name: /ZIP/i }).click();
    await expect(page.locator('#ship-postalCode')).toBeFocused();
  });

  test('seller routes are free of WCAG A/AA violations', async ({ page, context }) => {
    test.setTimeout(240_000);
    test.skip(IS_PROD, 'seller seed data exists only in the in-memory harness');
    await signIn(context, 'alex');

    const routes = [
      ['/seller-dashboard', 'seller dashboard'],
      ['/seller/status', 'seller status'],
      ['/seller/analytics', 'seller analytics'],
      ['/seller/listings/bulk', 'bulk listing manager'],
      ['/seller-badges', 'seller badges'],
      ['/inventory', 'inventory'],
    ];

    for (const [path, label] of routes) {
      await page.goto(path);
      // `networkidle` timed out whenever another spec shared the in-memory
      // server. The painted heading is the real signal that the screen is there.
      await page.waitForSelector('h1', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(300);
      await audit(page, `${label} (${path})`);
    }
  });

  test('the buyer-side dialogs are clean', async ({ page, context }) => {
    test.setTimeout(180_000);
    await signIn(context, 'jordan');

    // A listing created for this test keeps every buyer-side action visible:
    // jordan has no offer on it and does not own it, so Make Offer, Report and
    // Message Seller all render.
    const api = await makeApi();
    const sellerToken = await api.login('alex');
    const made = await api.req('post', '/api/listings', {
      token: sellerToken,
      body: {
        title: `A11y dialogs ${Date.now()}`, description: 'Accessibility dialog fixture',
        price: 40, category: 'Men', brand: 'E2E', size: 'M', condition: 'New with tags',
        color: 'Black', quantity: 1, shipsFrom: 'US', currency: 'USD',
      },
    });
    expect([200, 201], JSON.stringify(made.data)).toContain(made.status);
    const listing = made.data?.listing || made.data;
    expect(listing?._id, 'the fixture listing must be created').toBeTruthy();
    await api.dispose();

    await page.goto(`/listing/${listing._id}`);
    await page.waitForLoadState('networkidle');

    await page.getByRole('button', { name: /Make Offer/i }).click();
    await expect(page.locator('#offer-modal-title')).toBeVisible();
    await audit(page, 'make-offer dialog');

    // Sending an offer re-renders the same dialog as the pending-offer state
    // (status, history, waiting message) — its own success surface.
    await page.locator('#offer-modal-your-offer').fill('30');
    await page.getByRole('button', { name: /^Send Offer$/ }).click();
    await expect(page.locator('#offer-modal-title')).toHaveText(/Offer Details/i, { timeout: 30_000 });
    await audit(page, 'offer sent state');
    await page.getByRole('button', { name: 'Close offer dialog' }).click();
    await expect(page.locator('#offer-modal-title')).toBeHidden();

    await page.getByRole('button', { name: /^Report / }).click();
    await expect(page.locator('#report-modal-title')).toBeVisible();
    await audit(page, 'report dialog');
    await page.getByRole('button', { name: 'Close report dialog' }).click();
    await expect(page.locator('#report-modal-title')).toBeHidden();

    await page.getByRole('button', { name: /Message Seller/i }).first().click();
    await expect(page.locator('#chat-modal-title')).toBeVisible();
    await audit(page, 'message-seller dialog');
    await page.getByRole('button', { name: 'Close chat' }).click();
  });

  test('the preferences popover and the destructive confirm are clean', async ({ page, context }) => {
    test.setTimeout(180_000);
    await signIn(context, 'jordan');

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.getByRole('button', { name: /Region & language preferences/i }).click();
    const prefs = page.getByRole('dialog', { name: 'Region & preferences' });
    await expect(prefs).toBeVisible();
    await audit(page, 'region & preferences popover');
    await page.getByRole('button', { name: 'Close preferences' }).click();
    await expect(prefs).toBeHidden();

    // The confirmation dialog owns focus and inerts the page behind it; the
    // destructive action is opened but never confirmed.
    await page.goto('/settings');
    await page.waitForLoadState('networkidle');
    await page.locator('.tab', { hasText: 'Account' }).click();
    await page.getByRole('button', { name: /Delete Account/i }).click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toBeVisible();
    await audit(page, 'delete-account confirmation');
    await confirm.getByRole('button', { name: /^Cancel$/ }).click();
    await expect(confirm).toBeHidden();
  });

  test('the order receipt of a completed purchase is clean', async ({ page, context }) => {
    test.setTimeout(180_000);
    test.skip(IS_PROD, 'the fixture listing would be created on production');
    await signIn(context, 'alex');

    // The purchase is placed through the same three calls the browser makes —
    // create-intent, authorize (test-confirm stands in for the card), then
    // confirm-batch — and the audit starts on the receipt that produces. The
    // cart unmounts its payment form on success, so /orders/:id is the success
    // surface a buyer actually sees; no browser-side Stripe is involved.
    const api = await makeApi();
    const token = await api.login('alex');
    const sellerToken = await api.login('seller2');
    const made = await api.req('post', '/api/listings', {
      token: sellerToken,
      body: {
        title: `A11y receipt ${Date.now()}`, description: 'Accessibility receipt fixture',
        price: 60, category: 'Men', brand: 'E2E', size: 'M', condition: 'New with tags',
        color: 'Black', quantity: 2, shipsFrom: 'US', currency: 'USD',
      },
    });
    expect([200, 201], JSON.stringify(made.data)).toContain(made.status);
    const listing = made.data?.listing || made.data;
    expect(listing?._id, 'the fixture listing must be created').toBeTruthy();

    const items = [{ listingId: listing._id, quantity: 1 }];
    const shippingAddress = {
      fullName: 'E2E Buyer', street1: '37 Receipt Rd', city: 'Austin', state: 'TX',
      postalCode: '78701', country: 'US', phone: '+15555550037',
    };
    const created = await api.req('post', '/api/payments/create-intent', {
      token, body: { items, shippingAddress, buyerCountry: 'US' },
    });
    expect(created.status, JSON.stringify(created.data)).toBe(200);
    const authorized = await api.req('post', '/api/payments/test-confirm', {
      token, body: { paymentIntentId: created.data.paymentIntentId },
    });
    expect(authorized.status, JSON.stringify(authorized.data)).toBe(200);
    const placed = await api.req('post', '/api/payments/confirm-batch', {
      token, body: { paymentIntentId: created.data.paymentIntentId, items, shippingAddress },
    });
    expect(placed.status, JSON.stringify(placed.data)).toBe(201);
    await api.dispose();

    const orderId = placed.data.orderId || placed.data.orders?.[0]?._id
      || placed.data.transactions?.[0]?._id;
    expect(orderId, 'a completed purchase must produce an order').toBeTruthy();
    await page.goto(`/orders/${orderId}`);
    await page.waitForLoadState('networkidle');
    await audit(page, 'order receipt');
  });

  test('admin routes are free of WCAG A/AA violations', async ({ page, context }) => {
    test.setTimeout(240_000);
    test.skip(IS_PROD, 'the admin seed account exists only in the in-memory harness');
    await signIn(context, 'admin');

    const routes = [
      ['/admin', 'admin dashboard'],
      ['/admin/legal', 'legal admin'],
    ];

    for (const [path, label] of routes) {
      await page.goto(path);
      // `networkidle` timed out whenever another spec shared the in-memory
      // server. The painted heading is the real signal that the screen is there.
      await page.waitForSelector('h1', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(300);
      await audit(page, `${label} (${path})`);
    }
  });
});
