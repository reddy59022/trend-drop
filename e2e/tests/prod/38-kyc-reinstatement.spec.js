/**
 * PROD/IN-MEMORY E2E — 38: flagged seller KYC and reinstatement.
 *
 * Full trust-and-safety journey:
 *   1. A buyer issue on seller2's first order flags the closet.
 *   2. Seller2 uploads identity documents and requests reinstatement.
 *   3. Admin reviews the private documents and approves identity.
 *   4. Admin approves the reinstatement request.
 *   5. Seller2 sees verified identity and the listings are active again.
 *
 * In-memory only: production has no seeded admin account and this scenario
 * intentionally mutates the seller's trust state.
 */
const { test } = require('@playwright/test');
const { makeApi, RUN_ID, expect, deliverShipment, isMemory } = require('./helpers');
const { login } = require('../../helpers');

const SHIPPING = {
  fullName: 'E2E Buyer', street1: '123 E2E Test St', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550000',
};

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function confirmWithTestCard(api, paymentIntentId, token) {
  const r = await api.req('post', '/api/payments/test-confirm', {
    token,
    body: { paymentIntentId },
  });
  if (r.status !== 200 || !['requires_capture', 'succeeded'].includes(r.data?.status)) {
    throw new Error(`test-confirm failed: status=${r.status}`);
  }
  return r;
}

