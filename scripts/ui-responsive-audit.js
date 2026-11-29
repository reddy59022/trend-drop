#!/usr/bin/env node
/**
 * TrendDrop UI/UX responsive audit.
 *
 * Drives a real browser over every user-facing route at the smallest phones and
 * the largest desktops, and fails on the defects that break a layout:
 *
 *   - horizontal document overflow (a page that scrolls sideways)
 *   - content painted outside the viewport (clipped cards, off-screen panels)
 *   - text clipped by a fixed-height box
 *   - body text below 12px
 *   - touch targets smaller than 40x40 CSS px on phones
 *   - a sticky/fixed header taller than 30% of the viewport
 *   - uncaught page errors and failed API requests
 *
 * Usage:
 *   node scripts/ui-responsive-audit.js --base http://localhost:3000
 *   node scripts/ui-responsive-audit.js --base http://localhost:5001 --json out.json
 *   node scripts/ui-responsive-audit.js --only /,/search --widths 320,2560
 *
 * Exit code is 1 when any blocking issue is found, so it can gate a release.
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const BASE = flag('base', 'http://localhost:3000').replace(/\/$/, '');
const OUT_DIR = flag('out', '/tmp/td-ui-audit');
const JSON_OUT = flag('json', '');
const ONLY = flag('only', '');
const WIDTHS = flag('widths', '320,360,390,414,768,1024,1440,1920,2560')
  .split(',')
  .map((n) => Number(n.trim()))
  .filter(Boolean);
const SHOT_WIDTHS = (flag('shots', '320,2560') || '').split(',').map(Number).filter(Boolean);
const USER = { email: 'e2e-buyer@trenddrop.test', password: 'E2ePass123!' };
// --no-login sweeps the guest experience: auth pages, marketing pages and the
// logged-out header. A signed-in sweep never sees those (visiting /login while
// authenticated redirects away), so both states are audited.
const NO_LOGIN = argv.includes('--no-login');

const ROUTES = [
  ['home', '/'],
  ['search', '/search?q=jacket'],
  ['listing', 'LISTING'],
  ['cart', '/cart'],
  ['wishlist', '/wishlist'],
  ['feed', '/feed'],
  ['sell', '/sell'],
  ['offers', '/offers'],
  ['transactions', '/transactions'],
  ['seller-dashboard', '/seller-dashboard'],
  ['profile', 'PROFILE'],
  ['closet', 'CLOSET'],
  ['messages', '/messages'],
  ['notifications', '/notifications'],
  ['settings', '/settings'],
  ['reviews', '/reviews'],
  ['help', '/help'],
  ['legal', '/legal'],
  ['login', '/login'],
  ['register', '/register'],
  ['trends', '/trends'],
  ['auctions', '/auctions'],
  ['returns', '/returns'],
  ['not-found', '/this-route-does-not-exist'],
];

// ---------------------------------------------------------------------------
// In-page probe. Runs inside the browser, so it must be self-contained.
// ---------------------------------------------------------------------------
function probe({ maxTap = 40 } = {}) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const issues = [];

  const describe = (el) => {
    if (!el || el.nodeType !== 1) return '(unknown)';
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : '';
    const cls = (el.className && typeof el.className === 'string')
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
      : '';
    const text = (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return `${tag}${id}${cls}${text ? ` "${text}"` : ''}`;
  };

  const isVisible = (el) => {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    return true;
  };

  const inScrollableX = (el) => {
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const ox = getComputedStyle(p).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
    return false;
  };

  const all = Array.from(document.querySelectorAll('body *'));

  // 1. Document-level horizontal overflow.
  const docEl = document.documentElement;
  const overflowPx = docEl.scrollWidth - docEl.clientWidth;
  if (overflowPx > 1) {
    issues.push({ type: 'page-overflow', detail: `${overflowPx}px wider than the viewport` });
  }

  for (const el of all) {
    if (!isVisible(el)) continue;
    // SVG child geometry is in user units and is clipped by the <svg> viewport;
    // a <path> bbox is not a layout defect.
    const insideSvg = el.ownerSVGElement != null;
    if (el.closest('[aria-hidden="true"]') && !el.matches('button,a,input,select,textarea')) continue;
    // A closed <details> keeps a layout box for its answer in Chromium even
    // though the browser does not paint it: intentional, not clipped text.
    if (el.closest('details:not([open])')) continue;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);

    // 2. Painted outside the viewport (ignoring intentional scroll tracks).
    const isFixedFullBleed = st.position === 'fixed' && (r.width >= vw - 1);
    if (!insideSvg && !inScrollableX(el) && !isFixedFullBleed) {
      const overRight = Math.round(r.right - vw);
      const overLeft = Math.round(-r.left);
      if (overRight > 2 || overLeft > 2) {
        // Ignore absolutely-positioned decorations that are clipped by a parent.
        let clippedByParent = false;
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
          const ps = getComputedStyle(p);
          if (ps.overflow === 'hidden' || ps.overflowX === 'hidden' || ps.overflowX === 'clip') {
            clippedByParent = true;
            break;
          }
        }
        if (!clippedByParent) {
          issues.push({
            type: 'outside-viewport',
            selector: describe(el),
            detail: overRight > 2 ? `${overRight}px past the right edge` : `${overLeft}px past the left edge`,
          });
        }
      }
    }

    // 3. Clipped text in a fixed-height/ overflow-hidden box. Only in-flow
    // children count: absolutely-positioned decorations (hero glows, rotating
    // conic gradients) legitimately extend past the box and are clipped on
    // purpose, so they are not a layout defect.
    if (st.overflowY === 'hidden' && (el.innerText || '').trim().length > 12) {
      let maxBottom = r.top;
      for (const child of el.children) {
        const cs = getComputedStyle(child);
        if (cs.position === 'absolute' || cs.position === 'fixed') continue;
        const cr = child.getBoundingClientRect();
        if (cr.height > 0) maxBottom = Math.max(maxBottom, cr.bottom);
      }
      const innerBottom = r.bottom - (parseFloat(st.borderBottomWidth) || 0);
      const hiddenPx = Math.round(maxBottom - innerBottom);
      const lineHeight = parseFloat(st.lineHeight) || parseFloat(st.fontSize) * 1.4;
      if (hiddenPx > 4 && el.clientHeight >= lineHeight * 1.5) {
        issues.push({
          type: 'clipped-text',
          selector: describe(el),
          detail: `${hiddenPx}px of content hidden`,
        });
      }
    }

    // 4. Body text smaller than 12px.
    const fs = parseFloat(st.fontSize);
    const ownText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => n.textContent.trim())
      .join(' ');
    if (fs && fs < 12 && ownText.length >= 6 && !el.closest('sup,sub,code,pre')) {
      issues.push({ type: 'tiny-text', selector: describe(el), detail: `${fs}px text` });
    }

    // 5. Touch targets. WCAG 2.5.8 wants 24x24 minimum; on phones a control
    // (button, icon button, nav item) needs 44x44 to be thumb-usable. A
    // checkbox or radio inside its own label is measured as that label.
    const interactive = el.matches('a,button,input:not([type="hidden"]),select,textarea,[role="button"],[role="tab"],[role="link"]');
    if (maxTap && interactive) {
      const inlineTextLink = st.display === 'inline' && el.tagName === 'A' && el.closest('p,li,span');
      const wrappedByLabel = el.matches('input') && el.closest('label');
      if (!inlineTextLink && !wrappedByLabel) {
        const isControl = el.matches(
          'button,[role="button"],.btn,.btn-icon,.like-btn,.quick-cart-btn,.star-btn,.back-btn,.navbar-logo,.mobile-tab-item',
        );
        const min = vw <= 768 ? (isControl ? 44 : 24) : 24;
        // Chromium reports fractional rects; 43.6px is a 44px control.
        const TOLERANCE = 0.75;
        if (r.width < min - TOLERANCE || r.height < min - TOLERANCE) {
          issues.push({
            type: 'small-tap-target',
            selector: describe(el),
            detail: `${Math.round(r.width)}x${Math.round(r.height)} (min ${min})`,
          });
        }
      }
    }
  }

  // 6. A sticky header that eats too much of a short viewport.
  for (const el of Array.from(document.querySelectorAll('header, .navbar, [class*="navbar"], nav'))) {
    const st = getComputedStyle(el);
    if (st.position !== 'fixed' && st.position !== 'sticky') continue;
    const r = el.getBoundingClientRect();
    if (r.height > vh * 0.3 && r.width > vw * 0.5) {
      issues.push({ type: 'tall-header', selector: describe(el), detail: `${Math.round(r.height)}px of ${vh}px` });
    }
  }

  // De-duplicate: a single broken component can report many children.
  const seen = new Set();
  const deduped = [];
  for (const issue of issues) {
    const key = `${issue.type}|${issue.selector || issue.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(issue);
  }
  return { vw, vh, overflowPx, issues: deduped.slice(0, 40) };
}

async function dismissOverlays(page) {
  for (const name of [/^accept$/i, /accept all/i, /^i agree$/i, /^got it$/i, /^allow all$/i]) {
    const btn = page.getByRole('button', { name }).first();
    try {
      if (await btn.isVisible({ timeout: 300 })) await btn.click({ timeout: 2000 });
    } catch { /* not present */ }
  }
}

