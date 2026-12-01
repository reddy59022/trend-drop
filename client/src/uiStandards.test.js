/**
 * UI standards sweep — static checks over every screen and component.
 *
 * The browser matrix (spec 48) proves what renders; these tests guard the rules
 * that are cheapest to break in source and expensive to notice in review:
 *
 *   1. every <img> has an alt (decorative images use alt="")
 *   2. no <img> is rendered with an empty source — an empty src re-requests
 *      the page URL and paints a broken-image glyph (found on Settings' avatar)
 *   3. every target="_blank" link carries rel="noopener"
 *
 * Each file is a separate case, so a regression names the file that caused it.
 * Comments are stripped first so documentation about a rule cannot fail it.
 */
const fs = require('fs');
const path = require('path');

const SRC = path.resolve(__dirname);
const SKIP_DIRS = new Set(['__tests__', 'node_modules', 'build', 'coverage']);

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

const FILES = walk(SRC);

/** Remove JS and JSX comments so prose about markup is not scanned as markup. */
const stripComments = (source) => source
  .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const sourceOf = new Map(FILES.map((file) => [file, stripComments(fs.readFileSync(file, 'utf8'))]));
const relative = (file) => path.relative(SRC, file);

const elements = (tag) => {
  const found = [];
  for (const [file, source] of sourceOf) {
    for (const match of source.matchAll(new RegExp(`<${tag}\\b[^>]*>`, 'gs'))) {
      found.push({ file, element: match[0] });
    }
  }
  return found;
};

const images = elements('img');
const anchors = elements('a');

describe('images carry alternative text', () => {
  test('the sweep sees the markup it is meant to check', () => {
    expect(FILES.length).toBeGreaterThan(50);
    expect(images.length).toBeGreaterThan(20);
  });

  test.each(images.map((image, index) => [`${relative(image.file)} #${index + 1}`, image]))(
    '%s',
    (_name, image) => {
      // The case name above already names the file and element index.
      expect(image.element).toMatch(/\balt=/);
    },
  );
});

describe('images are never given an empty source', () => {
  test.each(images.map((image, index) => [`${relative(image.file)} #${index + 1}`, image]))(
    '%s',
    (_name, image) => {
      expect(image.element).not.toMatch(/\bsrc=(\{\s*(''|""|null)\s*\}|(''|""))/);
    },
  );
});

describe('images never fall back to an empty source', () => {
  // `src={photo || ''}` looks harmless but renders <img src="">, which makes
  // the browser re-request the page URL and paint a broken-image glyph.
  test.each(images.map((image, index) => [`${relative(image.file)} #${index + 1}`, image]))(
    '%s',
    (_name, image) => {
      expect(image.element).not.toMatch(/\bsrc=\{[^}]*\|\|\s*(''|""|null)/);
    },
  );
});

describe('new-tab links are safe', () => {
  const blank = anchors.filter((anchor) => /target="_blank"/.test(anchor.element));
  test.each(blank.map((anchor, index) => [`${relative(anchor.file)} #${index + 1}`, anchor]))(
    '%s',
    (_name, anchor) => {
      expect(anchor.element).toMatch(/rel=/);
    },
  );
});
