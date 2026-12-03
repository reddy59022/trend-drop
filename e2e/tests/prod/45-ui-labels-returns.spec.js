/**
 * 45 · Seller shipping-label actions and the seller-side return workflow.
 *
 * Both flows had routes on the server and no control in the browser: the label
 * card did not exist and an accepted return could only be progressed with curl.
 */
const { test, expect } = require('@playwright/test');
const { makeApi, RUN_ID, BASE_URL, deliverShipment, requestOrderReturnWithEvidence } = require('./helpers');
const { login } = require('../../helpers');

const SELLER = { email: 'e2e-seller2@trenddrop.test', password: 'E2ePass123!' };
const BUYER = { email: 'e2e-buyer@trenddrop.test', password: 'E2ePass123!' };

const SHIPPING = {
  fullName: 'E2E Buyer', street1: '700 Label Rd', city: 'Austin', state: 'TX',
  postalCode: '78701', country: 'US', phone: '+15555550700',
};

async function purchase(api, token, listingId) {
  const ci = await api.req('post', '/api/payments/create-intent', {
    token,
    body: { items: [{ listingId }], shippingAddress: SHIPPING },
  });
  expect(ci.status).toBe(200);
  const tc = await api.req('post', '/api/payments/test-confirm', { token, body: { paymentIntentId: ci.data.paymentIntentId } });
  expect(tc.status).toBe(200);
  const conf = await api.req('post', '/api/payments/confirm-batch', {
    token,
    body: { paymentIntentId: ci.data.paymentIntentId, items: [{ listingId }], shippingAddress: SHIPPING },
  });
  expect([200, 201]).toContain(conf.status);
  return { orderId: String(conf.data.orders[0]._id), txnId: String(conf.data.transactions[0]._id) };
}

