/**
 * 47 · Shopper catalog controls: sort, filter, paginate, view a product.
 *
 * Read-only journeys a shopper performs every day. They assert what the person
 * sees — the order of prices, the conditions on the cards, that page two is a
 * different set, that product photos actually render — not which endpoint ran.
 */
const { test, expect } = require('@playwright/test');
const { BASE_URL, IS_PROD } = require('./helpers');

const cardLinks = (page) => page.locator('a[href*="/listing/"]');

/** Current price (the first $amount in a card), in display order. */
const cardPrices = async (page) => {
  const texts = await cardLinks(page).allTextContents();
  return texts
    .map((text) => (text.match(/\$([\d,]+(?:\.\d{2})?)/) || [])[1])
    .filter(Boolean)
    .map((raw) => Number(raw.replace(/,/g, '')));
};

test.describe('47 · shopper catalog', () => {
  // This spec measures the real catalogue: several pages of stock, every
  // condition present. The local harness seed is smaller, so it skips here.
  test.skip(!IS_PROD, 'needs the production catalogue');

  test('S47.1 price: low to high actually orders the cards', async ({ page }) => {
    await page.goto(`${BASE_URL}/search?sort=price_low`);
    await expect(cardLinks(page).first()).toBeVisible();

    const prices = await cardPrices(page);
    expect(prices.length).toBeGreaterThan(1);

    const sorted = [...prices].sort((a, b) => a - b);
    expect(prices).toEqual(sorted);
  });

  test('S47.2 the condition filter only shows that condition', async ({ page }) => {
    await page.goto(`${BASE_URL}/search?condition=${encodeURIComponent('New with tags')}`);
    await expect(cardLinks(page).first()).toBeVisible();

    const texts = await cardLinks(page).allTextContents();
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) {
      expect(text).toContain('New with tags');
      // The near-identical sibling condition must not leak into the result.
      expect(text).not.toContain('New without tags');
    }
  });

  test('S47.3 page two is a different page of results', async ({ page }) => {
    await page.goto(`${BASE_URL}/search?page=1`);
    await expect(cardLinks(page).first()).toBeVisible();
    const first = await cardLinks(page).evaluateAll((els) => els.map((e) => e.getAttribute('href')));

    await page.goto(`${BASE_URL}/search?page=2`);
    await expect(cardLinks(page).first()).toBeVisible();
    const second = await cardLinks(page).evaluateAll((els) => els.map((e) => e.getAttribute('href')));

    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    expect(first.filter((href) => second.includes(href))).toEqual([]);
  });

  test('S47.4 product photos render with alt text', async ({ page }) => {
    await page.goto(`${BASE_URL}/search`);
    await expect(cardLinks(page).first()).toBeVisible();
    const hrefs = await cardLinks(page).evaluateAll((els) => els.slice(0, 3).map((e) => e.getAttribute('href')));

    for (const href of hrefs) {
      await page.goto(`${BASE_URL}${href}`);
      const images = page.locator('main img');
      await expect(images.first()).toBeVisible();

      // Scroll the gallery into view and wait for every image to settle, so a
      // photo still in flight is not mistaken for a broken one.
      await page.evaluate(async () => {
        const step = Math.round(window.innerHeight * 0.8);
        for (let y = 0; y < document.body.scrollHeight; y += step) {
          window.scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 120));
        }
        window.scrollTo(0, 0);
      });
      await page.evaluate(() => Promise.all(Array.from(document.images).map((img) => (img.complete
        ? null
        : new Promise((resolve) => {
          img.addEventListener('load', resolve, { once: true });
          img.addEventListener('error', resolve, { once: true });
        })))));

      const broken = await images.evaluateAll((els) => els
        .filter((img) => img.getAttribute('src'))
        .filter((img) => !img.complete || img.naturalWidth === 0)
        .map((img) => img.getAttribute('src')));
      expect(broken, `broken images on ${href}`).toEqual([]);

      // alt="" is right for a decorative avatar repeated beside the seller's
      // name; a missing alt attribute is not.
      const unlabelled = await images.evaluateAll((els) => els
        .filter((img) => img.getAttribute('src'))
        .filter((img) => img.getAttribute('alt') === null)
        .map((img) => img.getAttribute('src')));
      expect(unlabelled, `images without any alt on ${href}`).toEqual([]);
    }
  });
});
