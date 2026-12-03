/**
 * 40 · UI actions persist to the database.
 *
 * Every test starts in the browser (a real click on the real page) and then
 * reads the same record back through the API, so it passes only when the click
 * reached storage rather than local component state. The record is created by
 * this spec, so no earlier spec in the suite can leave it sold, offered on or
 * already followed.
 *
 * The same file runs in CI against MongoMemoryServer (playwright.inmem.config)
 * and locally against a real mongod (playwright.localdb.config).
 */
const { test, expect } = require('@playwright/test');
const { makeApi, RUN_ID, BASE_URL } = require('./helpers');

const TITLE = `S40 ${RUN_ID} persisted coat`;

const listingBody = (price) => ({
  title: TITLE,
  description: 'Created for the persistence spec: one buyer, one seller, real clicks.',
  price,
  originalPrice: price + 20,
  category: 'Women',
  brand: 'S40Brand',
  size: 'M',
  condition: 'New with tags',
  color: 'Navy',
  quantity: 2,
  currency: 'USD',
  shipsFrom: 'US',
});

test.describe('40 · UI actions persist to the database', () => {
  let api;
  let sellerToken;
  let buyerToken;
  let sellerId;
  let buyerId;
  let listingId;
  let context;
  let page;

  test.beforeAll(async ({ browser }) => {
    api = await makeApi();
    sellerToken = await api.login('alex');
    buyerToken = await api.login('jordan');
    const seller = await api.me('alex');
    const buyer = await api.me('jordan');
    sellerId = String((seller.user || seller)._id);
    buyerId = String((buyer.user || buyer)._id);

    const created = await api.req('post', '/api/listings', { token: sellerToken, body: listingBody(80) });
    expect(created.status, JSON.stringify(created.data)).toBe(201);
    listingId = String((created.data.listing || created.data)._id);

    context = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    await page.goto('/login');
    await page.evaluate((token) => localStorage.setItem('token', token), buyerToken);
  });

  test.afterAll(async () => {
    if (context) await context.close();
    if (api) await api.dispose();
  });

  test('S40.1 add-to-bag → item is in the stored cart after a reload', async () => {
    await page.goto(`/listing/${listingId}`);
    await expect(page.getByRole('heading', { name: TITLE })).toBeVisible();

    // The click writes to the cart in the background and then navigates, so
    // wait for the write itself: a fixed pause loses the race under a loaded
    // suite and the reload would then abort the in-flight POST.
    const stored = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/cart/items'
    );
    await page.getByRole('button', { name: /Add to Bag/i }).first().click();
    const storedResponse = await stored;
    expect(storedResponse.ok(), `add to bag answered ${storedResponse.status()}`).toBeTruthy();

    // A reload proves the line came back from the server, not from React state.
    await page.reload();
    await page.goto('/cart');
    await expect(page.getByText(TITLE, { exact: false }).first()).toBeVisible({ timeout: 20_000 });

    const cart = await api.req('get', '/api/cart', { token: buyerToken });
    expect(cart.status).toBe(200);
    const items = cart.data?.cart?.items || [];
    const line = items.find((i) => String(i.listing?._id || i.listing) === listingId);
    expect(line, `cart should contain ${listingId}: ${JSON.stringify(items)}`).toBeTruthy();
    expect(line.listing.title).toBe(TITLE);
  });

  test('S40.2 wishlist heart → listing is stored in the wishlist', async () => {
    // Start from "not wishlisted" so the click always means add: the listing
    // detail page also renders similar-item cards, and their hearts belong to
    // other listings. The card in the results grid names this listing.
    await api.req('delete', `/api/wishlist/${listingId}`, { token: buyerToken });
    await page.goto(`/search?q=${encodeURIComponent(TITLE)}`);

    const heart = page.getByRole('button', { name: `Like ${TITLE}` }).first();
    await expect(heart).toBeVisible({ timeout: 20_000 });
    await heart.click();
    await expect(page.getByRole('button', { name: `Unlike ${TITLE}` }).first()).toBeVisible({ timeout: 10_000 });

    const wishlist = await api.req('get', '/api/wishlist', { token: buyerToken });
    expect(wishlist.status).toBe(200);
    const ids = (Array.isArray(wishlist.data) ? wishlist.data : []).map((i) => String(i.listing?._id || i.listing));
    expect(ids).toContain(listingId);

    // The heart must also come back filled from server state on a fresh load.
    await page.reload();
    await expect(page.getByRole('button', { name: `Unlike ${TITLE}` }).first()).toBeVisible({ timeout: 20_000 });
  });

  test('S40.3 follow button → follower relation is stored on the seller', async () => {
    const before = await api.req('get', `/api/users/${sellerId}`);
    expect(before.status).toBe(200);
    const followersBefore = (before.data.user || before.data).followers || [];
    const wasFollowing = followersBefore.some((f) => String(f._id || f) === buyerId);

    await page.goto(`/profile/${sellerId}`);
    // The stats row has plain "Followers" / "Following" buttons that open the
    // people dialog; the action is Follow ⇄ Unfollow.
    const button = page.getByRole('button', { name: wasFollowing ? 'Unfollow' : 'Follow', exact: true }).first();
    await expect(button).toBeVisible();
    await button.click();
    await expect(page.getByRole('button', { name: wasFollowing ? 'Follow' : 'Unfollow', exact: true }).first())
      .toBeVisible({ timeout: 10_000 });

    const after = await api.req('get', `/api/users/${sellerId}`);
    const followersAfter = (after.data.user || after.data).followers || [];
    const isFollowingNow = followersAfter.some((f) => String(f._id || f) === buyerId);
    expect(isFollowingNow).toBe(!wasFollowing);
  });

  test('S40.4 compose a message in the thread → text is stored in the conversation', async () => {
    const text = `S40 ${RUN_ID} sent from the browser`;
    const opener = await api.req('post', '/api/messages', {
      token: buyerToken,
      body: { recipientId: sellerId, listingId, text: 'Opening the thread for the persistence check' },
    });
    expect([200, 201]).toContain(opener.status);

    await page.goto('/messages');
    const threadRow = page.locator('.page-container button', { hasText: 'E2E Seller' }).first();
    await expect(threadRow).toBeVisible({ timeout: 20_000 });
    await threadRow.click();

    const input = page.getByLabel(/^Message /).first();
    await expect(input).toBeVisible();
    await input.fill(text);
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.getByText(text, { exact: false }).first()).toBeVisible({ timeout: 15_000 });

    const conversation = await api.req('get', `/api/messages/conversation/${sellerId}`, { token: buyerToken });
    expect(conversation.status).toBe(200);
    expect(JSON.stringify(conversation.data)).toContain(text);
  });

  test('S40.5 Make Offer → offer is stored for the seller', async () => {
    await page.goto(`/listing/${listingId}`);
    await page.getByRole('button', { name: 'Make Offer' }).click();
    const amount = page.locator('#offer-modal-your-offer');
    await expect(amount).toBeVisible();
    await amount.fill('60');
    await page.getByRole('button', { name: 'Send Offer' }).click();

    await expect(page.getByText(/Offer sent successfully/i).first()).toBeVisible({ timeout: 15_000 });
    const received = await api.req('get', '/api/offers/received', { token: sellerToken });
    expect(received.status).toBe(200);
    const offer = (Array.isArray(received.data) ? received.data : []).find(
      (o) => String(o.listing?._id || o.listing) === listingId
    );
    expect(offer, JSON.stringify(received.data)).toBeTruthy();
    expect(offer.amount).toBe(60);
  });

  test('S40.6 a price change written to the database shows up in search', async () => {
    const updated = await api.req('put', `/api/listings/${listingId}`, {
      token: sellerToken,
      body: listingBody(66),
    });
    expect([200, 201]).toContain(updated.status);
    const price = (updated.data.listing || updated.data).price;
    expect(price).toBe(66);

    await page.goto(`/search?q=${encodeURIComponent(TITLE)}`);
    await expect(page.getByText(TITLE, { exact: false }).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('$66.00').first()).toBeVisible();
  });
});