test.describe('38 · Flagged seller KYC and reinstatement', () => {
  test.skip(!isMemory(), 'KYC admin flow needs the in-memory seller/admin accounts');
  test.setTimeout(180_000);

  test('seller uploads, admin approves identity and reinstates the business', async ({ browser }) => {
    const api = await makeApi();
    const sellerToken = await api.login('seller2');
    const buyerToken = await api.login('jordan');

    let listingId;
    let restorableListingId;
    let orderId;
    let txnId;

    try {
      // ---------------------------------------------------------------
      // 1. Create a first order for seller2 and raise a buyer issue.
      // ---------------------------------------------------------------
      const listing = await api.req('post', '/api/listings', {
        token: sellerToken,
        body: {
          title: `S38 ${RUN_ID} KYC jacket`,
          description: 'Flagged-seller KYC journey',
          price: 55,
          category: 'Clothing',
          brand: 'E2EBrand',
          size: 'M',
          condition: 'New with tags',
          quantity: 1,
          domesticShipping: 'flat',
          shippingCost: 7.24,
          shipsFrom: 'US',
        },
      });
      expect(listing.status).toBe(201);
      listingId = (listing.data.listing || listing.data)._id;

      // A second, unsold listing that moderation hides with the closet. The
      // purchased item above becomes sold, so it is not the reinstatement proof.
      const closetItem = await api.req('post', '/api/listings', {
        token: sellerToken,
        body: {
          title: `S38 ${RUN_ID} restored closet item`,
          description: 'Unsold listing restored with the closet',
          price: 40,
          category: 'Clothing',
          brand: 'E2EBrand',
          size: 'L',
          condition: 'Good',
          quantity: 2,
          domesticShipping: 'flat',
          shippingCost: 7.24,
          shipsFrom: 'US',
        },
      });
      expect(closetItem.status).toBe(201);
      restorableListingId = (closetItem.data.listing || closetItem.data)._id;

      const intent = await api.req('post', '/api/payments/create-intent', {
        token: buyerToken,
        body: { items: [{ listingId }], shippingAddress: SHIPPING },
      });
      expect(intent.status).toBe(200);
      await confirmWithTestCard(api, intent.data.paymentIntentId, buyerToken);

      const confirmed = await api.req('post', '/api/payments/confirm-batch', {
        token: buyerToken,
        body: {
          paymentIntentId: intent.data.paymentIntentId,
          items: [{ listingId }],
          shippingAddress: SHIPPING,
        },
      });
      expect([200, 201]).toContain(confirmed.status);
      orderId = String(confirmed.data.orders[0]._id);
      txnId = String(confirmed.data.transactions[0]._id);

      const ship = await api.req('post', `/api/orders/${orderId}/ship`, {
        token: sellerToken,
        body: { shipmentIndex: 0, trackingNumber: `S38-${RUN_ID}`, carrier: 'UPS' },
      });
      expect(ship.status).toBe(200);
      const delivered = await deliverShipment(api, {
        token: sellerToken,
        transactionId: txnId,
        trackingNumber: `S38-${RUN_ID}`,
      });
      expect(delivered.status).toBe(200);

      const returnRequest = await api.req('post', '/api/returns', {
        token: buyerToken,
        body: {
          transactionId: txnId,
          reason: 'Item not as described',
          images: ['https://example.com/s38-kyc-issue.jpg'],
        },
      });
      expect(returnRequest.status).toBe(201);

      const flagged = await api.req('get', '/api/verification/me', { token: sellerToken });
      expect(flagged.status).toBe(200);
      expect(flagged.data.flagged).toBe(true);
      expect(flagged.data.canRequestReenable).toBe(false);

      // ---------------------------------------------------------------
      // 2. Seller uploads identity documents in the browser.
      // ---------------------------------------------------------------
      const sellerContext = await browser.newContext();
      const sellerPage = await sellerContext.newPage();
      await login(sellerPage, { email: 'e2e-seller2@trenddrop.test', password: 'E2ePass123!' });

      await sellerPage.goto('/seller/verification');
      await expect(sellerPage.getByText('Your business is paused')).toBeVisible();
      await expect(sellerPage.getByText(/at most 10 pages/i)).toBeVisible();

      await sellerPage.locator('#legal-name').fill('E2E Seller Two Legal');
      await sellerPage.locator('#dob').fill('1990-04-12');
      await sellerPage.locator('#street1').fill('789 Vendor Way');
      await sellerPage.locator('#city').fill('Dallas');
      await sellerPage.locator('#state').fill('TX');
      await sellerPage.locator('#postal').fill('75201');
      await sellerPage.locator('#government_id').setInputFiles({
        name: 'passport.png',
        mimeType: 'image/png',
        buffer: PNG,
      });
      await sellerPage.locator('#selfie').setInputFiles({
        name: 'selfie.png',
        mimeType: 'image/png',
        buffer: PNG,
      });

      const submitted = sellerPage.waitForResponse(
        (r) => r.url().endsWith('/api/verification') && r.request().method() === 'POST',
      );
      await sellerPage.getByRole('button', { name: 'Submit for verification' }).click();
      expect((await submitted).status()).toBe(201);
      await expect(sellerPage.getByText('Under review', { exact: true }).first()).toBeVisible();

      const requestButton = sellerPage.getByRole('button', { name: /Request business reinstatement/i });
      await expect(requestButton).toBeEnabled();
      const reinstatementPosted = sellerPage.waitForResponse(
        (r) => r.url().endsWith('/api/verification/reinstate') && r.request().method() === 'POST',
      );
      await requestButton.click();
      expect((await reinstatementPosted).status()).toBe(201);
      await expect(sellerPage.getByText(/Reinstatement request under review/i)).toBeVisible();

      // The seller can withdraw a pending appeal, then submit a replacement.
      await sellerPage.getByRole('button', { name: 'Withdraw request', exact: true }).click();
      const withdrawDialog = sellerPage.getByRole('alertdialog');
      await expect(withdrawDialog).toBeVisible();
      const withdrawn = sellerPage.waitForResponse(
        (r) => r.url().endsWith('/api/verification/reinstate/cancel') && r.request().method() === 'POST',
      );
      await withdrawDialog.getByRole('button', { name: 'Withdraw request', exact: true }).click();
      expect((await withdrawn).status()).toBe(200);
      await expect(sellerPage.getByText(/You withdrew your last request/i)).toBeVisible();

      const replacementRequest = sellerPage.getByRole('button', { name: /Request business reinstatement/i });
      await expect(replacementRequest).toBeEnabled();
      const replacementPosted = sellerPage.waitForResponse(
        (r) => r.url().endsWith('/api/verification/reinstate') && r.request().method() === 'POST',
      );
      await replacementRequest.click();
      expect((await replacementPosted).status()).toBe(201);
      await expect(sellerPage.getByText(/Reinstatement request under review/i)).toBeVisible();

      // ---------------------------------------------------------------
      // 3. Admin reviews the private documents and approves identity.
      // ---------------------------------------------------------------
      const adminContext = await browser.newContext();
      const adminPage = await adminContext.newPage();
      await login(adminPage, { email: 'e2e-admin@trenddrop.test', password: 'E2ePass123!' });
      await adminPage.goto('/admin');
      await adminPage.getByRole('tab', { name: /Identity KYC/i }).click();

      const blockedReinstate = adminPage
        .getByRole('row')
        .filter({ has: adminPage.getByRole('button', { name: 'Reinstate', exact: true }) })
        .getByRole('button', { name: 'Reinstate', exact: true });
      await expect(blockedReinstate).toBeDisabled();
      await expect(adminPage.getByText(/Approve the seller identity verification before reinstating/i)).toBeVisible();

      const reviewDocuments = adminPage
        .getByRole('row')
        .filter({ hasText: 'E2E Seller Two' })
        .getByRole('button', { name: 'Review documents' });
      await expect(reviewDocuments).toBeVisible();
      await reviewDocuments.click();

      await expect(adminPage.getByText('Verification detail')).toBeVisible();
      await expect(adminPage.getByText('E2E Seller Two Legal').first()).toBeVisible();
      await expect(adminPage.getByText(/private Cloudinary assets/i)).toBeVisible();

      adminPage.once('dialog', (dialog) => dialog.accept('Documents match the seller'));
      const identityReviewed = adminPage.waitForResponse(
        (r) => /\/api\/admin\/verifications\/[^/]+\/review$/.test(r.url())
          && r.request().method() === 'POST',
      );
      await adminPage.getByRole('button', { name: /Approve identity/i }).click();
      expect((await identityReviewed).status()).toBe(200);
      await expect(adminPage.getByText('Verification detail')).toBeHidden();
      await expect(adminPage.getByText('No identity submissions waiting')).toBeVisible();

      // ---------------------------------------------------------------
      // 4. Admin approves the reinstatement request.
      // ---------------------------------------------------------------
      const reinstatementRow = adminPage
        .getByRole('row')
        .filter({ hasText: 'E2E Seller Two' })
        .filter({ hasText: 'approved' });
      await expect(reinstatementRow).toBeVisible();
      await reinstatementRow.getByRole('button', { name: 'Reinstate', exact: true }).click();

      const confirmDialog = adminPage.getByRole('alertdialog');
      await expect(confirmDialog).toBeVisible();
      adminPage.once('dialog', (dialog) => dialog.accept('Identity verified; business restored'));
      const reinstatementReviewed = adminPage.waitForResponse(
        (r) => /\/api\/admin\/verifications\/reinstatements\/[^/]+\/review$/.test(r.url())
          && r.request().method() === 'POST',
      );
      await confirmDialog.getByRole('button', { name: 'Reinstate', exact: true }).click();
      expect((await reinstatementReviewed).status()).toBe(200);
      await expect(adminPage.getByText(/Seller reinstated/i)).toBeVisible();

      // Decided requests remain auditable in the history filter.
      await adminPage.getByLabel('Filter reinstatement requests').selectOption('approved');
      const historyRow = adminPage.getByRole('row').filter({ hasText: 'E2E Seller Two' });
      await expect(historyRow.getByText('approved', { exact: true })).toBeVisible();
      await expect(historyRow.getByRole('button', { name: 'Reinstate', exact: true })).toHaveCount(0);

      // ---------------------------------------------------------------
      // 5. Seller sees verified identity and the listing is live again.
      // ---------------------------------------------------------------
      await sellerPage.reload();
      await expect(sellerPage.getByText('Identity verified', { exact: true }).first()).toBeVisible();
      await expect(sellerPage.getByText('Your business is paused')).toBeHidden();

      const restored = await api.req('get', '/api/verification/me', { token: sellerToken });
      expect(restored.status).toBe(200);
      expect(restored.data.flagged).toBe(false);
      expect(restored.data.verification.status).toBe('approved');

      const liveListing = await api.req('get', `/api/listings/${restorableListingId}`, { token: sellerToken });
      expect(liveListing.status).toBe(200);
      const body = liveListing.data.listing || liveListing.data;
      expect(body.status).toBe('active');
      expect(body.available).toBe(true);

      await adminContext.close();
      await sellerContext.close();
    } finally {
      await api.dispose();
    }
  });
});
