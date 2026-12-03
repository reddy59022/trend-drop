/**
 * 48 · Responsive / UX matrix: one screen, every device class.
 *
 * Spec 41 proves a route mounts and spec 46 proves it does not throw. Neither
 * says anything about the sizes a real customer holds: a 320px iPhone SE, a
 * 390px iPhone in Safari (smaller than Chrome's 393), a 360dp Android, an iPad
 * at 768/834/1024, a laptop, a 1920 monitor, a 2560 display.
 *
 * Every case below opens the route at its own viewport and asserts the same
 * set of contract rules:
 *
 *   · no horizontal scrolling
 *   · exactly one h1 (a screen reader's page landmark)
 *   · no visible text below 12px
 *   · every interactive target's effective area is at least 24×24 (WCAG 2.5.8);
 *     header, drawer and dock controls at least 44×44 on touch widths
 *   · no image with an empty src or a source that failed to decode
 *   · the fixed header does not cover the page's heading
 *   · a non-empty document title, <html lang> and a zoomable viewport
 *
 * Three of the twelve sizes repeat in dark mode, so every rule is enforced on
 * both themes.
 *
 * The list of screens and sizes is data: add a row and the whole cross-product
 * is covered, so breadth grows without duplicating the rules.
 */
const { test, expect } = require('@playwright/test');
const { makeApi, BASE_URL } = require('./helpers');

/** Phones → tablets → desktops. `touch` marks the widths that use the mobile chrome. */
const SCREENS = [
  { name: 'iPhone SE 320×568', width: 320, height: 568, touch: true },
  { name: 'Android 360×640', width: 360, height: 640, touch: true },
  { name: 'iPhone 375×812', width: 375, height: 812, touch: true },
  { name: 'iPhone 13 Safari 390×664', width: 390, height: 664, touch: true },
  { name: 'iPhone Max 430×932', width: 430, height: 932, touch: true },
  { name: 'iPhone landscape 750×342', width: 750, height: 342, touch: true },
  { name: 'iPad 768×1024', width: 768, height: 1024, touch: true },
  { name: 'iPad Pro 834×1112', width: 834, height: 1112, touch: true },
  { name: 'iPad landscape 1024×768', width: 1024, height: 768, touch: true },
  { name: 'Laptop 1440×900', width: 1440, height: 900, touch: false },
  { name: 'Desktop 1920×1080', width: 1920, height: 1080, touch: false },
  { name: 'Monitor 2560×1440', width: 2560, height: 1440, touch: false },

  // Dark mode is a first-class theme, so it gets its own passes at the three
  // shapes people actually use it on. `theme: 'dark'` seeds localStorage and
  // the case asserts the document really switched before judging layout.
  { name: 'iPhone 13 Safari dark 390×664', width: 390, height: 664, touch: true, theme: 'dark' },
  { name: 'iPad dark 834×1112', width: 834, height: 1112, touch: true, theme: 'dark' },
  { name: 'Desktop dark 1440×900', width: 1440, height: 900, touch: false, theme: 'dark' },
];

/** The screens a shopper actually lives in, with the account each one needs. */
const SCREENS_BY_ROUTE = [
  { path: '/', label: 'home', auth: 'guest' },
  { path: '/search', label: 'search', auth: 'guest' },
  { path: '/login', label: 'login', auth: 'guest' },
  { path: '/help', label: 'help', auth: 'guest' },
  { path: '/feed', label: 'feed', auth: 'jordan' },
  { path: '/cart', label: 'cart', auth: 'jordan' },
  { path: '/wishlist', label: 'wishlist', auth: 'jordan' },
  { path: '/settings', label: 'settings', auth: 'jordan' },
  { path: '/transactions', label: 'transactions', auth: 'jordan' },
  { path: '/notifications', label: 'notifications', auth: 'jordan' },
  // The dashboard mounts its seller-status pill once /api/seller/status answers;
  // wait for it so the target-size rule measures the pill and not the gap it
  // leaves behind (the audit used to race it, passing or failing by timing).
  { path: '/seller-dashboard', label: 'seller dashboard', auth: 'alex', ready: '.seller-status-pill' },
  { path: '/seller/status', label: 'seller status', auth: 'alex' },
  { path: () => `/listing/${state.listingId}`, label: 'listing detail', auth: 'guest' },
];

