// Returns & Refund Management Tests
const request = require('supertest');
const { createReturnWithEvidence } = require('../test-support/returnEvidenceTestKit');
const mongoose = require('mongoose');
const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Return = require('../models/Return');
const jwt = require('jsonwebtoken');

// Keep the real (mock-provider) refund behavior by default, but let individual
// tests drive Stripe's answer — a refund call can return status 'failed'.
jest.mock('../config/payments', () => {
  const actual = jest.requireActual('../config/payments');
  return { ...actual, issueRefund: jest.fn(actual.issueRefund) };
});
const payments = require('../config/payments');

const secret = process.env.JWT_SECRET || 'fallback_secret_change_me';

let buyerToken;
let sellerToken;
let buyerId;
let sellerId;
let returnId;
let transactionId;

describe('Returns & Refund Management', () => {
  beforeEach(async () => {
    const seed = `ret_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const seller = await User.create({
      _id: new mongoose.Types.ObjectId(),
      name: 'Return Seller',
      email: `${seed}seller@test.com`,
      password: 'password123',
      emailVerified: true,
      authProvider: 'email',
      country: 'US',
      currency: 'USD',
      shippingAddress: { fullName: 'Seller', street1: '123 St', city: 'City', state: 'CA', postalCode: '90210', country: 'US' },
    });
    sellerId = seller._id;

    const buyer = await User.create({
      _id: new mongoose.Types.ObjectId(),
      name: 'Return Buyer',
      email: `${seed}buyer@test.com`,
      password: 'password123',
      emailVerified: true,
      authProvider: 'email',
      country: 'US',
      currency: 'USD',
      shippingAddress: { fullName: 'Buyer', street1: '456 Ave', city: 'Town', state: 'NY', postalCode: '10001', country: 'US' },
    });
    buyerId = buyer._id;

    buyerToken = jwt.sign({ id: buyerId }, secret, { expiresIn: '1h' });
    sellerToken = jwt.sign({ id: sellerId }, secret, { expiresIn: '1h' });

    const listing = await Listing.create({
      seller: sellerId,
      title: 'Test Return Item',
      description: 'A test item',
      price: 50,
      originalPrice: 80,
      category: 'Women',
      condition: 'New with tags',
      images: ['img1.jpg'],
      brand: 'Nike',
      size: 'M',
      available: true,
      sold: false,
      status: 'active',
    });

    const transaction = await Transaction.create({
      buyer: buyerId,
      seller: sellerId,
      listing: listing._id,
      itemPrice: 50,
      currency: 'USD',
      paymentBreakdown: {
        subtotal: 50,
        shippingCost: 0,
        buyerProtectionFee: 2.5,
        buyerProtectionPercent: 5,
        tax: 0,
        totalPaid: 56.5,
        platformFee: 4,
        platformFeePercent: 10,
        shippingPayout: 0,
        sellerEarnings: 44,
      },
      status: 'completed',
      paymentMethod: 'stripe',
    });
    transactionId = transaction._id;
  });

  test('RET.1 - Buyer should not return without auth', async () => {
    const res = await request(app).post('/api/returns').send({ transactionId, reason: 'Defective', images: ['https://example.com/photo.jpg'] });
    expect(res.status).toBe(401);
  });

  test('RET.2 - Buyer should create a return request', async () => {
    const res = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Item not as described',
        description: 'Wrong color received',
      });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('pending');
    expect(res.body.reason).toBe('Item not as described');
    returnId = res.body._id;
    expect(returnId).toBeDefined();
  });

  test('RET.3 - Buyer cannot create duplicate return for same transaction', async () => {
    const res = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Item not as described',
      });
    expect(res.status).toBe(201);
    const dup = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Changed mind',
      });
    expect(dup.status).toBe(400);
  });

  test('RET.4 - Seller should see pending return requests', async () => {
    await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Defective',
      });
    const res = await request(app)
      .get('/api/returns')
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
  });

  test('RET.5 - Buyer should see their return requests', async () => {
    await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Defective',
      });
    const res = await request(app)
      .get('/api/returns')
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  test('RET.5b - Seller sees each photo capture time and live source, never the label', async () => {
    const created = await createReturnWithEvidence(app, {
      token: buyerToken,
      transactionId,
      reason: 'Defective',
      photos: 2,
    });
    const res = await request(app)
      .get(`/api/returns/${created.body._id}`)
      .set('Authorization', `Bearer ${sellerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.evidence).toHaveLength(2);
    res.body.evidence.forEach((photo) => {
      expect(new Date(photo.capturedAt).getTime()).not.toBeNaN();
      expect(new Date(photo.receivedAt).getTime()).not.toBeNaN();
      expect(['camera', 'camera-fallback']).toContain(photo.source);
      expect(photo.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(typeof photo.url).toBe('string');
      expect(photo.url.length).toBeGreaterThan(0);
    });
    expect(res.body.evidenceIntegrity.photos).toBe(2);
    expect(res.body.evidenceIntegrity.liveWindowSeconds).toBeGreaterThan(0);
    // The proof travels with the return, the buyer's label still does not.
    expect(res.body.returnLabel).toBeUndefined();

    const list = await request(app)
      .get('/api/returns')
      .set('Authorization', `Bearer ${sellerToken}`);
    const row = list.body.find((r) => String(r._id) === String(created.body._id));
    expect(row).toBeTruthy();
    expect(row.evidence).toHaveLength(2);
    expect(row.evidence[0].capturedAt).toBeTruthy();
    expect(row.returnLabel).toBeUndefined();
  });

  test('RET.6 - Seller should approve a return request', async () => {
    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Defective',
      });
    const res = await request(app)
      .put(`/api/returns/${created.body._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('approved');
  });

  test('RET.7 - Return details should show approved status and refund amount', async () => {
    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Item not as described',
      });
    await request(app)
      .put(`/api/returns/${created.body._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`);
    const res = await request(app)
      .get(`/api/returns/${created.body._id}`)
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('approved');
    expect(res.body.refundAmount).toBeDefined();
    expect(res.body.refundAmount).toBeGreaterThan(0);
  });

  test('RET.8 - Buyer should confirm return shipped', async () => {
    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Defective',
      });
    await request(app)
      .put(`/api/returns/${created.body._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`);
    const res = await request(app)
      .put(`/api/returns/${created.body._id}/ship`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ trackingNumber: 'RET1Z123456789' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('shipped');
    expect(res.body.trackingNumber).toBe('RET1Z123456789');
  });

  test('RET.8a - prepaid return label tracking is propagated when buyer omits a number', async () => {
    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Defective',
      });
    const approved = await request(app)
      .put(`/api/returns/${created.body._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(approved.body.returnTrackingNumber).toBeTruthy();
    const shipped = await request(app)
      .put(`/api/returns/${created.body._id}/ship`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({});
    expect(shipped.status).toBe(200);
    expect(shipped.body.trackingNumber).toBe(approved.body.returnTrackingNumber);
    const txn = await Transaction.findById(transactionId);
    expect(txn.returnDetails.trackingNumber).toBe(approved.body.returnTrackingNumber);
  });

  test('RET.9 - Seller should confirm return received and process refund', async () => {
    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Item not as described',
      });
    await request(app)
      .put(`/api/returns/${created.body._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`);
    await request(app)
      .put(`/api/returns/${created.body._id}/ship`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ trackingNumber: 'RET1Z123456789' });
    const res = await request(app)
      .put(`/api/returns/${created.body._id}/receive`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(res.status).toBe(200);
    expect(['refunded', 'completed']).toContain(res.body.status);
  });

  test('RET.10 - Malformed return IDs return 400 instead of 500', async () => {
    const res = await request(app)
      .get('/api/returns/not-a-mongo-id')
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/invalid return id/i);
  });

  test('RET.12 - concurrent receipt confirmations settle the refund exactly once', async () => {
    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Defective',
      });
    await request(app)
      .put(`/api/returns/${created.body._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`);
    await request(app)
      .put(`/api/returns/${created.body._id}/ship`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ trackingNumber: 'RET-RACE-1' });

    const listingBeforeReceive = await Listing.findById(created.body.listing);
    const quantityBeforeReceive = listingBeforeReceive.quantity;
    const quantitySoldBeforeReceive = listingBeforeReceive.quantitySold || 0;
    const [first, second] = await Promise.all([
      request(app).put(`/api/returns/${created.body._id}/receive`)
        .set('Authorization', `Bearer ${sellerToken}`),
      request(app).put(`/api/returns/${created.body._id}/receive`)
        .set('Authorization', `Bearer ${sellerToken}`),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 400]);
    const settled = await request(app)
      .get(`/api/returns/${created.body._id}`)
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(settled.status).toBe(200);
    expect(settled.body.status).toBe('refunded');
    const listing = await Listing.findById(settled.body.listing._id || settled.body.listing);
    expect(listing.quantity).toBe(quantityBeforeReceive + 1);
    expect(listing.quantitySold || 0).toBe(quantitySoldBeforeReceive - 1);
  });

  test('RET.13 - received return records the real provider refund result', async () => {
    const paymentIntentId = `pi_route_refund_${Date.now()}`;
    global.__mockPaymentIntents = global.__mockPaymentIntents || {};
    global.__mockPaymentIntents[paymentIntentId] = {
      id: paymentIntentId, status: 'succeeded', amount: 5650,
      metadata: { buyerId: String(buyerId) },
    };
    const listing = await Listing.create({
      seller: sellerId, title: 'Provider refund route item', description: 'test',
      price: 50, category: 'Women', condition: 'New with tags', images: ['img1.jpg'],
      available: false, sold: true, status: 'active', quantity: 0, quantitySold: 1,
    });
    const txn = await Transaction.create({
      buyer: buyerId, seller: sellerId, listing: listing._id, itemPrice: 50,
      currency: 'USD', quantity: 1, status: 'completed',
      paymentBreakdown: {
        subtotal: 50, shippingCost: 0, buyerProtectionFee: 2.5, buyerProtectionPercent: 5,
        totalPaid: 56.5, platformFee: 4, platformFeePercent: 10, sellerEarnings: 44,
        paymentIntentId,
      },
      payout: { status: 'pending', transactionId: paymentIntentId },
      shipping: { trackingNumber: 'TRK-RET-13' },
    });

    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: txn._id,
        reason: 'Defective',
      });
    expect(created.status).toBe(201);
    await request(app)
      .put(`/api/returns/${created.body._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`);
    await request(app)
      .put(`/api/returns/${created.body._id}/ship`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ trackingNumber: 'RET-RET-13' });

    // Stripe accepted the call but rejected the refund: the return must stay
    // retryable and no ledger mutation may happen.
    payments.issueRefund.mockResolvedValueOnce({ id: 're_route_failed', status: 'failed', amount: 5650 });
    const rejected = await request(app)
      .put(`/api/returns/${created.body._id}/receive`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(rejected.status).toBe(502);
    const retryable = await Return.findById(created.body._id);
    expect(retryable.status).toBe('shipped');
    expect(retryable.providerRefunded).toBe(false);
    expect(retryable.providerRefundId).toBe('');
    // The pre-refund claim is released when the provider rejects the refund,
    // so a later charge.refunded webhook is not ignored on a sale we still hold.
    const unclaimed = await Transaction.findById(txn._id);
    expect(unclaimed.payout.status).toBe('pending');

    payments.issueRefund.mockResolvedValueOnce({ id: 're_route_ok', status: 'succeeded', amount: 5650 });
    const settled = await request(app)
      .put(`/api/returns/${created.body._id}/receive`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(settled.status).toBe(200);
    const done = await Return.findById(created.body._id);
    expect(done.status).toBe('refunded');
    expect(done.providerRefunded).toBe(true);
    expect(done.providerRefundId).toBe('re_route_ok');
    expect(done.providerRefundStatus).toBe('succeeded');
    expect(done.providerRefundAmount).toBe(5650);
    expect(done.providerRefundedAt).toBeTruthy();
  });

  test('RET.14 - a return refunds only its own transaction, never the whole batch intent', async () => {
    payments.issueRefund.mockClear();
    // A batch checkout funds every line from ONE intent. Refunding "the intent"
    // for a single returned item pays the buyer back for items they keep, and
    // leaves those transactions settled and their sellers credited.
    const paymentIntentId = `pi_batch_refund_${Date.now()}`;
    global.__mockPaymentIntents = global.__mockPaymentIntents || {};
    global.__mockPaymentIntents[paymentIntentId] = {
      id: paymentIntentId, status: 'succeeded', amount: 11300,
      metadata: { buyerId: String(buyerId) },
    };
    const breakdown = {
      subtotal: 50, shippingCost: 0, buyerProtectionFee: 2.5, buyerProtectionPercent: 5,
      totalPaid: 56.5, platformFee: 4, platformFeePercent: 10, sellerEarnings: 44,
      paymentIntentId,
    };
    const returnedListing = await Listing.create({
      seller: sellerId, title: 'Batch return item A', description: 'test', price: 50,
      category: 'Women', condition: 'New with tags', images: ['img1.jpg'],
      available: false, sold: true, status: 'active', quantity: 0, quantitySold: 1,
    });
    const keptListing = await Listing.create({
      seller: sellerId, title: 'Batch return item B', description: 'test', price: 50,
      category: 'Women', condition: 'New with tags', images: ['img1.jpg'],
      available: false, sold: true, status: 'active', quantity: 0, quantitySold: 1,
    });
    const returnedTxn = await Transaction.create({
      buyer: buyerId, seller: sellerId, listing: returnedListing._id, itemPrice: 50,
      currency: 'USD', quantity: 1, status: 'completed',
      paymentBreakdown: breakdown,
      payout: { status: 'pending', transactionId: paymentIntentId },
      shipping: { trackingNumber: 'TRK-RET-14' },
    });
    const keptTxn = await Transaction.create({
      buyer: buyerId, seller: sellerId, listing: keptListing._id, itemPrice: 50,
      currency: 'USD', quantity: 1, status: 'completed',
      paymentBreakdown: breakdown,
      payout: { status: 'pending', transactionId: paymentIntentId },
    });

    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: returnedTxn._id,
        reason: 'Defective',
      });
    expect(created.status).toBe(201);
    await request(app)
      .put(`/api/returns/${created.body._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`);
    await request(app)
      .put(`/api/returns/${created.body._id}/ship`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ trackingNumber: 'RET-RET-14' });

    payments.issueRefund.mockResolvedValueOnce({ id: 're_batch_ok', status: 'succeeded', amount: 5650 });
    const settled = await request(app)
      .put(`/api/returns/${created.body._id}/receive`)
      .set('Authorization', `Bearer ${sellerToken}`);
    if (settled.status !== 200) throw new Error(`receive failed: ${JSON.stringify(settled.body)}`);
    expect(settled.status).toBe(200);

    // The refund must be THIS line's amount ($56.50), never undefined (= full $113 intent).
    // The refund amount is in the transaction's currency; Stripe is charged in USD.
    expect(payments.issueRefund).toHaveBeenCalledWith(paymentIntentId, 56.5, 'USD');
    const done = await Return.findById(created.body._id);
    expect(done.refundAmount).toBe(56.5);
    expect(done.providerRefundAmount).toBe(5650);

    // The item the buyer kept stays sold and settled.
    const kept = await Transaction.findById(keptTxn._id);
    expect(kept.status).toBe('completed');
    const keptItem = await Listing.findById(keptListing._id);
    expect(keptItem.available).toBe(false);
  });

  test('RET.15 - the provider refund is claimed before Stripe is called so charge.refunded cannot unwind twice', async () => {
    const paymentIntentId = `pi_claim_${Date.now()}`;
    global.__mockPaymentIntents = global.__mockPaymentIntents || {};
    global.__mockPaymentIntents[paymentIntentId] = {
      id: paymentIntentId, status: 'succeeded', amount: 5650,
      metadata: { buyerId: String(buyerId) },
    };
    const claimListing = await Listing.create({
      seller: sellerId, title: 'Refund claim ordering item', description: 'test',
      price: 50, category: 'Women', condition: 'New with tags', images: ['img1.jpg'],
      available: false, sold: true, status: 'active', quantity: 0, quantitySold: 1,
    });
    const claimTxn = await Transaction.create({
      buyer: buyerId, seller: sellerId, listing: claimListing._id, itemPrice: 50,
      currency: 'USD', quantity: 1, status: 'completed',
      paymentBreakdown: {
        subtotal: 50, shippingCost: 0, buyerProtectionFee: 2.5, buyerProtectionPercent: 5,
        totalPaid: 56.5, platformFee: 4, platformFeePercent: 10, sellerEarnings: 44,
        paymentIntentId,
      },
      payout: { status: 'pending', transactionId: paymentIntentId },
      shipping: { trackingNumber: 'TRK-RET-15' },
    });
    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId: claimTxn._id,
        reason: 'Defective',
      });
    expect(created.status).toBe(201);
    await request(app)
      .put(`/api/returns/${created.body._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`);
    await request(app)
      .put(`/api/returns/${created.body._id}/ship`)
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ trackingNumber: 'RET-RET-15' });

    // Capture what a charge.refunded webhook would see while the route is
    // still mid-settlement. If the payout is not yet marked refunded, the
    // webhook restores inventory and reverses escrow a second time.
    let duringRefund = null;
    payments.issueRefund.mockImplementationOnce(async () => {
      const txnDuring = await Transaction.findById(claimTxn._id);
      const listingDuring = await Listing.findById(claimListing._id);
      duringRefund = {
        payoutStatus: txnDuring.payout?.status,
        quantity: listingDuring.quantity,
        quantitySold: listingDuring.quantitySold || 0,
      };
      return { id: `re_claim_${Date.now()}`, status: 'succeeded', amount: 5650 };
    });
    const settled = await request(app)
      .put(`/api/returns/${created.body._id}/receive`)
      .set('Authorization', `Bearer ${sellerToken}`);
    expect(settled.status).toBe(200);

    expect(duringRefund.payoutStatus).toBe('refunded');
    // The local unwind runs after the provider call, exactly once.
    expect(duringRefund.quantity).toBe(0);
    expect(duringRefund.quantitySold).toBe(1);
    const finalListing = await Listing.findById(claimListing._id);
    expect(finalListing.quantity).toBe(1);
    expect(finalListing.quantitySold || 0).toBe(0);
    // The route itself must reach the terminal state through the delivered
    // step, without relying on the charge.refunded webhook to flip it.
    const finalTxn = await Transaction.findById(claimTxn._id);
    expect(finalTxn.status).toBe('refunded');
    expect(finalTxn.payout.status).toBe('refunded');
  });

  test('RET.11 - Seller can deny a return request', async () => {
    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Changed mind',
      });
    const res = await request(app)
      .put(`/api/returns/${created.body._id}/deny`)
      .set('Authorization', `Bearer ${sellerToken}`)
      .send({ reason: 'Item is exactly as described', images: ['https://example.com/photo.jpg'] });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('denied');
  });

  test('RET.16 - A buyer-confirmed order can create the return it is offered', async () => {
    await Transaction.updateOne(
      { _id: transactionId },
      { $set: { status: 'buyer_confirmed', 'buyerConfirmed.confirmedAt': new Date() } },
    );
    const eligible = await request(app)
      .get('/api/returns/eligible')
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(eligible.status).toBe(200);
    expect(eligible.body.eligible.some((row) => String(row.transactionId) === String(transactionId))).toBe(true);

    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Defective',
      });
    expect(created.status).toBe(201);
  });

  test('RET.17 - A legacy order with no delivery timestamp still obeys the return window', async () => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await Transaction.collection.updateOne(
      { _id: transactionId },
      {
        $set: { status: 'completed', createdAt: thirtyDaysAgo, updatedAt: thirtyDaysAgo },
        $unset: { 'shipping.actualDelivery': 1, 'buyerConfirmed.confirmedAt': 1 },
      },
    );

    const created = await createReturnWithEvidence(app, {
        token: buyerToken,
        transactionId,
        reason: 'Defective',
      });
    expect(created.status).toBe(400);
    expect(created.body.message).toMatch(/return window closed/i);
    expect(await Return.findOne({ transaction: transactionId })).toBeNull();
  });
});