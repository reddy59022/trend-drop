/**
 * Account credit as a checkout payment method.
 *
 * Covers the money invariants:
 *   - credit is debited once and only the cash remainder is captured;
 *   - full-credit orders release the authorization instead of capturing zero;
 *   - seller payouts still use the full order proceeds;
 *   - cancellation and return refunds restore credit and refund only cash;
 *   - invalid, unaffordable and mismatched credit fails before any order.
 */
const request = require('supertest');
const { createReturnWithEvidence } = require('../test-support/returnEvidenceTestKit');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const Order = require('../models/Order');
const Return = require('../models/Return');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, SECRET, { expiresIn: '30d' });
const SHIPPING = {
  fullName: 'Credit Buyer', street1: '1 Credit Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550123',
};
const cleanup = { userIds: [], listingIds: [] };
const intents = [];

let seller;
let sellerToken;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const seed = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  seller = await User.create({
    name: 'Credit Seller', email: `credit_seller_${seed}@test.com`, password: 'password123',
    emailVerified: true, country: 'US', currency: 'USD', authProvider: 'email',
    shippingAddress: { ...SHIPPING, fullName: 'Credit Seller' },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  });
  cleanup.userIds.push(seller._id);
  sellerToken = tokenFor(seller._id);
});

afterAll(async () => {
  for (const id of intents) if (global.__mockPaymentIntents) delete global.__mockPaymentIntents[id];
  await Order.deleteMany({ buyer: { $in: cleanup.userIds } });
  await Return.deleteMany({ buyer: { $in: cleanup.userIds } });
  await Transaction.deleteMany({ buyer: { $in: cleanup.userIds } });
  await Payout.deleteMany({ seller: { $in: cleanup.userIds } });
  await Listing.deleteMany({ _id: { $in: cleanup.listingIds } });
  await User.deleteMany({ _id: { $in: cleanup.userIds } });
});

