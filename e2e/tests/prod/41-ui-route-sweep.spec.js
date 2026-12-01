/**
 * 41 · Every registered page renders in a real browser.
 *
 * One test per <Route> in client/src/App.js: the browser opens the path as a
 * signed-in buyer/seller (or guest / admin where the route requires it) and the
 * spec asserts the page actually painted — a titled document (not the
 * "Page not found" fallback), visible main content, no ErrorBoundary screen and
 * no uncaught page error.
 *
 * This is the breadth half of the browser coverage: the API specs prove the
 * endpoints, this proves every screen is reachable and mounts against the same
 * data. Spec 42 covers interactions inside the pages.
 */
const { test, expect } = require('@playwright/test');
const { makeApi, BASE_URL } = require('./helpers');

/** Filled in beforeAll: seeded ids the dynamic routes need. */
const ids = { listing: '', seller: '', order: '', auction: '' };

const ROUTES = [
  // Public
  { path: '/', auth: 'guest' },
  { path: '/login', auth: 'guest' },
  { path: '/register', auth: 'guest' },
  { path: '/search', auth: 'guest' },
  { path: '/reviews', auth: 'guest' },
  { path: '/forgot-password', auth: 'guest' },
  { path: '/reset-password', auth: 'guest' },
  { path: '/verify-email', auth: 'guest' },
  { path: '/legal', auth: 'guest' },
  { path: '/legal/terms', auth: 'guest' },
  { path: '/help', auth: 'guest' },
  { path: '/unavailable', auth: 'guest' },
  { path: '/cart', auth: 'guest' },

  // Dynamic public pages
  { path: () => `/listing/${ids.listing}`, auth: 'guest', label: '/listing/:id' },
  { path: () => `/profile/${ids.seller}`, auth: 'guest', label: '/profile/:id' },
  { path: () => `/closet/${ids.seller}`, auth: 'guest', label: '/closet/:id' },
  { path: () => `/reviews/${ids.seller}`, auth: 'guest', label: '/reviews/:sellerId' },
  { path: () => `/collections/${ids.seller}`, auth: 'guest', label: '/collections/:sellerId' },

  // Signed-in buyer
  { path: '/feed', auth: 'buyer' },
  { path: '/wishlist', auth: 'buyer' },
  { path: '/messages', auth: 'buyer' },
  { path: '/notifications', auth: 'buyer' },
  { path: '/offers', auth: 'buyer' },
  { path: '/transactions', auth: 'buyer' },
  { path: '/returns', auth: 'buyer' },
  { path: '/settings', auth: 'buyer' },
  { path: '/recently-viewed', auth: 'buyer' },
  { path: '/saved-searches', auth: 'buyer' },
  { path: '/size-recommendation', auth: 'buyer' },
  { path: '/price-suggestion', auth: 'buyer' },
  { path: '/referrals', auth: 'buyer' },
  { path: '/loyalty', auth: 'buyer' },
  { path: '/parties', auth: 'buyer' },
  { path: '/subscriptions', auth: 'buyer' },
  { path: '/offer-sharing', auth: 'buyer' },
  { path: '/social-commerce', auth: 'buyer' },
  { path: '/live-events', auth: 'buyer' },
  { path: '/trends', auth: 'buyer' },
  { path: '/trend-forecast', auth: 'buyer' },
  { path: '/video-shopping', auth: 'buyer' },
  { path: '/ar-showrooms', auth: 'buyer' },
  { path: '/ai-stylist', auth: 'buyer' },
  { path: '/mobile-settings', auth: 'buyer' },
  { path: '/virtual-try-on', auth: 'buyer' },
  { path: () => `/virtual-try-on/${ids.listing}`, auth: 'buyer', label: '/virtual-try-on/:listingId' },
  { path: '/auctions', auth: 'buyer' },

  // Signed-in seller
  { path: '/sell', auth: 'seller' },
  { path: '/seller-dashboard', auth: 'seller' },
  { path: '/seller/onboarding', auth: 'seller' },
  { path: '/seller/verification', auth: 'seller' },
  { path: '/seller/analytics', auth: 'seller' },
  { path: '/seller/listings/bulk', auth: 'seller' },
  { path: '/seller-badges', auth: 'seller' },
  { path: '/seller-communities', auth: 'seller' },
  { path: '/inventory', auth: 'seller' },
  { path: '/vendors', auth: 'seller' },
  { path: '/enterprise', auth: 'seller' },
  { path: '/fraud-protection', auth: 'seller' },
  { path: '/cross-border', auth: 'seller' },
  { path: '/auctions/create', auth: 'seller' },
  { path: () => `/listing/${ids.listing}/edit`, auth: 'seller', label: '/listing/:id/edit' },

  // Admin
  { path: '/admin', auth: 'admin' },
  { path: '/admin/legal', auth: 'admin' },
];

test.describe('41 · every page renders in a real browser', () => {
  test.setTimeout(180_000);
  let api;
  let tokens = {};
  let context;
  let page;

  test.beforeAll(async ({ browser }) => {
    api = await makeApi();
    tokens = {
      buyer: await api.login('jordan'),
      seller: await api.login('alex'),
      admin: await api.login('admin'),
    };

    const listings = await api.req('get', '/api/listings?limit=1');
    const listing = (listings.data.listings || listings.data)[0];
    ids.listing = String(listing._id);
    ids.seller = String(listing.seller?._id || listing.seller);

    const orders = await api.req('get', '/api/orders', { token: tokens.buyer });
    const orderList = orders.data.orders || orders.data;
    if (Array.isArray(orderList) && orderList.length) ids.order = String(orderList[0]._id);

    const auctions = await api.req('get', '/api/auctions', { token: tokens.buyer });
    const auctionList = auctions.data.auctions || auctions.data;
    if (Array.isArray(auctionList) && auctionList.length) ids.auction = String(auctionList[0]._id);

    context = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
  });

  test.afterAll(async () => {
    if (ids.order) {
      // Orders surface the same order for the buyer; kept for a future route.
    }
    if (context) await context.close();
    if (api) await api.dispose();
  });

  for (const route of ROUTES) {
    const label = route.label || (typeof route.path === 'string' ? route.path : 'dynamic route');

    test(`${label} mounts without an error screen`, async () => {
      // Resolved here, not at collection time: the seeded ids only exist after
      // beforeAll has run.
      const path = typeof route.path === 'function' ? route.path() : route.path;
      const pageErrors = [];
      const onError = (err) => pageErrors.push(String(err));
      page.on('pageerror', onError);
      try {
        await page.goto('/login');
        await page.evaluate((token) => {
          if (token) localStorage.setItem('token', token);
          else localStorage.removeItem('token');
        }, route.auth === 'guest' ? '' : tokens[route.auth]);

        await page.goto(path, { waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
        await page.waitForTimeout(400);

        const main = page.locator('main#main-content');
        await expect(main).toBeVisible({ timeout: 15_000 });
        const text = (await main.innerText()).replace(/\s+/g, ' ').trim();
        expect(text.length, `${label} rendered almost nothing`).toBeGreaterThan(30);
        expect(text).not.toContain('Something went wrong');
        expect(text).not.toContain('Access Error');

        const title = await page.title();
        expect(title, `${label} fell back to the 404 title`).not.toContain('Page not found');
        expect(pageErrors, `${label} threw in the browser: ${pageErrors.join(' | ')}`).toEqual([]);
      } finally {
        page.off('pageerror', onError);
      }
    });
  }
});
