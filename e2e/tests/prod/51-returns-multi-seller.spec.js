/**
 * PROD E2E — 50: Returns for a consolidated, multi-seller order.
 *
 * Proves the buyer's Returns Center offers each delivered parcel on its own
 * (seller, delivery date, window), that either item can be returned
 * independently, that approving buys the prepaid label and charges the right
 * party, and that receiving refunds only that item's share of the payment.
 *
 * Needs two seller accounts, which the production seed does not have, so the
 * scenario runs against the in-memory harness only.
 */
const { test } = require('@playwright/test');
const { makeApi, RUN_ID, IS_PROD, expect, deliverShipment } = require('./helpers');

const SHIPPING = {
  fullName: 'Jordan Patel', street1: '9 Multivendor Ave', city: 'Los Angeles',
  state: 'CA', postalCode: '90001', country: 'US', phone: '+15555550000',
};

async function confirmWithTestCard(api, pi, token) {
  const r = await api.req('post', '/api/payments/test-confirm', { token, body: { paymentIntentId: pi } });
  if (r.status !== 200 || !['requires_capture', 'succeeded'].includes(r.data?.status)) {
    throw new Error(`test-confirm failed: status=${r.status}`);
  }
  return r;
}

const cents = (value) => Math.round(Number(value || 0) * 100);

/** The order detail endpoint answers { order }; items carry their sanitized transaction. */
const orderViewOf = (response) => response.data.order || response.data;

const describe50 = IS_PROD ? test.describe.skip : test.describe;