const makeBuyer = async (credit = 0, currency = 'USD') => {
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const buyer = await User.create({
    name: 'Credit Buyer', email: `credit_buyer_${suffix}@test.com`, password: 'password123',
    emailVerified: true, country: 'US', currency, authProvider: 'email',
    shippingAddress: { ...SHIPPING, country: 'US' },
    balance: { available: credit, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  cleanup.userIds.push(buyer._id);
  return { buyer, token: tokenFor(buyer._id) };
};

const makeListing = async (price = 100, currency = 'USD') => {
  const listing = await Listing.create({
    seller: seller._id, title: `Credit Item ${price}`, description: 'credit test',
    price, category: 'Men', condition: 'New with tags', quantity: 5,
    available: true, sold: false, status: 'active', shipsFrom: 'US',
    currency, weight: 1,
  });
  cleanup.listingIds.push(listing._id);
  return listing;
};

const authorizeIntent = async (token, listing) => {
  const items = [{ listingId: String(listing._id), quantity: 1 }];
  const intent = await request(app).post('/api/payments/create-intent')
    .set('Authorization', `Bearer ${token}`)
    .send({ items, shippingAddress: SHIPPING, buyerCountry: 'US' });
  expect(intent.status).toBe(200);
  const pi = intent.body.paymentIntentId;
  intents.push(pi);
  const auth = await request(app).post('/api/payments/test-confirm')
    .set('Authorization', `Bearer ${token}`).send({ paymentIntentId: pi });
  expect(auth.status).toBe(200);
  return { intent, items, pi };
};

const checkout = async (token, listing, creditAmount) => {
  const { intent, items, pi } = await authorizeIntent(token, listing);
  const credit = creditAmount === 'full' ? intent.body.amount : creditAmount;
  const confirm = await request(app).post('/api/payments/confirm-batch')
    .set('Authorization', `Bearer ${token}`)
    .send({ paymentIntentId: pi, items, shippingAddress: SHIPPING, creditAmount: credit });
  return { intent, pi, confirm };
};

describe('account credit at checkout', () => {
  test('commission reference endpoint stays available', async () => {
    const res = await request(app).get('/api/payments/commissions');
    expect(res.status).toBe(200);
    expect(res.body).toBeTruthy();
  });

  test('partial credit reduces the card capture and leaves seller proceeds whole', async () => {
    const { buyer, token } = await makeBuyer(30);
    const listing = await makeListing(100);
    const { intent, pi, confirm } = await checkout(token, listing, 10);

    expect(confirm.status).toBe(201);
    const txn = confirm.body.transactions[0];
    expect(txn.paymentBreakdown.accountCredit).toBe(10);
    expect(txn.paymentBreakdown.cashPaid).toBe(
      Math.round((txn.paymentBreakdown.totalPaid - 10) * 100) / 100,
    );
    expect(global.__mockPaymentIntents[pi].amount_captured)
      .toBe(Math.round(intent.body.amount * 100) - 1000);

    const freshBuyer = await User.findById(buyer._id);
    expect(freshBuyer.balance.available).toBe(20);

    const payout = await Payout.findOne({ transaction: txn._id });
    expect(payout.status).toBe('pending');
    expect(payout.payoutAmount).toBe(txn.paymentBreakdown.sellerCredit);
  });

  test('full credit covers the order without a zero-value capture', async () => {
    const { buyer, token } = await makeBuyer(500);
    const listing = await makeListing(50);
    const { intent, pi, confirm } = await checkout(token, listing, 'full');

    expect(confirm.status).toBe(201);
    const txn = confirm.body.transactions[0];
    expect(txn.paymentBreakdown.cashPaid).toBe(0);
    expect(txn.paymentBreakdown.accountCredit).toBe(txn.paymentBreakdown.totalPaid);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
    expect(global.__mockPaymentIntents[pi].amount_captured).toBeUndefined();
    expect(intent.body.amount).toBeGreaterThan(0);

    const freshBuyer = await User.findById(buyer._id);
    expect(freshBuyer.balance.available).toBe(
      Math.round((500 - txn.paymentBreakdown.totalPaid) * 100) / 100,
    );
  });

  test('insufficient credit is rejected before any order is written', async () => {
    const { buyer, token } = await makeBuyer(5);
    const listing = await makeListing(60);
    const { pi, confirm } = await checkout(token, listing, 50);

    expect(confirm.status).toBe(400);
    expect(String(confirm.body.message)).toMatch(/not enough account credit/i);
    expect(await Transaction.findOne({ buyer: buyer._id })).toBeNull();
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
    expect((await User.findById(buyer._id)).balance.available).toBe(5);
  });

  test('single-item confirm also debits credit and captures only the cash remainder', async () => {
    const { buyer, token } = await makeBuyer(30);
    const listing = await makeListing(70);
    const { intent, pi } = await authorizeIntent(token, listing);

    const confirm = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentIntentId: pi, listingId: String(listing._id), shippingAddress: SHIPPING, creditAmount: 10 });
    expect(confirm.status).toBe(200);
    expect(confirm.body.transaction.paymentBreakdown.accountCredit).toBe(10);
    expect(global.__mockPaymentIntents[pi].amount_captured)
      .toBe(Math.round(intent.body.amount * 100) - 1000);
    expect((await User.findById(buyer._id)).balance.available).toBe(20);
  });

  test('cancellation restores credit and refunds only the captured cash', async () => {
    const { buyer, token } = await makeBuyer(30);
    const listing = await makeListing(80);
    const { pi, confirm } = await checkout(token, listing, 10);
    expect(confirm.status).toBe(201);
    const txn = confirm.body.transactions[0];
    const cash = txn.paymentBreakdown.cashPaid;

    global.__mockPaymentIntents[pi].status = 'succeeded';
    const cancel = await request(app)
      .post(`/api/orders/${txn._id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Changed mind' });
    expect(cancel.status).toBe(200);
    expect(global.__mockRefunds[pi].amount).toBe(Math.round(cash * 100));

    expect((await User.findById(buyer._id)).balance.available).toBe(30);
    const freshTxn = await Transaction.findById(txn._id);
    expect(freshTxn.paymentBreakdown.accountCreditRestoredAt).toBeTruthy();

    const replay = await request(app)
      .post(`/api/orders/${txn._id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(replay.status).toBe(200);
    expect((await User.findById(buyer._id)).balance.available).toBe(30);
  });

  test('a return refund restores credit and refunds only cash to the card', async () => {
    const { buyer, token } = await makeBuyer(30);
    const listing = await makeListing(90);
    const { pi, confirm } = await checkout(token, listing, 10);
    expect(confirm.status).toBe(201);
    const txn = confirm.body.transactions[0];
    const cash = txn.paymentBreakdown.cashPaid;

    await Transaction.findByIdAndUpdate(txn._id, {
      status: 'delivered',
      shipping: { actualDelivery: new Date() },
    });
    const created = await createReturnWithEvidence(app, {
      token, transactionId: txn._id, reason: 'Defective',
    });
    expect(created.status).toBe(201);

    await request(app).put(`/api/returns/${created.body._id}/approve`)
      .set('Authorization', `Bearer ${sellerToken}`).send({});
    await request(app).put(`/api/returns/${created.body._id}/ship`)
      .set('Authorization', `Bearer ${token}`).send({ trackingNumber: '1ZCREDIT' });

    global.__mockPaymentIntents[pi].status = 'succeeded';
    const received = await request(app).put(`/api/returns/${created.body._id}/receive`)
      .set('Authorization', `Bearer ${sellerToken}`).send({});
    expect(received.status).toBe(200);
    expect(global.__mockRefunds[pi].amount).toBe(Math.round(cash * 100));
    expect((await User.findById(buyer._id)).balance.available).toBe(30);
    const freshTxn = await Transaction.findById(txn._id);
    expect(freshTxn.paymentBreakdown.accountCreditRestoredAt).toBeTruthy();
  });

  test('negative credit is rejected by both checkout paths', async () => {
    const { token } = await makeBuyer(30);
    const listing = await makeListing(50);
    const batch = await request(app).post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentIntentId: 'pi_invalid', items: [{ listingId: String(listing._id), quantity: 1 }], creditAmount: -1 });
    expect(batch.status).toBe(400);
    expect(String(batch.body.message)).toMatch(/creditAmount/);

    const single = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentIntentId: 'pi_invalid', listingId: String(listing._id), creditAmount: 'nope' });
    expect(single.status).toBe(400);
    expect(String(single.body.message)).toMatch(/creditAmount/);
  });

  test('batch credit is refused for a captured intent and a currency mismatch', async () => {
    const { token } = await makeBuyer(100);
    const listing = await makeListing(50);
    const { items, pi } = await authorizeIntent(token, listing);
    global.__mockPaymentIntents[pi].status = 'succeeded';
    const captured = await request(app).post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentIntentId: pi, items, shippingAddress: SHIPPING, creditAmount: 5 });
    expect(captured.status).toBe(400);
    expect(String(captured.body.message)).toMatch(/newly authorized/i);

    const { token: eurToken } = await makeBuyer(100, 'EUR');
    const eurListing = await makeListing(50);
    const eurAuth = await authorizeIntent(eurToken, eurListing);
    const mismatch = await request(app).post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${eurToken}`)
      .send({ paymentIntentId: eurAuth.pi, items: eurAuth.items, shippingAddress: SHIPPING, creditAmount: 5 });
    expect(mismatch.status).toBe(400);
    expect(String(mismatch.body.message)).toMatch(/currency/i);
  });

  test('batch credit larger than the order total is refused', async () => {
    const { token } = await makeBuyer(1000);
    const listing = await makeListing(50);
    const { items, pi } = await authorizeIntent(token, listing);
    const tooMuch = await request(app).post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentIntentId: pi, items, shippingAddress: SHIPPING, creditAmount: 9999 });
    expect(tooMuch.status).toBe(400);
    expect(String(tooMuch.body.message)).toMatch(/exceed/i);
  });

  test('a batch failure after the credit debit restores the balance', async () => {
    const { buyer, token } = await makeBuyer(30);
    const listing = await makeListing(50);
    const { items, pi } = await authorizeIntent(token, listing);

    const createSpy = jest.spyOn(Transaction, 'create').mockRejectedValueOnce(new Error('forced failure'));
    try {
      const res = await request(app).post('/api/payments/confirm-batch')
        .set('Authorization', `Bearer ${token}`)
        .send({ paymentIntentId: pi, items, shippingAddress: SHIPPING, creditAmount: 5 });
      expect(res.status).toBe(500);
    } finally {
      createSpy.mockRestore();
    }
    expect((await User.findById(buyer._id)).balance.available).toBe(30);
  });

  test('single confirm refuses captured, mismatched and unaffordable credit', async () => {
    const { token } = await makeBuyer(100);
    const listing = await makeListing(50);
    const { pi } = await authorizeIntent(token, listing);
    global.__mockPaymentIntents[pi].status = 'succeeded';
    const captured = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentIntentId: pi, listingId: String(listing._id), shippingAddress: SHIPPING, creditAmount: 5 });
    expect(captured.status).toBe(400);
    expect(String(captured.body.message)).toMatch(/newly authorized/i);

    const { token: eurToken } = await makeBuyer(100, 'EUR');
    const eurListing = await makeListing(50);
    const eurAuth = await authorizeIntent(eurToken, eurListing);
    const mismatch = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${eurToken}`)
      .send({ paymentIntentId: eurAuth.pi, listingId: String(eurListing._id), shippingAddress: SHIPPING, creditAmount: 5 });
    expect(mismatch.status).toBe(400);
    expect(String(mismatch.body.message)).toMatch(/currency/i);

    const { token: lowToken } = await makeBuyer(100);
    const lowListing = await makeListing(50);
    const lowAuth = await authorizeIntent(lowToken, lowListing);
    const excess = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${lowToken}`)
      .send({ paymentIntentId: lowAuth.pi, listingId: String(lowListing._id), shippingAddress: SHIPPING, creditAmount: 9999 });
    expect(excess.status).toBe(400);
    expect(String(excess.body.message)).toMatch(/exceed/i);

    const { token: poorToken } = await makeBuyer(5);
    const poorListing = await makeListing(50);
    const poorAuth = await authorizeIntent(poorToken, poorListing);
    const poor = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${poorToken}`)
      .send({ paymentIntentId: poorAuth.pi, listingId: String(poorListing._id), shippingAddress: SHIPPING, creditAmount: 20 });
    expect(poor.status).toBe(400);
    expect(String(poor.body.message)).toMatch(/not enough/i);
  });

  test('single confirm rolls back credit on a post-debit failure', async () => {
    const { buyer, token } = await makeBuyer(30);
    const listing = await makeListing(50);
    const { pi } = await authorizeIntent(token, listing);

    const createSpy = jest.spyOn(Transaction, 'create').mockRejectedValueOnce(new Error('forced single failure'));
    try {
      const res = await request(app).post('/api/payments/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ paymentIntentId: pi, listingId: String(listing._id), shippingAddress: SHIPPING, creditAmount: 5 });
      expect(res.status).toBe(500);
    } finally {
      createSpy.mockRestore();
    }
    expect((await User.findById(buyer._id)).balance.available).toBe(30);
  });

  test('single confirm supports a full-credit sale', async () => {
    const { buyer, token } = await makeBuyer(200);
    const listing = await makeListing(40);
    const { intent, pi } = await authorizeIntent(token, listing);
    const full = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentIntentId: pi, listingId: String(listing._id), shippingAddress: SHIPPING, creditAmount: intent.body.amount });
    expect(full.status).toBe(200);
    expect(full.body.transaction.paymentBreakdown.cashPaid).toBe(0);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
    expect((await User.findById(buyer._id)).balance.available)
      .toBe(Math.round((200 - intent.body.amount) * 100) / 100);
  });

  test('single confirm releases the hold when a full-credit sale loses inventory', async () => {
    const { token } = await makeBuyer(200);
    const listing = await makeListing(40);
    const { intent, pi } = await authorizeIntent(token, listing);

    const inventorySpy = jest.spyOn(Listing, 'findOneAndUpdate').mockResolvedValueOnce(null);
    try {
      const res = await request(app).post('/api/payments/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ paymentIntentId: pi, listingId: String(listing._id), shippingAddress: SHIPPING, creditAmount: intent.body.amount });
      expect(res.status).toBe(400);
      expect(String(res.body.message)).toMatch(/sold out/i);
    } finally {
      inventorySpy.mockRestore();
    }
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
  });
});

