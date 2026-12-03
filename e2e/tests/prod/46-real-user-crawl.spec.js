/**
 * 46 · Real-user crawl: the defects a page can show without throwing.
 *
 * Spec 41 proves every route mounts and spec 42 proves controls work. A real
 * shopper still sees a different class of breakage: a product photo that never
 * loads, a request that 500s, a component that logs an error every visit, a
 * page that scrolls sideways on a phone, or a login form that fails silently.
 *
 * Each test drives the browser the way a person does and fails on those
 * symptoms rather than on which endpoint was called.
 */
const { test, expect, devices } = require('@playwright/test');
const { makeApi, BASE_URL, IS_PROD } = require('./helpers');

/** Same-origin responses a signed-out visitor is expected to be refused. */
const GUEST_EXPECTED_4XX = [
  /\/api\/cart(\?|$)/,
  /\/api\/wishlist(\?|$)/,
  /\/api\/notifications/,
];

const isSameOrigin = (url) => url.startsWith(BASE_URL);

const collect = (page) => {
  const consoleErrors = [];
  const failedResponses = [];
  const pageErrors = [];

  const onConsole = (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  };
  const onResponse = (res) => {
    if (res.status() >= 400 && isSameOrigin(res.url())) {
      failedResponses.push(`${res.status()} ${new URL(res.url()).pathname}`);
    }
  };
  const onPageError = (err) => pageErrors.push(String(err));

  page.on('console', onConsole);
  page.on('response', onResponse);
  page.on('pageerror', onPageError);

  return {
    consoleErrors,
    failedResponses,
    pageErrors,
    stop: () => {
      page.off('console', onConsole);
      page.off('response', onResponse);
      page.off('pageerror', onPageError);
    },
  };
};

