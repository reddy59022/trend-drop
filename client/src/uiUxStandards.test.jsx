/**
 * UI/UX standards sweep — static checks over every page and component.
 *
 * These guard the interaction rules that are cheap to break in source and
 * invisible in review, because each defect only appears in an edge state:
 *
 *   1. no page calls window.prompt/confirm/alert — native dialogs are blocked
 *      inside the iOS/Android Capacitor WebView (they silently return null, so
 *      the flow does nothing) and they bypass the app's own dialog styling.
 *      Use the ConfirmContext dialog and services/native promptText instead.
 *   2. no money is rendered by concatenating a bare "$" in front of a value —
 *      that ignores the buyer's display currency and its decimal places.
 *      formatPrice() is the single formatter.
 *   3. an in-app link never uses <a href="/...">, which reloads the whole SPA
 *      and discards client state; internal navigation uses <Link to>.
 *   4. a catch block never reports only to the console — the user pressed a
 *      button, the request failed, and the screen showed no change at all.
 *      Every catch surfaces the failure (toast, inline error state) or
 *      rethrows to an error boundary.
 *
 * Each file is a separate case so a regression names the file that caused it.
 * Comments are stripped first so documentation about a rule cannot fail it.
 */
const fs = require('fs');
const path = require('path');

const SRC = path.resolve(__dirname);
const SKIP_DIRS = new Set(['__tests__', 'node_modules', 'build', 'coverage']);
const UI_DIRS = ['pages', 'components'];

const walk = (dir) => {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.jsx?$/.test(entry.name) && !/\.test\.js$/.test(entry.name)) out.push(full);
  }
  return out;
};

const FILES = UI_DIRS.flatMap((dir) => {
  const full = path.join(SRC, dir);
  return fs.existsSync(full) ? walk(full) : [];
});

/** Remove JS and JSX comments so prose about markup is not scanned as markup. */
const stripComments = (source) => source
  .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const sourceOf = new Map(FILES.map((file) => [file, stripComments(fs.readFileSync(file, 'utf8'))]));
// Sources are .jsx now; report them with a .js label so the excused-file
// table below (and the failure text) stays stable.
const relative = (file) => path.relative(SRC, file).replace(/\.jsx$/, '.js');

/** Every catch block with its body, brace-balanced. Nested catches report separately. */
const catchBlocks = (source) => {
  const blocks = [];
  const opener = /catch\s*(?:\([^)]*\))?\s*\{/g;
  let match;
  while ((match = opener.exec(source))) {
    let i = opener.lastIndex;
    let depth = 1;
    while (i < source.length && depth > 0) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') depth -= 1;
      i += 1;
    }
    blocks.push(source.slice(match.index, i));
    opener.lastIndex = match.index + match[0].length;
  }
  return blocks;
};

/** A catch counts as surfaced when it shows the failure or hands it on. */
const SURFACES_FAILURE = /toast\.|set[A-Za-z]*(?:Error|Failed|Failure)[A-Za-z]*\(|setState\(|throw\b|window\.location/;

const cases = (label, matcher) => FILES.flatMap((file) => matcher(sourceOf.get(file)).map((hit, index) => ({
  name: `${relative(file)} ${label} #${index + 1}`,
  file: relative(file),
  hit,
})));

const testEach = (hits, assert) => {
  if (!hits.length) return; // nothing to flag; Jest rejects an empty each table
  const byName = new Map(hits.map((h) => [h.name, h]));
  test.each(hits.map((h) => [h.name]))('%s', (name) => assert(byName.get(name)));
};

describe('native dialogs are never used in app screens', () => {
  const hits = cases('a', (source) => [...source.matchAll(/window\.(prompt|confirm|alert)\s*\(/g)].map((m) => m[0]));

  test('the sweep sees screens to check', () => {
    expect(FILES.length).toBeGreaterThan(50);
  });

  testEach(hits, ({ hit }) => expect(hit).toBe(''));
});

describe('money never renders with a hard-coded currency symbol', () => {
  // `$${value}` / '$' + value bake USD into every screen, whatever the buyer's
  // display currency or the currency's decimal places.
  const hits = cases('a', (source) => [
    ...[...source.matchAll(/`\$\$\{/g)].map((m) => m[0]),
    ...[...source.matchAll(/['"]\$['"]\s*\+/g)].map((m) => m[0]),
  ]);

  testEach(hits, ({ hit }) => expect(hit).toBe(''));
});

describe('in-app navigation keeps the SPA mounted', () => {
  const hits = cases('a', (source) => [...source.matchAll(/<a\b[^>]*href="\/[^"]*"[^>]*>/g)]
    .map((m) => m[0])
    .filter((tag) => !/target="_blank"/.test(tag)));

  testEach(hits, ({ hit }) => expect(hit).toBe(''));
});

// Work that is deliberately silent: it runs before the user can act or while
// they type, it already has a visible fallback of its own, and a toast would
// interrupt them for a background step they did not ask for.
const SILENT_BY_DESIGN = [
  { file: 'pages/Cart.js', label: 'Stripe init error', reason: 'checkout reports payment failures at the point of payment' },
  { file: 'pages/Cart.js', label: 'Failed to release the payment authorization', reason: 'safety release on unmount; a toast cannot fix a stranded hold' },
  { file: 'pages/Cart.js', label: 'Failed to release the unused credit intent', reason: 'safety release on unmount; the checkout error path already shows' },
  { file: 'pages/AuctionDetail.js', label: 'Error creating peer connection for viewer', reason: 'live-stream transport has its own viewer fallback' },
  { file: 'pages/AuctionDetail.js', label: 'Error handling stream offer', reason: 'live-stream transport has its own viewer fallback' },
  { file: 'pages/AuctionDetail.js', label: 'Error setting up viewer peer connection', reason: 'live-stream transport has its own viewer fallback' },
  { file: 'pages/Sell.js', label: 'Boost config unavailable', reason: 'optional add-on; listing publishes without it' },
  { file: 'pages/Sell.js', label: 'Compression error', reason: 'falls back to the original file so the photo still uploads' },
  { file: 'pages/Search.js', label: 'Error loading suggestions', reason: 'progressive enhancement while typing' },
];

describe('a failed request is never reported only to the console', () => {
  const hits = cases('a', (source) => catchBlocks(source)
    .filter((block) => /console\.(error|log)\s*\(/.test(block))
    .filter((block) => !SURFACES_FAILURE.test(block))
    .map((block) => {
      const label = (block.match(/console\.(?:error|log)\s*\(\s*(?:'([^']*)'|"([^"]*)")/) || []);
      return label[1] || label[2] || '';
    })
    .filter((label, _i, all) => all.indexOf(label) === _i));

  test('error boundaries may log and render their fallback', () => {
    // ErrorBoundary converts the failure into a rendered fallback instead of a
    // toast; it has no page-level screen to attach feedback to.
    expect(FILES.map(relative)).toContain('components/ErrorBoundary.js');
  });

  testEach(hits, ({ name, file, hit: label }) => {
    // The boundary renders getDerivedStateFromError's fallback for the user.
    if (file === 'components/ErrorBoundary.js') return;
    const excused = SILENT_BY_DESIGN.some((entry) => entry.file === file && entry.label.replace(/:$/, '') === label.replace(/:$/, ''));
    expect(excused ? '' : `silent failure in ${name}`).toBe('');
  });
});