describe('card-free full-credit checkout', () => {
  const creditIntent = async (token, listing, creditAmount) => {
    const intent = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${token}`)
      .send({
        items: [{ listingId: String(listing._id), quantity: 1 }],
        shippingAddress: SHIPPING,
        buyerCountry: 'US',
        creditAmount,
      });
    if (intent.body?.paymentIntentId) intents.push(intent.body.paymentIntentId);
    return intent;
  };

  test('create-intent marks a fully credit-funded order as card-free', async () => {
    const { token } = await makeBuyer(500);
    const listing = await makeListing(50);
    const intent = await creditIntent(token, listing, 500);

    expect(intent.status).toBe(200);
    expect(intent.body.creditOnly).toBe(true);
    expect(intent.body.status).toBe('requires_payment_method');
    expect(global.__mockPaymentIntents[intent.body.paymentIntentId].metadata.creditOnly).toBe('true');
  });

  test('create-intent rejects an invalid creditAmount', async () => {
    const { token } = await makeBuyer(100);
    const listing = await makeListing(20);
    const res = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${token}`)
      .send({
        items: [{ listingId: String(listing._id), quantity: 1 }],
        shippingAddress: SHIPPING,
        creditAmount: -5,
      });

    expect(res.status).toBe(400);
    expect(String(res.body.message)).toMatch(/creditAmount/);
  });

  test('create-intent keeps card entry when credit only covers part of the order', async () => {
    const { token } = await makeBuyer(500);
    const listing = await makeListing(50);
    const intent = await creditIntent(token, listing, 5);

    expect(intent.status).toBe(200);
    expect(intent.body.creditOnly).toBe(false);
    expect(intent.body.status).toBe('requires_payment_method');
    expect(global.__mockPaymentIntents[intent.body.paymentIntentId].metadata.creditOnly || '')
      .not.toBe('true');
  });

  test('confirm-batch settles a credit-only order without a confirmed card', async () => {
    const { buyer, token } = await makeBuyer(500);
    const listing = await makeListing(50);
    const intent = await creditIntent(token, listing, 500);
    const pi = intent.body.paymentIntentId;

    // Deliberately NO /test-confirm: a card-free checkout never confirms one.
    const confirm = await request(app).post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${token}`)
      .send({
        paymentIntentId: pi,
        items: [{ listingId: String(listing._id), quantity: 1 }],
        shippingAddress: SHIPPING,
        creditAmount: intent.body.amount,
      });

    expect(confirm.status).toBe(201);
    const txn = confirm.body.transactions[0];
    expect(txn.paymentBreakdown.cashPaid).toBe(0);
    expect(txn.paymentBreakdown.accountCredit).toBe(txn.paymentBreakdown.totalPaid);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
    expect(global.__mockPaymentIntents[pi].amount_captured).toBeUndefined();

    const freshBuyer = await User.findById(buyer._id);
    expect(freshBuyer.balance.available)
      .toBe(Math.round((500 - txn.paymentBreakdown.totalPaid) * 100) / 100);
  });

  test('credit-only checkout clamps credit above the order total', async () => {
    const { buyer, token } = await makeBuyer(500);
    const listing = await makeListing(50);
    const intent = await creditIntent(token, listing, 500);
    const pi = intent.body.paymentIntentId;

    const confirm = await request(app).post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${token}`)
      .send({
        paymentIntentId: pi,
        items: [{ listingId: String(listing._id), quantity: 1 }],
        shippingAddress: SHIPPING,
        creditAmount: Math.round((intent.body.amount + 5) * 100) / 100,
      });

    expect(confirm.status).toBe(201);
    const txn = confirm.body.transactions[0];
    expect(txn.paymentBreakdown.accountCredit).toBe(txn.paymentBreakdown.totalPaid);
    expect(txn.paymentBreakdown.cashPaid).toBe(0);
    const freshBuyer = await User.findById(buyer._id);
    expect(freshBuyer.balance.available)
      .toBe(Math.round((500 - txn.paymentBreakdown.totalPaid) * 100) / 100);
  });

  test('a credit-only order is refused when credit no longer covers the total', async () => {
    const { buyer, token } = await makeBuyer(500);
    const listing = await makeListing(50);
    const intent = await creditIntent(token, listing, 500);
    const pi = intent.body.paymentIntentId;

    const confirm = await request(app).post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${token}`)
      .send({
        paymentIntentId: pi,
        items: [{ listingId: String(listing._id), quantity: 1 }],
        shippingAddress: SHIPPING,
        creditAmount: 1,
      });

    expect(confirm.status).toBe(400);
    expect(String(confirm.body.message)).toMatch(/credit|card/i);
    expect(await Transaction.findOne({ buyer: buyer._id })).toBeNull();
    expect((await User.findById(buyer._id)).balance.available).toBe(500);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
  });
});

describe('legacy cart checkout creditAmount', () => {
  test('rejects a non-zero creditAmount instead of silently ignoring it', async () => {
    const { buyer, token } = await makeBuyer(200);
    const listing = await makeListing(50);

    const res = await request(app).post('/api/cart/checkout')
      .set('Authorization', `Bearer ${token}`)
      .send({
        paymentIntentId: 'pi_mock_legacy_credit',
        creditAmount: 10,
        shippingAddress: SHIPPING,
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ACCOUNT_CREDIT_UNSUPPORTED');
    expect(await Transaction.findOne({ buyer: buyer._id })).toBeNull();
    expect((await User.findById(buyer._id)).balance.available).toBe(200);
    expect(await Listing.findById(listing._id)).not.toBeNull();
  });

  test('does not treat a zero creditAmount as credit usage', async () => {
    const { token } = await makeBuyer(200);

    const res = await request(app).post('/api/cart/checkout')
      .set('Authorization', `Bearer ${token}`)
      .send({
        paymentIntentId: 'pi_mock_legacy_credit',
        creditAmount: 0,
        shippingAddress: SHIPPING,
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBeUndefined();
    expect(String(res.body.message)).toMatch(/payment/i);
  });
});
