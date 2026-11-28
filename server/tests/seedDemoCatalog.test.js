/**
 * The demo-catalog seeder hides fixture listings from the public catalog, so
 * its detection rules are safety-critical: a false positive takes a real
 * seller's listing out of the marketplace. These tests pin both directions.
 */
const fs = require('fs');
const path = require('path');
const {
  isFixtureListing,
  catalogDoc,
  CATALOG,
  DEMO_SELLER,
  FIXTURE_TITLE_PATTERNS,
  PHOTOS,
} = require('../scripts/seed-demo-catalog');

describe('seed-demo-catalog fixture detection', () => {
  it.each([
    'PROD-E2E signoff 1795754412921 decline-test',
    'PROD-E2E core1795832145 Bulk',
    'PROD-E2E release1795829078 Video',
    'E2E Test Full',
    'E2E-Comment-signoff1795754412921',
    'RELEASE party1795754412921 S2 offer-item',
    'S26 signoff1795754412921 A',
    'S28 core1795754412921 crossborder-probe',
    'QA Test Item 3',
    'TD QA listings check',
    'Stripe sandbox verification 1795754256275',
    'Batch refund A 1795754412921',
    '$32_20260915094524_prod3 ring',
  ])('matches harness title %s', (title) => {
    expect(isFixtureListing({ title, brand: '' })).toBe(true);
  });

  it.each([
    'Wool Trench Coat',
    'S26 Wool Coat',
    'Slim Fit Jeans',
    'E2E-free lifestyle tee',
    'PROD-E2E inspired jacket',
  ])('never matches a shopper-facing title %s', (title) => {
    expect(isFixtureListing({ title, brand: 'COS' })).toBe(false);
  });

  it('matches the harness brand names even when the title looks normal', () => {
    expect(isFixtureListing({ title: 'Sample item', brand: 'E2EBrand' })).toBe(true);
    expect(isFixtureListing({ title: 'Sample item', brand: 'ReleaseBrand' })).toBe(true);
    expect(isFixtureListing({ title: 'Sample item', brand: 'SandboxBrand' })).toBe(true);
    expect(isFixtureListing({ title: 'Sample item', brand: 'Nike' })).toBe(false);
  });

  it('ignores empty and malformed documents', () => {
    expect(isFixtureListing({ title: '', brand: '' })).toBe(false);
    expect(isFixtureListing({ title: undefined, brand: undefined })).toBe(false);
    expect(isFixtureListing({})).toBe(false);
  });

  it('keeps every pattern anchored so a real title cannot contain-match', () => {
    for (const pattern of FIXTURE_TITLE_PATTERNS) {
      expect(pattern.source.startsWith('^') || pattern.source.startsWith('\\^') || pattern.source.startsWith('\\$'))
        .toBe(true);
    }
  });
});

describe('seed-demo-catalog content', () => {
  it('is a real-looking catalog covering every schema category', () => {
    const categories = new Set(CATALOG.map((entry) => entry.category));
    expect(categories).toEqual(new Set([
      'Women', 'Men', 'Kids', 'Electronics', 'Home', 'Beauty', 'Accessories', 'Clothing',
    ]));
    expect(CATALOG.length).toBeGreaterThanOrEqual(40);
  });

  it('gives every listing the fields the catalog query needs', () => {
    const titles = new Set();
    for (const entry of CATALOG) {
      expect(typeof entry.title).toBe('string');
      expect(entry.title.length).toBeGreaterThan(3);
      expect(titles.has(entry.title)).toBe(false); // upsert key must be unique
      titles.add(entry.title);
      expect(entry.price).toBeGreaterThan(0);
      expect(entry.brand.length).toBeGreaterThan(1);
      expect(entry.description.length).toBeGreaterThan(30);
      expect(['New with tags', 'New without tags', 'Good', 'Fair', 'Poor']).toContain(entry.condition);
    }
  });

  it('gives every listing a photo that ships with the client', () => {
    const demoDir = path.join(__dirname, '..', '..', 'client', 'public', 'img', 'demo');
    for (const entry of CATALOG) {
      const file = PHOTOS[entry.title];
      expect(typeof file).toBe('string');
      expect(fs.existsSync(path.join(demoDir, `${file}.jpg`))).toBe(true);
      expect(catalogDoc(entry).images).toEqual([`/img/demo/${file}.jpg`]);
    }
    // no orphan files or entries
    const files = fs.readdirSync(demoDir).filter((f) => f.endsWith('.jpg')).map((f) => f.replace(/[.]jpg$/, ''));
    expect(new Set(files).size).toBe(CATALOG.length);
    expect(Object.values(PHOTOS).sort()).toEqual(files.sort());
  });

  it('builds a live, in-stock, unboosted document with zero fake engagement', () => {
    const doc = catalogDoc(CATALOG[0]);
    expect(doc.status).toBe('active');
    expect(doc.available).toBe(true);
    expect(doc.sold).toBe(false);
    expect(doc.quantity).toBeGreaterThan(0);
    expect(doc.boost.active).toBe(false);
    expect(doc.views).toBe(0);
    expect(doc.likesCount).toBe(0);
    expect(doc.expiresAt).toBeUndefined(); // set only on insert, so re-runs are no-ops
    expect(doc.paymentBreakdown.platformFeePercent).toBe(8);
  });

  it('uses a demo seller address that cannot collide with a real account', () => {
    expect(DEMO_SELLER.email).toMatch(/@trenddrop\.demo$/);
  });
});