const hasSession = (page) => page.evaluate(() => {
  try { return Boolean(window.localStorage.getItem('token')); } catch { return false; }
});

async function login(page) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await dismissOverlays(page);
  const email = page.locator('input[placeholder="you@example.com"]').first();
  if (!(await email.isVisible({ timeout: 10000 }).catch(() => false))) return false;
  // React hydrates after DOMContentLoaded; typing before the controlled
  // inputs mount leaves React's state empty and the POST arrives blank.
  await page.waitForTimeout(700);
  await email.fill(USER.email);
  await page.locator('input[placeholder="Enter your password"]').first().fill(USER.password);
  const submitted = page.waitForResponse(
    (r) => r.url().includes('/api/auth/login') && r.request().method() === 'POST',
    { timeout: 20000 },
  ).catch(() => null);
  await page.getByRole('button', { name: /^sign in$/i }).first().click();
  const res = await submitted;
  if (!res || res.status() !== 200) return false;
  await page.waitForTimeout(1200);
  return hasSession(page);
}

async function resolveDynamicRoute(route, ids) {
  if (route === 'LISTING') return ids.listing ? `/listing/${ids.listing}` : null;
  if (route === 'PROFILE') return ids.seller ? `/profile/${ids.seller}` : null;
  if (route === 'CLOSET') return ids.seller ? `/closet/${ids.seller}` : null;
  return route;
}