/** Scroll through the page so lazy images actually request their file. */
const loadAllImages = async (page) => {
  await page.evaluate(async () => {
    const step = Math.round(window.innerHeight * 0.8);
    for (let y = 0; y < document.body.scrollHeight; y += step) {
      window.scrollTo(0, y);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
};

const brokenImages = (page) => page.evaluate(() => Array.from(document.images)
  .filter((img) => img.getAttribute('src') && img.complete && img.naturalWidth === 0)
  .map((img) => ({ src: img.getAttribute('src'), alt: img.getAttribute('alt') || '' })));

test.describe('46 · real-user crawl', () => {
  test.setTimeout(300_000);

  let api;
  let buyerToken;
  let buyerId;
  let listing;
  let ownListing;
  let context;
  let page;

  test.beforeAll(async ({ browser }) => {
    api = await makeApi();
    buyerToken = await api.login('jordan');

    const me = await api.me('jordan');
    buyerId = String(me.user?._id || me._id);

    const listings = await api.req('get', '/api/listings?limit=20');
    const rows = listings.data.listings || listings.data;
    const sellerOf = (row) => String(row.seller?._id || row.seller);
    // The crawl shops like a buyer: never open the shopper's own listing as the
    // purchase target, because the app (correctly) hides Add to Bag there.
    ownListing = rows.find((row) => sellerOf(row) === buyerId) || null;
    listing = rows.find((row) => sellerOf(row) !== buyerId) || rows[0];

    context = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    await page.goto('/login');
    await page.evaluate((token) => localStorage.setItem('token', token), buyerToken);
  });

  test.afterAll(async () => {
    if (context) await context.close();
    if (api) await api.dispose();
  });

  test('S46.1 signed-out pages log no errors, fail no same-origin request and show every image', async () => {
    const routes = ['/', '/search', '/login', '/register', '/help', '/legal', '/legal/terms', '/reviews'];
    const problems = [];

    for (const route of routes) {
      const probe = collect(page);
      await page.evaluate(() => localStorage.removeItem('token'));
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await loadAllImages(page);
      const broken = await brokenImages(page);
      probe.stop();

      const unexpected = probe.failedResponses.filter(
        (entry) => !GUEST_EXPECTED_4XX.some((re) => re.test(entry)),
      );
      if (probe.pageErrors.length) problems.push(`${route} page error: ${probe.pageErrors.join(' | ')}`);
      if (unexpected.length) problems.push(`${route} failed requests: ${unexpected.join(', ')}`);
      if (probe.consoleErrors.length) problems.push(`${route} console errors: ${probe.consoleErrors.join(' | ')}`);
      if (broken.length) problems.push(`${route} broken images: ${JSON.stringify(broken)}`);
    }

    expect(problems, problems.join('\n')).toEqual([]);
  });

  test('S46.2 the product card and detail page show a real photo, not a broken file', async () => {
    await page.evaluate((token) => localStorage.setItem('token', token), buyerToken);

    await page.goto('/search', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.listing-card').first()).toBeVisible({ timeout: 20_000 });
    await loadAllImages(page);
    expect(await brokenImages(page), 'search results show a broken image').toEqual([]);

    await page.goto(`/listing/${listing._id}`, { waitUntil: 'domcontentloaded' });
    await loadAllImages(page);
    expect(await brokenImages(page), 'listing detail shows a broken image').toEqual([]);

    const gallery = await page.evaluate(() => Array.from(document.images)
      .filter((img) => (img.getAttribute('src') || '').includes('placeholder') === false)
      .map((img) => ({ src: img.getAttribute('src'), width: img.naturalWidth }))
      .filter((img) => img.src && img.width > 0));
    expect(gallery.length, 'the listing page rendered no photo at all').toBeGreaterThan(0);
  });

  test('S46.3 a signed-in shopper can browse, add to the bag and see it in the cart', async () => {
    const title = listing.title;
    const probe = collect(page);

    // Sign in for this test: S46.1 deliberately browses signed out.
    await page.evaluate((token) => localStorage.setItem('token', token), buyerToken);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const card = page.locator('.listing-card, a[href^="/listing/"]').filter({ hasText: title }).first();
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.click();
    await page.waitForURL(/\/listing\//, { timeout: 20_000 });

    const addButton = page.getByRole('button', { name: /Add to Bag/i }).first();
    await expect(addButton).toBeVisible({ timeout: 20_000 });

    // Wait for the add to land: navigating straight away aborts the in-flight
    // POST and makes the cart look empty for a reason that is not the shopper's.
    const added = page.waitForResponse(
      (res) => /\/api\/cart\/items/.test(res.url()) && res.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await addButton.click();
    const addResponse = await added;
    expect(addResponse.status(), 'Add to Bag was refused by the server').toBe(200);

    await page.goto('/cart', { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(title).first()).toBeVisible({ timeout: 20_000 });

    const remove = page.getByRole('button', { name: new RegExp(`Remove ${title}`, 'i') }).first();
    if (await remove.count()) {
      await remove.click();
      await expect(page.getByText(title)).toHaveCount(0, { timeout: 15_000 });
    }
    probe.stop();
    expect(probe.pageErrors, `page errors: ${probe.pageErrors.join(' | ')}`).toEqual([]);
  });

  test("S46.4 a buyer's own listing offers management, not a purchase button", async () => {
    test.skip(!ownListing, 'this account owns no listing in the target database');

    await page.evaluate((token) => localStorage.setItem('token', token), buyerToken);
    await page.goto(`/listing/${ownListing._id}`, { waitUntil: 'domcontentloaded' });

    await expect(page.getByText(/Edit Listing/i).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: /Add to Bag/i })).toHaveCount(0);
  });

  test('S46.5 a category tile narrows the catalogue to that category', async () => {
    await page.evaluate((token) => localStorage.setItem('token', token), buyerToken);
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    const filtered = page.waitForResponse(
      (res) => /\/api\/listings/.test(res.url()) && /category=Women/i.test(res.url()),
      { timeout: 20_000 },
    );
    await page.getByRole('listitem', { name: /Browse Women/i }).click();
    const response = await filtered;
    expect(response.status()).toBe(200);

    const body = await response.json();
    const rows = body.listings || body;
    expect(rows.length, 'the Women category returned nothing').toBeGreaterThan(0);
    for (const row of rows) expect(row.category).toBe('Women');
  });

  test('S46.6 an unknown address shows a not-found page, not a blank screen', async () => {
    await page.goto('/definitely-not-a-real-page-xyz', { waitUntil: 'domcontentloaded' });
    const main = page.locator('main#main-content');
    await expect(main).toBeVisible({ timeout: 20_000 });
    await expect(main).toContainText(/not found/i, { timeout: 15_000 });
    await expect(main).not.toContainText(/Something went wrong/i);
  });

  test('S46.7 a signed-in shopper sees no console errors or failed requests on core pages', async () => {
    const routes = ['/feed', '/wishlist', '/offers', '/messages', '/notifications', '/transactions',
      '/returns', '/settings', '/loyalty', '/trends', '/auctions', '/cart'];
    const problems = [];

    for (const route of routes) {
      const probe = collect(page);
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      probe.stop();

      if (probe.pageErrors.length) problems.push(`${route} page error: ${probe.pageErrors.join(' | ')}`);
      if (probe.failedResponses.length) problems.push(`${route} failed requests: ${probe.failedResponses.join(', ')}`);
      if (probe.consoleErrors.length) problems.push(`${route} console errors: ${probe.consoleErrors.join(' | ')}`);
    }

    expect(problems, problems.join('\n')).toEqual([]);
  });

  test('S46.8 no page scrolls sideways on a phone', async () => {
    const phone = await context.browser().newContext({
      baseURL: BASE_URL,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const mobile = await phone.newPage();
    await mobile.goto('/login');
    await mobile.evaluate((token) => localStorage.setItem('token', token), buyerToken);

    const problems = [];
    for (const route of ['/', '/search', '/cart', `/listing/${listing._id}`, '/settings']) {
      await mobile.goto(route, { waitUntil: 'domcontentloaded' });
      await mobile.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      const overflow = await mobile.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      if (overflow.scrollWidth > overflow.clientWidth + 2) {
        problems.push(`${route} scrolls sideways: ${overflow.scrollWidth}px wide in a ${overflow.clientWidth}px viewport`);
      }
    }
    await phone.close();
    expect(problems, problems.join('\n')).toEqual([]);
  });

  test('S46.10 a seller can open every selling screen without an error or a 5xx', async () => {
    const sellerToken = await api.login('alex');
    const sellerContext = await context.browser().newContext({
      baseURL: BASE_URL,
      viewport: { width: 1280, height: 900 },
    });
    const sellerPage = await sellerContext.newPage();
    await sellerPage.goto('/login');
    await sellerPage.evaluate((token) => localStorage.setItem('token', token), sellerToken);

    const problems = [];
    for (const route of ['/sell', '/seller-dashboard', '/seller/analytics', '/inventory', '/seller-badges', '/cross-border']) {
      const probe = collect(sellerPage);
      await sellerPage.goto(route, { waitUntil: 'domcontentloaded' });
      await sellerPage.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      probe.stop();

      const serverErrors = probe.failedResponses.filter((entry) => entry.startsWith('5'));
      if (probe.pageErrors.length) problems.push(`${route} page error: ${probe.pageErrors.join(' | ')}`);
      if (serverErrors.length) problems.push(`${route} server errors: ${serverErrors.join(', ')}`);
      if (probe.consoleErrors.length) problems.push(`${route} console errors: ${probe.consoleErrors.join(' | ')}`);
      const mainText = await sellerPage.locator('main#main-content').innerText().catch(() => '');
      if (mainText.trim().length < 30) problems.push(`${route} rendered almost nothing`);
      if (/Something went wrong/i.test(mainText)) problems.push(`${route} showed the error boundary`);
    }

    await sellerContext.close();
    expect(problems, problems.join('\n')).toEqual([]);
  });

  test('S46.11 a search with no matches shows an empty state, not an error', async () => {
    await page.evaluate((token) => localStorage.setItem('token', token), buyerToken);
    await page.goto('/search?q=zzzzqqq-no-such-item', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});

    const main = page.locator('main#main-content');
    await expect(main).toBeVisible({ timeout: 20_000 });
    await expect(main).not.toContainText(/Something went wrong/i);
    await expect(main).toContainText(/no (results|items)|nothing found|0 items/i, { timeout: 15_000 });
  });

  test('S46.17 a signed-in phone user reaches every account area from the menu', async () => {
    // iPhone 13 Pro in Safari: the visible viewport is 390x664 once the browser
    // chrome is on screen. The account links used to live in a dropdown that
    // opened clipped inside the short drawer, so Seller Dashboard and
    // Transactions had no reachable path at all.
    const phone = await context.browser().newContext({ ...devices['iPhone 13 Pro'], baseURL: BASE_URL });
    const mobile = await phone.newPage();
    await mobile.goto('/login');
    await mobile.evaluate((token) => localStorage.setItem('token', token), buyerToken);
    await mobile.goto('/', { waitUntil: 'domcontentloaded' });

    await mobile.getByRole('button', { name: 'Toggle menu' }).click();
    const drawer = mobile.locator('.navbar-mobile-account');
    await expect(drawer).toBeVisible({ timeout: 10_000 });

    const viewport = mobile.viewportSize();
    const problems = [];
    for (const label of ['My Profile', 'My Closet', 'Seller Dashboard', 'Transactions', 'Wishlist', 'Settings', 'Logout']) {
      let row = drawer.getByRole('link', { name: label });
      if ((await row.count()) === 0) row = drawer.getByRole('button', { name: label });
      if ((await row.count()) === 0) { problems.push(`${label} is missing from the drawer`); continue; }

      await row.first().scrollIntoViewIfNeeded();
      const box = await row.first().boundingBox();
      if (!box) { problems.push(`${label} has no layout box`); continue; }
      if (box.y < 0 || box.y + box.height > viewport.height) {
        problems.push(`${label} is clipped: y=${Math.round(box.y)} h=${Math.round(box.height)} in a ${viewport.height}px viewport`);
      }
    }
    expect(problems, problems.join('\n')).toEqual([]);

    await drawer.getByRole('link', { name: 'Seller Dashboard' }).click();
    await mobile.waitForURL(/\/seller-dashboard/, { timeout: 20_000 });
    await expect(mobile.locator('main#main-content')).toBeVisible({ timeout: 15_000 });

    await phone.close();
  });

  test('S46.18 an iPad keeps the header and account areas on screen', async () => {
    // 834px is wider than the old 768px drawer cut-off, so this size got the
    // inline desktop header — which is a fixed ~1006px wide and pushed the
    // profile and preferences controls off the right edge.
    const tablet = await context.browser().newContext({
      baseURL: BASE_URL,
      viewport: { width: 834, height: 1112 },
      isMobile: true,
      hasTouch: true,
    });
    const page2 = await tablet.newPage();
    await page2.goto('/login');
    await page2.evaluate((token) => localStorage.setItem('token', token), buyerToken);
    await page2.goto('/', { waitUntil: 'domcontentloaded' });
    // Measure the rendered header, not the empty shell behind it.
    await expect(page2.getByRole('button', { name: 'Toggle menu' })).toBeVisible({ timeout: 20_000 });

    const header = await page2.evaluate(() => {
      const right = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.width > 0 ? Math.round(r.right) : null;
      };
      return { vw: window.innerWidth, prefs: right('.prefs-trigger'), toggle: right('.menu-toggle'), docScroll: document.documentElement.scrollWidth };
    });
    const problems = [];
    if (header.docScroll > header.vw + 2) problems.push(`page scrolls sideways (${header.docScroll}px in ${header.vw}px)`);
    if (header.toggle === null) problems.push('no menu button on the tablet header');
    else if (header.toggle > header.vw) problems.push(`menu button off screen at ${header.toggle}px in ${header.vw}px`);
    if (header.prefs !== null && header.prefs > header.vw) problems.push(`preferences off screen at ${header.prefs}px in ${header.vw}px`);

    await page2.getByRole('button', { name: 'Toggle menu' }).click();
    const drawer = page2.locator('.navbar-mobile-account');
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    await drawer.getByRole('link', { name: 'Seller Dashboard' }).scrollIntoViewIfNeeded();
    await expect(drawer.getByRole('link', { name: 'Seller Dashboard' })).toBeVisible();
    await expect(drawer.getByRole('link', { name: 'Transactions' })).toBeVisible();
    await expect(drawer.getByRole('button', { name: 'Logout' })).toHaveCount(1);

    await tablet.close();
    expect(problems, problems.join('\n')).toEqual([]);
  });

  test('S46.12 the mobile bottom bar navigates between screens', async () => {
    const phone = await context.browser().newContext({
      baseURL: BASE_URL,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const mobile = await phone.newPage();
    await mobile.goto('/login');
    await mobile.evaluate((token) => localStorage.setItem('token', token), buyerToken);
    await mobile.goto('/', { waitUntil: 'domcontentloaded' });

    await mobile.getByRole('link', { name: /^Search$/ }).first().click();
    await mobile.waitForURL(/\/search/, { timeout: 20_000 });
    await expect(mobile.locator('main#main-content')).toBeVisible({ timeout: 15_000 });

    await phone.close();
  });

  test('S46.13 Message Seller opens a conversation the shopper can type into', async () => {
    await page.evaluate((token) => localStorage.setItem('token', token), buyerToken);
    await page.goto(`/listing/${listing._id}`, { waitUntil: 'domcontentloaded' });

    await page.getByRole('button', { name: /Message Seller/i }).first().click();
    await page.waitForURL(/\/messages/, { timeout: 20_000 }).catch(() => {});

    const composer = page.locator('textarea, input[type="text"][placeholder*="message" i]').first();
    await expect(composer).toBeVisible({ timeout: 20_000 });
  });

  test('S46.14 every footer link opens a document', async () => {
    await page.evaluate((token) => localStorage.setItem('token', token), buyerToken);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('footer').first()).toBeVisible({ timeout: 20_000 });

    const links = await page.locator('footer a[href^="/"]').evaluateAll(
      (els) => els.map((el) => el.getAttribute('href')),
    );
    const hrefs = [...new Set(links)].filter((href) => href && !href.startsWith('//')).slice(0, 14);
    expect(hrefs.length, 'the footer rendered almost no links').toBeGreaterThan(3);

    const problems = [];
    for (const href of hrefs) {
      const response = await page.request.get(href);
      if (response.status() >= 400) problems.push(`${href} answered ${response.status()}`);

      await page.goto(href, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('main#main-content')).toBeVisible({ timeout: 20_000 });
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      const title = await page.title();
      const text = await page.locator('main#main-content').innerText().catch(() => '');
      if (/page not found/i.test(title)) problems.push(`${href} opened the 404 page`);
      if (text.trim().length < 30) problems.push(`${href} rendered almost nothing`);
    }

    expect(problems, problems.join('\n')).toEqual([]);
  });

  test('S46.15 a new shopper can create an account through the form', async () => {
    test.skip(IS_PROD, 'registration creates a real account; exercised on the local harness');

    const freshContext = await context.browser().newContext({
      baseURL: BASE_URL,
      viewport: { width: 1280, height: 900 },
    });
    const fresh = await freshContext.newPage();
    const email = `crawl-${Date.now()}@trenddrop.test`;

    await fresh.goto('/register', { waitUntil: 'domcontentloaded' });
    await fresh.locator('#reg-name').fill('Crawl Shopper');
    await fresh.locator('#reg-email').fill(email);
    await fresh.locator('#reg-password').fill('CrawlPass123!');
    await fresh.locator('#reg-confirm').fill('CrawlPass123!');

    const consents = fresh.locator('.legal-check input[type="checkbox"]');
    const consentCount = await consents.count();
    expect(consentCount, 'the legal consent block is missing from the form').toBeGreaterThanOrEqual(2);
    for (let i = 0; i < consentCount; i += 1) await consents.nth(i).check();

    await fresh.getByRole('button', { name: /Create Account/i }).click();
    await expect(fresh.locator('body')).not.toContainText(/Registration failed/i, { timeout: 20_000 });
    await expect(fresh.locator('body')).toContainText(
      /verify|check your email|account created|welcome/i,
      { timeout: 20_000 },
    );

    await freshContext.close();
  });

  test('S46.16 a seller publishes a listing through the Sell form', async () => {
    test.skip(IS_PROD, 'writes a listing; exercised on the local harness');
    const sellerToken = await api.login('alex');
    const sellerContext = await context.browser().newContext({
      baseURL: BASE_URL,
      viewport: { width: 1280, height: 900 },
    });
    const sellerPage = await sellerContext.newPage();
    const title = `Crawl listing ${Date.now()}`;
    let createdId = null;

    try {
      await sellerPage.goto('/login');
      await sellerPage.evaluate((token) => localStorage.setItem('token', token), sellerToken);
      await sellerPage.goto('/sell', { waitUntil: 'domcontentloaded' });

      // A linked video satisfies the media step without an image host, so this
      // stays hermetic (the harness has placeholder Cloudinary credentials).
      await sellerPage.locator('input[aria-label="Product video URL"]')
        .fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
      await sellerPage.getByRole('button', { name: /Next: Add Details/i }).click();

      await sellerPage.locator('#list-title').fill(title);
      await sellerPage.locator('#list-description')
        .fill('A listing published by the real-user crawl to prove the Sell form works end to end.');
      // The form is a wizard: details → shipping → pricing → publish.
      await sellerPage.getByRole('button', { name: /Next: Shipping/i }).click();
      await sellerPage.getByRole('button', { name: /Next: Pricing/i }).click();
      await sellerPage.locator('#list-price').fill('42.50');
      // photos → details → shipping → pricing → boost, where Publish lives.
      // The wizard swaps panels in place, so a click that lands while the step
      // is re-rendering can be dropped; press Next again if the boost panel
      // (the only one with Publish) did not open, instead of waiting out the
      // timeout on a button that is not mounted.
      await sellerPage.getByRole('button', { name: /Next: Boost/i }).click();
      await expect(async () => {
        if (!(await sellerPage.getByRole('button', { name: /Publish Listing/i }).isVisible())) {
          await sellerPage.getByRole('button', { name: /Next: Boost/i }).click();
        }
        await expect(sellerPage.getByRole('button', { name: /Publish Listing/i })).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 20_000 });
      await sellerPage.getByRole('button', { name: /Publish Listing/i }).click();

      await sellerPage.waitForTimeout(3_500);
      const afterUrl = sellerPage.url();
      const afterText = (await sellerPage.locator('body').innerText()).replace(/\s+/g, ' ');

      const search = await api.req('get', `/api/listings?search=${encodeURIComponent(title)}&limit=10`);
      const rows = search.data.listings || search.data;
      const match = rows.find((row) => row.title === title);
      expect(
        match,
        `the published listing is not in the catalogue. url=${afterUrl} page said: ${afterText.slice(0, 300)}`,
      ).toBeTruthy();
      createdId = match._id;

      // A seller must be told the listing is live, on the spot or by landing on it.
      expect(
        `${afterUrl} ${afterText}`,
        'publishing gave the seller no confirmation',
      ).toMatch(/published|listed|success|is live|view listing/i);
    } finally {
      if (createdId) await api.req('delete', `/api/listings/${createdId}`, { token: sellerToken });
      await sellerContext.close();
    }
  });

  test('S46.9 a rejected login tells the shopper why', async () => {
    // A shopper opening the sign-in page arrives with an empty browser, not the
    // dozen pages this crawl already visited.
    const loginContext = await context.browser().newContext({
      baseURL: BASE_URL,
      viewport: { width: 1280, height: 900 },
    });
    const page = await loginContext.newPage();
    await page.goto('/login', { waitUntil: 'domcontentloaded' });

    await page.getByLabel(/email/i).first().fill('nobody@trenddrop.test');
    await page.getByLabel(/password/i).first().fill('Wr0ngPassword!');
    await page.getByRole('button', { name: /sign in|log in/i }).first().click();

    const message = page.locator('[role="alert"], .error, .form-error, .Toastify__toast').first();
    await expect(message).toBeVisible({ timeout: 15_000 });
    await expect(message).not.toHaveText(/^\s*$/);
    await expect(page).toHaveURL(/\/login/);
    await loginContext.close();
  });
});