test.describe('45 · shipping labels and returns through the browser', () => {
  test.setTimeout(300_000);

  let api;
  let sellerToken;
  let sellerId;
  let buyerToken;
  let listingId;
  let orderId;
  let txnId;
  let sellerCtx;
  let sellerPage;
  let buyerCtx;
  let buyerPage;

  test.beforeAll(async ({ browser }) => {
    api = await makeApi();
    sellerToken = await api.login('seller2');
    const meSeller = await api.me('seller2');
    sellerId = String(meSeller.user?._id || meSeller._id);
    buyerToken = await api.login('jordan');

    const created = await api.req('post', '/api/listings', {
      token: sellerToken,
      body: {
        title: `S45 ${RUN_ID} label fixture`,
        description: 'Fixture for label and return actions.',
        price: 60, category: 'Men', condition: 'Good', quantity: 2,
        shipsFrom: 'US', currency: 'USD', domesticShipping: 'true',
      },
    });
    expect([200, 201], JSON.stringify(created.data)).toContain(created.status);
    listingId = String((created.data.listing || created.data)._id);

    const purchased = await purchase(api, buyerToken, listingId);
    orderId = purchased.orderId;
    txnId = purchased.txnId;

    sellerCtx = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    sellerPage = await sellerCtx.newPage();
    await login(sellerPage, SELLER);

    buyerCtx = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 900 } });
    buyerPage = await buyerCtx.newPage();
    await login(buyerPage, BUYER);
  });

  test.afterAll(async () => {
    // A refunded return puts the seller under trust review; clear it so later
    // specs can still create listings with this seeded account.
    try {
      const adminToken = await api.login('admin');
      await api.req('post', `/api/admin/sellers/${sellerId}/review`, {
        token: adminToken, body: { decision: 'reinstate', note: 'e2e spec 45 cleanup' },
      });
    } catch (_) { /* not flagged, or no admin on this target */ }
    if (sellerCtx) await sellerCtx.close();
    if (buyerCtx) await buyerCtx.close();
    if (api) await api.dispose();
  });

  test('S45.1 seller voids the label and the page offers a replacement', async () => {
    await sellerPage.goto(`/orders/${orderId}`);
    await expect(sellerPage.getByRole('heading', { name: 'Shipping Label' })).toBeVisible({ timeout: 20_000 });

    const before = await api.req('get', `/api/transactions/${txnId}`, { token: sellerToken });
    const oldTracking = (before.data.transaction || before.data).shipping?.trackingNumber;
    expect(oldTracking).toBeTruthy();

    // Payment already buys a label, so the seller's first action is voiding it.
    const voidButton = sellerPage.getByRole('button', { name: /Void label/i });
    await expect(voidButton).toBeVisible({ timeout: 20_000 });
    const voidResponse = sellerPage.waitForResponse(
      (r) => r.url().includes(`/api/shipping/void/${txnId}`) && r.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await voidButton.click();
    await sellerPage.getByRole('alertdialog').getByRole('button', { name: /Void label/i }).click();
    expect((await voidResponse).status()).toBe(200);

    // With the label voided the page swaps to the purchase control, and
    // re-purchasing must actually succeed (it used to 422 because the batch
    // checkout never stored the seller's parcel origin on the transaction).
    await expect(sellerPage.getByRole('button', { name: /Create shipping label/i })).toBeVisible({ timeout: 20_000 });
    const createResponse = sellerPage.waitForResponse(
      (r) => r.url().includes(`/api/shipping/label/${txnId}`) && r.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await sellerPage.getByRole('button', { name: /Create shipping label/i }).click();
    const created = await createResponse;
    const createdBody = await created.json();
    expect(created.status(), JSON.stringify(createdBody)).toBe(200);
    expect(createdBody.trackingNumber).toBeTruthy();
    expect(createdBody.trackingNumber).not.toBe(oldTracking);

    const after = await api.req('get', `/api/transactions/${txnId}`, { token: sellerToken });
    const afterTx = after.data.transaction || after.data;
    expect(afterTx.shipping?.trackingNumber).toBe(createdBody.trackingNumber);
    expect(afterTx.shipping?.voided).toBe(false);
  });

  test('S45.2 seller downloads the label PDF', async () => {
    await sellerPage.goto(`/orders/${txnId}`);
    await expect(sellerPage.getByRole('button', { name: /Download label/i })).toBeVisible({ timeout: 20_000 });

    // The real endpoint redirects to the carrier PDF host; stub the transport
    // here so the browser assertion is about the control, not the CDN.
    await sellerPage.route(`**/api/shipping/label/${txnId}`, (route) => route.fulfill({
      status: 200, contentType: 'application/pdf', body: '%PDF-1.4 test label',
    }));
    const downloadRequest = sellerPage.waitForRequest(
      (r) => r.url().includes(`/api/shipping/label/${txnId}`) && r.method() === 'GET',
      { timeout: 20_000 },
    );
    await sellerPage.getByRole('button', { name: /Download label/i }).click();
    await downloadRequest;
  });

  test('S45.3 label card stays available to the seller', async () => {
    await sellerPage.goto(`/orders/${orderId}`);
    await expect(sellerPage.getByRole('heading', { name: 'Shipping Label' })).toBeVisible({ timeout: 20_000 });
    // An order carries one download control per label it has (outbound and,
    // once a return is in flight, the return label), so the card has to offer
    // at least one; asserting a single match failed as soon as there were two.
    await expect(sellerPage.getByRole('button', { name: /Download label/i }).first())
      .toBeVisible({ timeout: 20_000 });
  });

  test('S45.4 return accepted: buyer marks it shipped from the order page', async () => {
    const ship = await api.req('post', `/api/orders/${orderId}/ship`, {
      token: sellerToken,
      body: { shipmentIndex: 0, trackingNumber: `S45-OUT-${RUN_ID}`, carrier: 'UPS' },
    });
    expect(ship.status, JSON.stringify(ship.data)).toBe(200);
    const delivered = await deliverShipment(api, {
      token: sellerToken, transactionId: txnId, trackingNumber: `S45-OUT-${RUN_ID}`,
    });
    expect(delivered.status, JSON.stringify(delivered.data)).toBe(200);
    const confirmed = await api.req('post', `/api/orders/${txnId}/confirm-received`, { token: buyerToken, body: {} });
    expect(confirmed.status, JSON.stringify(confirmed.data)).toBe(200);

    const requested = await requestOrderReturnWithEvidence(api, {
      token: buyerToken, transactionId: txnId, reason: 'Does not fit', condition: 'Good',
    });
    expect(requested.status, JSON.stringify(requested.data)).toBe(200);
    const accepted = await api.req('post', `/api/orders/${txnId}/accept-return`, { token: sellerToken });
    expect(accepted.status, JSON.stringify(accepted.data)).toBe(200);

    await buyerPage.goto(`/orders/${orderId}`);
    await buyerPage.getByLabel('Return tracking number').fill(`S45-RET-${RUN_ID}`);

    // The order page drives the recorded return (the same one the Returns
    // Center shows), so the buyer's "Mark return shipped" is a PUT on that
    // return rather than the legacy per-transaction endpoint.
    const shipBack = buyerPage.waitForResponse(
      (r) => r.url().includes('/api/returns/') && r.url().endsWith('/ship') && r.request().method() === 'PUT',
      { timeout: 20_000 },
    );
    await buyerPage.getByRole('button', { name: /Mark return shipped/i }).click();
    expect((await shipBack).status()).toBe(200);

    const txn = await api.req('get', `/api/transactions/${txnId}`, { token: buyerToken });
    const tx = txn.data.transaction || txn.data;
    expect(tx.status).toBe('return_in_transit');
  });

  test('S45.5 seller refunds the delivered return from the order page', async () => {
    await sellerPage.goto(`/orders/${orderId}`);
    await sellerPage.getByLabel('Returned item condition').selectOption('Good');

    const processResponse = sellerPage.waitForResponse(
      (r) => r.url().includes('/api/returns/') && r.url().endsWith('/receive') && r.request().method() === 'PUT',
      { timeout: 20_000 },
    );
    await sellerPage.getByRole('button', { name: /Refund buyer/i }).click();
    const processRes = await processResponse;
    const processBody = await processRes.text();
    expect(processRes.status(), processBody).toBe(200);

    const refunded = await api.req('get', `/api/transactions/${txnId}`, { token: sellerToken });
    const txRef = refunded.data.transaction || refunded.data;
    expect(txRef.status).toBe('refunded');
  });
});