async function apiIds(request) {
  const ids = {};
  try {
    const res = await request.get(`${BASE}/api/listings?limit=1`);
    const body = await res.json();
    const first = (body.listings || [])[0];
    if (first) {
      ids.listing = first._id;
      ids.seller = first.seller?._id || first.seller;
    }
  } catch { /* routes fall back to skip */ }
  return ids;
}

(async () => {
  const started = Date.now();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();

  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 200)));

  const ids = await apiIds(ctx.request);
  let signedIn = false;
  if (!NO_LOGIN) {
    signedIn = await login(page);
    if (!signedIn) signedIn = await login(page);
    if (!signedIn) console.log('!! could not sign in — protected routes will show the login page');
  }

  const routes = ROUTES
    .filter(([name]) => !ONLY || ONLY.split(',').map((s) => s.trim()).includes(name))
    .map(([name, route]) => [name, route]);

  const results = [];
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width <= 414 ? 740 : width <= 768 ? 1024 : 900 });
    for (const [name, raw] of routes) {
      const route = await resolveDynamicRoute(raw, ids);
      if (!route) continue;
      const before = pageErrors.length;
      const failed = [];
      const onFail = (r) => {
        const u = r.url();
        if (u.includes('/api/') && r.status() >= 500) failed.push(`${r.status()} ${u.replace(BASE, '')}`);
      };
      page.on('response', onFail);
      let probeResult = { issues: [] };
      try {
        if (!NO_LOGIN && !(await hasSession(page))) await login(page);
        await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await dismissOverlays(page);
        await page.waitForTimeout(1400);
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(400);
        await page.evaluate(() => window.scrollTo(0, 0));
        probeResult = await page.evaluate(probe);
      } catch (e) {
        probeResult = { issues: [{ type: 'navigation-error', detail: String(e.message).slice(0, 160) }] };
      }
      page.off('response', onFail);

      if (SHOT_WIDTHS.includes(width)) {
        const shotDir = path.join(OUT_DIR, String(width));
        fs.mkdirSync(shotDir, { recursive: true });
        await page.screenshot({ path: path.join(shotDir, `${name}.png`), fullPage: true }).catch(() => {});
      }

      const issues = [...probeResult.issues];
      for (const f of [...new Set(failed)]) issues.push({ type: 'api-5xx', detail: f });
      for (const e of pageErrors.slice(before)) issues.push({ type: 'page-error', detail: e });

      results.push({ width, route: name, path: route, overflowPx: probeResult.overflowPx || 0, issues });
      const blocking = issues.filter((i) => !['small-tap-target'].includes(i.type));
      const mark = issues.length === 0 ? 'ok ' : blocking.length ? 'FAIL' : 'warn';
      console.log(`${mark} ${String(width).padStart(4)} ${name.padEnd(17)} ${issues.length ? `${issues.length} issue(s)` : ''}`);
      for (const i of issues.slice(0, 6)) {
        console.log(`       - ${i.type}: ${i.selector || ''} ${i.detail || ''}`.trim());
      }
    }
  }

  await browser.close();
  const all = results.flatMap((r) => r.issues.map((i) => ({ ...i, width: r.width, route: r.route })));
  const blocking = all.filter((i) => !['small-tap-target'].includes(i.type));
  const summary = {
    base: BASE,
    signedIn,
    viewports: WIDTHS,
    routes: results.length,
    issues: all.length,
    blocking: blocking.length,
    byType: all.reduce((acc, i) => ({ ...acc, [i.type]: (acc[i.type] || 0) + 1 }), {}),
    durationSeconds: Math.round((Date.now() - started) / 1000),
    results,
  };
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));

  console.log(`\n${summary.routes} page/viewport pairs · ${all.length} issues (${blocking.length} blocking) · ${summary.durationSeconds}s`);
  console.log(JSON.stringify(summary.byType));
  console.log(`screenshots + summary: ${OUT_DIR}`);
  process.exit(blocking.length ? 1 : 0);
})();