/** Filled in beforeAll: a listing the detail page can render. */
const state = { listingId: '' };
const tokens = {};

/**
 * Runs inside the page. Returns a list of human-readable violations, empty
 * when the screen honours the contract above.
 */
const audit = ({ touch }) => {
  const issues = [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && r.bottom > 0 && r.top < vh * 3;
  };
  const describe = (el) => {
    const label = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('name') || el.type || el.tagName)
      .replace(/\s+/g, ' ').trim().slice(0, 40);
    const cls = typeof el.className === 'string' ? el.className.split(' ')[0] : '';
    return `${label}${cls ? ` (.${cls})` : ''}`;
  };

  const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  if (overflow > 1) issues.push(`horizontal scroll: ${overflow}px`);

  const h1s = document.querySelectorAll('h1');
  if (h1s.length !== 1) issues.push(`expected exactly one h1, found ${h1s.length}`);

  // 12px text floor — anything smaller is unreadable on a phone in daylight.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.textContent.trim()) continue;
    const el = node.parentElement;
    if (!el || seen.has(el) || el.closest('script,style,noscript') || !visible(el)) continue;
    seen.add(el);
    const size = parseFloat(getComputedStyle(el).fontSize);
    if (size > 0 && size < 12) issues.push(`text at ${size}px: "${node.textContent.trim().slice(0, 24)}"`);
  }

  // Effective target: a checkbox inside a label is tapped through the label.
  const targetRect = (el) => {
    if (/^(checkbox|radio)$/.test(el.type || '')) {
      const label = el.closest('label');
      if (label) return label.getBoundingClientRect();
    }
    return el.getBoundingClientRect();
  };
  for (const el of document.querySelectorAll('button, a, input:not([type="hidden"]), select, textarea, [role="button"]')) {
    if (!visible(el)) continue;
    // Inline links inside running text are exempt (WCAG 2.5.8).
    if (el.tagName === 'A' && el.closest('p, li, span.td-inline-link')) continue;
    const r = targetRect(el);
    // 0.5px slack: a 24px control measures 23.5px on fractional layouts.
    if (r.width < 23.5 || r.height < 23.5) {
      issues.push(`target ${Math.round(r.width)}×${Math.round(r.height)}: ${describe(el)}`);
    }
  }

  if (touch) {
    for (const el of document.querySelectorAll('.navbar button, .navbar a, .mobile-tab-bar a, .navbar-menu a, .navbar-menu button')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 44 || r.height < 44) {
        issues.push(`nav target ${Math.round(r.width)}×${Math.round(r.height)}: ${describe(el)}`);
      }
    }
  }

  for (const img of document.querySelectorAll('img')) {
    if (!visible(img)) continue;
    const src = img.getAttribute('src');
    if (!src) issues.push(`image without a source (alt="${img.alt}")`);
    else if (img.complete && img.naturalWidth === 0) issues.push(`image failed to load: ${src.slice(-48)}`);
  }

  const navbar = document.querySelector('.navbar');
  const heading = document.querySelector('h1');
  if (navbar && heading && getComputedStyle(navbar).position === 'fixed') {
    const navBottom = navbar.getBoundingClientRect().bottom;
    if (heading.getBoundingClientRect().top < navBottom - 4) {
      issues.push(`heading starts ${Math.round(navBottom - heading.getBoundingClientRect().top)}px under the fixed header`);
    }
  }

  if (!document.title || !document.title.trim()) issues.push('empty document title');
  if (document.documentElement.lang !== 'en') issues.push(`html lang is "${document.documentElement.lang}"`);
  // Big screens: a page wrapper may never run edge to edge, and running text
  // stays near the 75-character measure (a 2500px paragraph is unreadable).
  if (vw >= 1920) {
    const wrapper = document.querySelector('main > *');
    if (wrapper && wrapper.getBoundingClientRect().width > 1600) {
      issues.push(`page wrapper ${Math.round(wrapper.getBoundingClientRect().width)}px wide on a ${vw}px screen`);
    }
    for (const el of document.querySelectorAll('main p, main li')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      const fontSize = parseFloat(getComputedStyle(el).fontSize) || 16;
      // Character measure, not pixels: a hero paragraph at 25.5px may legally be
      // 1200px wide while still holding ~75 characters per line.
      if (r.width / fontSize > 80) issues.push(`line ${Math.round(r.width)}px long: "${el.textContent.trim().slice(0, 24)}"`);
    }
  }

  const viewportMeta = document.querySelector('meta[name="viewport"]');
  if (!viewportMeta) issues.push('missing viewport meta');
  else if (/user-scalable\s*=\s*no|maximum-scale\s*=\s*1(\.0)?\b/.test(viewportMeta.content)) {
    issues.push('viewport blocks pinch zoom');
  }

  return { issues, vw, width: document.documentElement.scrollWidth };
};