describe50('50 · Multi-seller returns (per item, label, who pays, refund)', () => {
  let api;
  let alexToken;
  let seller2Token;
  let buyerToken;
  let listingA;
  let listingB;
  let orderId;
  let txnA;
  let txnB;
  let returnA;
  let returnB;
  let seller2PendingBefore;

  const eligible = () => api.req('get', '/api/returns/eligible', { token: buyerToken });
  // Buyer-visible money for one item (paymentBreakdown.totalPaid, itemPrice).
  const txnView = async (transactionId) => {
    const res = await api.req('get', `/api/transactions/${transactionId}`, { token: buyerToken });
    expect(res.status).toBe(200);
    return res.data.transaction || res.data;
  };
  const rowFor = (body, transactionId) => (body.eligible || [])
    .find((row) => String(row.transactionId) === String(transactionId));

  test.beforeAll(async () => {
    api = await makeApi();
    alexToken = await api.login('alex');
    seller2Token = await api.login('seller2');
    buyerToken = await api.login('jordan');
  });

  test.afterAll(async () => {
    // Product rule: a buyer issue on one of a seller's first orders puts that
    // seller under trust review. Correct behaviour, but later specs still need
    // these two accounts able to sell, so clear the review exactly as an admin
    // would rather than leaving the suite in a flagged state.
    try {
      const adminToken = await api.login('admin');
      for (const account of ['alex', 'seller2']) {
        const token = await api.login(account);
        const me = await api.req('get', '/api/users/me', { token });
        const id = String(me.data._id || me.data.user?._id || '');
        const reviewed = await api.req('post', `/api/admin/sellers/${id}/review`, {
          token: adminToken,
          body: { decision: 'reinstate', note: 'Multi-seller return E2E cleanup' },
        });
        expect([200, 409]).toContain(reviewed.status);
      }
    } finally {
      await api.dispose();
    }
  });

  test('S50.1 two sellers ship one basket as two parcels', async () => {
    const mk = (token, title, price) => api.req('post', '/api/listings', {
      token,
      body: {
        title: `${title} ${RUN_ID}`, description: 'Multi-seller return test', price,
        category: 'Clothing', brand: 'E2EBrand', size: 'M', condition: 'New with tags',
        quantity: 3, domesticShipping: 'flat', shippingCost: 6.5, shipsFrom: 'US',
      },
    });
    const a = await mk(alexToken, 'S50 seller-A jacket', 45);
    const b = await mk(seller2Token, 'S50 seller-B scarf', 65);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    listingA = (a.data.listing || a.data)._id;
    listingB = (b.data.listing || b.data)._id;

    const items = [{ listingId: listingA }, { listingId: listingB }];
    const ci = await api.req('post', '/api/payments/create-intent', {
      token: buyerToken, body: { items, shippingAddress: SHIPPING },
    });
    expect(ci.status).toBe(200);
    await confirmWithTestCard(api, ci.data.paymentIntentId, buyerToken);
    const conf = await api.req('post', '/api/payments/confirm-batch', {
      token: buyerToken, body: { paymentIntentId: ci.data.paymentIntentId, items, shippingAddress: SHIPPING },
    });
    expect([200, 201]).toContain(conf.status);
    expect(conf.data.orders).toHaveLength(1);
    orderId = String(conf.data.orders[0]._id);
    const byListing = (id) => conf.data.transactions
      .find((txn) => String(txn.listing?._id || txn.listing) === String(id));
    txnA = String(byListing(listingA)._id);
    txnB = String(byListing(listingB)._id);

    const order = await api.req('get', `/api/orders/${orderId}`, { token: buyerToken });
    expect(order.status).toBe(200);
    const shipments = orderViewOf(order).shipments || [];
    expect(shipments.length).toBe(2);
    for (let i = 0; i < shipments.length; i += 1) {
      const body = { shipmentIndex: i, trackingNumber: `S50-${RUN_ID}-${i}`, carrier: 'UPS' };
      // Only the owner of a parcel can ship it; try each seller in turn so the
      // scenario does not depend on how shipments are ordered.
      let ship = await api.req('post', `/api/orders/${orderId}/ship`, { token: alexToken, body });
      if (ship.status !== 200) {
        ship = await api.req('post', `/api/orders/${orderId}/ship`, { token: seller2Token, body });
      }
      expect(ship.status).toBe(200);
    }
    for (const [transactionId, index] of [[txnA, 0], [txnB, 1]]) {
      const delivered = await deliverShipment(api, {
        token: alexToken, transactionId, trackingNumber: `S50-${RUN_ID}-${index}`,
      });
      expect(delivered.status).toBe(200);
    }
  });

  test('S50.2 each parcel is offered separately with its own seller and window', async () => {
    const res = await eligible();
    expect(res.status).toBe(200);
    expect(res.data.returnWindowDays).toBe(3);
    const a = rowFor(res.data, txnA);
    const b = rowFor(res.data, txnB);
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    expect(String(a.orderId)).toBe(String(b.orderId));
    expect(a.seller).toMatch(/E2E Seller/);
    expect(b.seller).toMatch(/E2E Seller Two/);
    for (const row of [a, b]) {
      expect(row.code).toBe('eligible');
      expect(row.deliveredAt).toBeTruthy();
      expect(row.returnWindowEnds).toBeTruthy();
      expect(row.daysRemaining).toBeGreaterThan(0);
      expect(JSON.stringify(row)).not.toContain('password');
    }
  });

  test('S50.3 the Returns Center lists both items of the order for the buyer', async ({ page, context }) => {
    await context.addInitScript((value) => window.localStorage.setItem('token', value), buyerToken);
    await page.goto('/returns');
    await page.getByRole('heading', { name: /Returns Center/i }).waitFor();
    await page.getByRole('button', { name: /New Return Request/i }).click();

    const select = page.locator('#returns-center-select-purchase');
    await expect(select.locator(`option[value="${txnA}"]`)).toHaveCount(1);
    await expect(select.locator(`option[value="${txnB}"]`)).toHaveCount(1);
    // Both parcels share one optgroup (the order); earlier specs may have left
    // other returnable purchases, so only this pair's grouping is asserted.
    await expect(select.locator('optgroup')).not.toHaveCount(0);
    expect(await select.locator(`optgroup:has(option[value="${txnA}"]) option[value="${txnB}"]`).count()).toBe(1);
    await expect(select.locator(`option[value="${txnB}"]`)).toContainText('E2E Seller Two');

    await select.selectOption(txnB);
    const detail = page.getByTestId('return-item-detail');
    await expect(detail).toContainText('E2E Seller Two');
    await expect(detail).toContainText(/Delivered/);
    await expect(detail).toContainText(/Return by/);
    await expect(page.getByTestId('return-responsibility')).toHaveCount(0);

    await page.getByLabel(/^Reason$/).selectOption('Changed mind');
    await expect(page.getByTestId('return-responsibility')).toContainText(/change of mind/i);
  });

  test('S50.4 the other seller cannot decide this item\'s return', async () => {
    const created = await api.req('post', '/api/returns', {
      token: buyerToken,
      body: { transactionId: txnA, reason: 'Item not as described', images: ['https://example.com/a.jpg'] },
    });
    expect(created.status).toBe(201);
    returnA = created.data._id;
    expect(String(created.data.order)).toBe(String(orderId));

    const wrongSeller = await api.req('put', `/api/returns/${returnA}/approve`, {
      token: seller2Token, body: { sellerResponse: 'Not mine' },
    });
    expect([403, 404]).toContain(wrongSeller.status);

    const approved = await api.req('put', `/api/returns/${returnA}/approve`, {
      token: alexToken, body: { sellerResponse: 'Approved' },
    });
    expect(approved.status).toBe(200);
    expect(approved.data.status).toBe('approved');
    expect(approved.data.returnTrackingNumber).toBeTruthy();
    expect(approved.data.labelCarrier).toBeTruthy();
    expect(Number(approved.data.postageChargedToSeller)).toBeGreaterThanOrEqual(Number(approved.data.labelCost));
    expect(approved.data.returnLabel).toBeUndefined();

    const buyerView = await api.req('get', `/api/returns/${returnA}`, { token: buyerToken });
    expect(buyerView.data.returnLabel).toBeTruthy();

    const me = await api.req('get', '/api/users/me', { token: seller2Token });
    seller2PendingBefore = Number((me.data.user || me.data).balance?.pending || 0);
  });

  test('S50.5 the sibling item stays returnable while the first is in flight', async () => {
    const res = await eligible();
    expect(rowFor(res.data, txnB)).toBeTruthy();
  });

  test('S50.6 seller-fault return refunds that item in full and unwinds only it', async () => {
    const shipped = await api.req('put', `/api/returns/${returnA}/ship`, {
      token: buyerToken, body: { trackingNumber: `S50-RET-${RUN_ID}` },
    });
    expect(shipped.status).toBe(200);

    const received = await api.req('put', `/api/returns/${returnA}/receive`, {
      token: alexToken, body: { inspectionNotes: 'Not as described, confirmed' },
    });
    expect(received.status).toBe(200);
    expect(received.data.status).toBe('refunded');
    expect(received.data.providerRefunded).toBe(true);
    const paid = await txnView(txnA);
    const totalPaid = Number(paid.paymentBreakdown?.totalPaid ?? paid.totalPaid ?? 0);
    expect(totalPaid).toBeGreaterThan(0);
    expect(received.data.refundAmount).toBe(totalPaid);
    expect(received.data.providerRefundAmount).toBe(cents(totalPaid));

    const sibling = await txnView(txnB);
    expect(sibling.status).toBe('delivered');
    expect(sibling.payout?.status).not.toBe('refunded');
    const stillOffered = await eligible();
    expect(rowFor(stillOffered.data, txnB)).toBeTruthy();

    const me = await api.req('get', '/api/users/me', { token: seller2Token });
    expect(Number((me.data.user || me.data).balance?.pending || 0)).toBe(seller2PendingBefore);
  });

  test('S50.7 buyer remorse refunds the item price minus the buyer-paid label', async () => {
    const created = await api.req('post', '/api/returns', {
      token: buyerToken,
      body: { transactionId: txnB, reason: 'Changed mind', images: ['https://example.com/b.jpg'] },
    });
    expect(created.status, `return creation answered ${JSON.stringify(created.data)}`).toBe(201);
    returnB = created.data._id;
    expect(created.data.returnShippingResponsibility).toBe('buyer');

    const approved = await api.req('put', `/api/returns/${returnB}/approve`, {
      token: seller2Token, body: { sellerResponse: 'Approved' },
    });
    expect(approved.status).toBe(200);
    const labelCost = Number(approved.data.labelCost || 0);
    expect(Number(approved.data.postageChargedToBuyer || 0)).toBe(labelCost);
    expect(Number(approved.data.postageChargedToSeller || 0)).toBe(0);

    await api.req('put', `/api/returns/${returnB}/ship`, {
      token: buyerToken, body: { trackingNumber: `S50-RET-B-${RUN_ID}` },
    });
    const received = await api.req('put', `/api/returns/${returnB}/receive`, {
      token: seller2Token, body: { inspectionNotes: 'Unworn' },
    });
    expect(received.status).toBe(200);
    expect(received.data.status).toBe('refunded');

    const paidB = await txnView(txnB);
    const itemPrice = Number(paidB.itemPrice ?? paidB.price ?? 0);
    const totalPaid = Number(paidB.paymentBreakdown?.totalPaid ?? paidB.totalPaid ?? 0);
    expect(received.data.refundAmount).toBe(Math.round((itemPrice - labelCost) * 100) / 100);
    expect(received.data.refundAmount).toBeLessThan(totalPaid);
    expect(received.data.providerRefundAmount).toBe(cents(received.data.refundAmount));
  });

  test('S50.8 both items are settled and gone from the picker', async () => {
    const res = await eligible();
    expect(rowFor(res.data, txnA)).toBeUndefined();
    expect(rowFor(res.data, txnB)).toBeUndefined();
  });

  test('S50.9 a signed-out caller cannot read or settle the returns', async () => {
    for (const id of [returnA, returnB]) {
      const read = await api.req('get', `/api/returns/${id}`);
      expect(read.status).toBe(401);
      const settle = await api.req('put', `/api/returns/${id}/receive`, { body: { inspectionNotes: 'x' } });
      expect(settle.status).toBe(401);
    }
  });
});