test.describe('48 · responsive / UX matrix', () => {
  test.beforeAll(async () => {
    const api = await makeApi();
    tokens.jordan = await api.login('jordan');
    tokens.alex = await api.login('alex');
    const listing = await api.req('get', '/api/listings?limit=1');
    const first = listing.data?.listings?.[0] || listing.data?.items?.[0] || listing.data?.[0];
    expect(first?._id, 'a seeded listing is needed for the detail screen').toBeTruthy();
    state.listingId = first._id;
  });

  for (const screen of SCREENS) {
    for (const route of SCREENS_BY_ROUTE) {
      test(`${route.label} · ${screen.name}`, async ({ browser }) => {
        const theme = screen.theme || 'light';
        const context = await browser.newContext({
          baseURL: BASE_URL,
          viewport: { width: screen.width, height: screen.height },
          hasTouch: screen.touch,
          isMobile: screen.touch,
          deviceScaleFactor: screen.touch ? 2 : 1,
          colorScheme: theme,
        });
        const page = await context.newPage();
        await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
        const token = route.auth === 'guest' ? null : tokens[route.auth];
        if (token) await page.addInitScript((t) => localStorage.setItem('token', t), token);

        const path = typeof route.path === 'function' ? route.path() : route.path;
        const response = await page.goto(path, { waitUntil: 'load' });
        expect(response && response.status(), `${path} should respond 2xx`).toBeLessThan(400);
        // Pages paint their data-driven heading a beat after `load`. Waiting for
        // it is what a person does; a page that never renders one still fails
        // below when the timeout expires.
        await page.waitForSelector('h1', { timeout: 8000 }).catch(() => {});
        if (route.ready) await page.waitForSelector(route.ready, { timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(250);

        // Guard the guard: if dark mode silently failed to apply, every dark
        // case would be a duplicate of its light twin.
        expect(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), `${path} theme`).toBe(theme);

        const result = await page.evaluate(audit, { touch: screen.touch });
        await context.close();

        // One assertion per rule keeps a failure report readable.
        expect(result.issues.filter((i) => i.startsWith('horizontal scroll')), `${path} overflows at ${screen.name}`).toEqual([]);
        expect(result.issues.filter((i) => i.includes('h1')), `${path} heading count at ${screen.name}`).toEqual([]);
        expect(result.issues.filter((i) => i.startsWith('text at')), `${path} small text at ${screen.name}`).toEqual([]);
        expect(result.issues.filter((i) => /^(nav )?target /.test(i)), `${path} small targets at ${screen.name}`).toEqual([]);
        expect(result.issues.filter((i) => i.startsWith('image')), `${path} images at ${screen.name}`).toEqual([]);
        expect(result.issues.filter((i) => i.includes('fixed header')), `${path} header clearance at ${screen.name}`).toEqual([]);
        expect(result.issues.filter((i) => /title|lang|viewport/.test(i)), `${path} document head at ${screen.name}`).toEqual([]);
        expect(result.issues.filter((i) => /^(page wrapper|line )/.test(i)), `${path} readability at ${screen.name}`).toEqual([]);
      });
    }
  }
});
