/**
 * defectBatch14Webhooks — red-first coverage for the payment/carrier webhook
 * and shipping-insurance audit.
 *
 * Each case states the user-visible wrong behaviour, and each one fails against
 * the code as it stood before the fix below it.
 */
// The tracker loop's error isolation is the point of B14W.11, so the per-parcel
// update is wrapped in a pass-through mock that can fail one parcel on demand.
jest.mock('../services/shipmentTracking', () => {
  const actual = jest.requireActual('../services/shipmentTracking');
  return {
    ...actual,
    applyOutboundTrackingEvent: jest.fn((...args) => actual.applyOutboundTrackingEvent(...args)),
  };
});

const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const mongoose = require('mongoose');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const ShippingInsurance = require('../models/ShippingInsurance');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const EASYPOST_SECRET = 'whsec_batch14_easypost';
const ADDRESS = {
  fullName: 'B14 Buyer', street1: '14 Webhook Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550114',
};
let seq = 0;
const uniq = (tag) => `${tag}_${Date.now()}_${++seq}@test.com`;

const makeUser = async (name, { role = 'user' } = {}) => {
  const user = await User.create({
    name,
    email: uniq('b14w'),
    password: 'password123',
    country: 'US',
    currency: 'USD',
    emailVerified: true,
    authProvider: 'email',
    role,
    shippingAddress: { ...ADDRESS },
  });
  const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
  return { user, token };
};

const makeListing = (seller, price = 100, extra = {}) => Listing.create({
  title: `B14 webhook listing ${Date.now()}_${++seq}`,
  description: 'batch14 webhook listing',
  price,
  currency: 'USD',
  category: 'Men',
  size: 'M',
  condition: 'Good',
  images: ['https://example.com/b14w.jpg'],
  seller: seller._id,
  available: true,
  quantity: 10,
  shipsFrom: 'US',
  ...extra,
});

const makeTransaction = ({ buyer, seller, listing, status = 'paid', itemPrice = 100, intent = null, extra = {} }) => (
  Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: seller._id,
    quantity: 1,
    itemPrice,
    currency: 'USD',
    status,
    paymentBreakdown: {
      subtotal: itemPrice,
      totalPaid: itemPrice,
      sellerEarnings: itemPrice,
      ...(intent ? { paymentIntentId: intent } : {}),
    },
    ...extra,
  })
);

const postStripe = (payload, sig = 'whsec_test_sig') => request(app)
  .post('/api/payments/webhook')
  .set('stripe-signature', sig)
  .send(payload);

const postEasyPost = async (payload) => {
  const raw = JSON.stringify(payload);
  const signature = `hmac-sha256-hex=${crypto.createHmac('sha256', EASYPOST_SECRET).update(raw).digest('hex')}`;
  return request(app)
    .post('/api/shipping/easypost-webhook')
    .set('Content-Type', 'application/json')
    .set('X-Hmac-Signature', signature)
    .send(raw);
};

const makePolicy = (seller, transaction, extra = {}) => ShippingInsurance.create({
  transaction: transaction._id,
  seller: seller._id,
  itemValue: 100,
  premium: 2,
  currency: 'USD',
  coverageType: 'standard',
  coverageLimit: 500,
  status: 'active',
  expiresAt: new Date(Date.now() + 7 * 86400000),
  ...extra,
});

afterAll(async () => {
  await ShippingInsurance.deleteMany({});
  await Transaction.deleteMany({});
  await Listing.deleteMany({});
  await User.deleteMany({ email: /@test\.com$/ });
});

describe('B14W — Stripe webhook reconciliation', () => {
  test('B14W.1 attaching the intent is an atomic write, not a whole-document save', async () => {
    // A concurrent write to the same order made `save()` throw VersionError, so
    // a valid `payment_intent.succeeded` answered 500 and Stripe retried it on
    // every backoff forever.
    const seller = await makeUser('B14W1 seller');
    const buyer = await makeUser('B14W1 buyer');
    const listing = await makeListing(seller.user);
    const tx = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });

    const originalSave = Transaction.prototype.save;
    const spy = jest.spyOn(Transaction.prototype, 'save')
      .mockRejectedValueOnce(new Error('VersionError: No matching document found'));

    let res;
    try {
      res = await postStripe({
        type: 'payment_intent.succeeded',
        data: { object: { id: 'pi_b14w_race', metadata: { transactionId: tx._id.toString() } } },
      });
    } finally {
      spy.mockRestore();
      Transaction.prototype.save = originalSave;
    }

    expect(res.status).toBe(200);
    const fresh = await Transaction.findById(tx._id).lean();
    expect(fresh.stripePaymentIntentId).toBe('pi_b14w_race');
  });

  test('B14W.2 an expanded payment_intent object is resolved, not a 500', async () => {
    // Stripe can deliver the relation expanded (`payment_intent: { id: … }`).
    // Casting that object into a String path threw a CastError, so the refund
    // was answered 500 on every retry while the sale stayed paid.
    const seller = await makeUser('B14W2 seller');
    const buyer = await makeUser('B14W2 buyer');
    const listing = await makeListing(seller.user);
    const tx = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing, intent: 'pi_b14w_expanded',
    });

    const res = await postStripe({
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_b14w_expanded',
          payment_intent: { id: 'pi_b14w_expanded', object: 'payment_intent' },
          amount: 10000,
          amount_refunded: 10000,
          refunded: true,
          currency: 'usd',
        },
      },
    });

    expect(res.status).toBe(200);
    const fresh = await Transaction.findById(tx._id).lean();
    expect(fresh.status).toBe('refunded');
  });

  test('B14W.3 a dispute cannot reopen a sale that was already refunded', async () => {
    // The buyer had already been refunded and the seller's earnings clawed
    // back; filing the dispute afterwards flipped the order to chargeback_open,
    // so losing it debited the seller a second time for the same sale.
    const seller = await makeUser('B14W3 seller');
    const buyer = await makeUser('B14W3 buyer');
    const listing = await makeListing(seller.user);
    const tx = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing, status: 'refunded', intent: 'pi_b14w_refunded',
    });

    const res = await postStripe({
      type: 'charge.dispute.created',
      data: {
        object: {
          id: 'dp_b14w_refunded',
          payment_intent: 'pi_b14w_refunded',
          status: 'needs_response',
          reason: 'fraudulent',
        },
      },
    });

    expect(res.status).toBe(200);
    const fresh = await Transaction.findById(tx._id).lean();
    expect(fresh.status).toBe('refunded');
  });

  test('B14W.4 an event without data.object is acknowledged, not retried forever', async () => {
    // Reading `event.data.object` threw a TypeError, which became a 500: the
    // provider retried an event that could never succeed.
    const res = await postStripe({ type: 'charge.dispute.created' });

    expect(res.status).toBe(200);
    expect(res.body.received).toBe(true);
  });

  test('B14W.5 a dispute fee is read in its own currency’s minor units', async () => {
    // The fee was divided by 100 unconditionally, so a ¥150000 dispute fee was
    // booked as ¥1500 on a zero-decimal currency.
    const seller = await makeUser('B14W5 seller');
    const buyer = await makeUser('B14W5 buyer');
    const listing = await makeListing(seller.user, 100, { currency: 'JPY' });
    const tx = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing, intent: 'pi_b14w_jpy',
    });
    await Transaction.updateOne({ _id: tx._id }, { $set: { currency: 'JPY' } });

    const res = await postStripe({
      type: 'charge.dispute.created',
      data: {
        object: {
          id: 'dp_b14w_jpy',
          payment_intent: 'pi_b14w_jpy',
          status: 'needs_response',
          reason: 'fraudulent',
          currency: 'jpy',
          balance_transactions: [{ fee: 150000, currency: 'jpy' }],
        },
      },
    });

    expect(res.status).toBe(200);
    const fresh = await Transaction.findById(tx._id).lean();
    expect(fresh.disputeInfo.feeAmount).toBe(150000);
    expect(fresh.disputeInfo.feeCurrency).toBe('JPY');
  });

  test('B14W.6 a closed-lost dispute settles even when the created event was missed', async () => {
    // The lookup only matched a dispute id recorded by `charge.dispute.created`.
    // A delivery that arrived while the app was down was acknowledged and the
    // lost chargeback never reversed the sale.
    const seller = await makeUser('B14W6 seller');
    const buyer = await makeUser('B14W6 buyer');
    const listing = await makeListing(seller.user);
    const tx = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing, intent: 'pi_b14w_closed',
    });

    const res = await postStripe({
      type: 'charge.dispute.closed',
      data: {
        object: {
          id: 'dp_b14w_closed',
          payment_intent: 'pi_b14w_closed',
          status: 'lost',
          reason: 'fraudulent',
          currency: 'usd',
        },
      },
    });

    expect(res.status).toBe(200);
    const fresh = await Transaction.findById(tx._id).lean();
    expect(fresh.status).toBe('chargeback_lost');
  });
});

describe('B14W — shipping insurance', () => {
  test('B14W.7 a filed claim reaches the admin queue, not only the seller', async () => {
    // The "Notify admin" branch pushed the notice onto the seller's own
    // notifications, so no administrator ever saw a filed claim.
    const admin = await makeUser('B14W7 admin', { role: 'admin' });
    const seller = await makeUser('B14W7 seller');
    const buyer = await makeUser('B14W7 buyer');
    const listing = await makeListing(seller.user);
    const tx = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    const policy = await makePolicy(seller.user, tx);

    const res = await request(app)
      .post(`/api/shipping-insurance/${policy._id}/claim`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ reason: 'lost in transit' });

    expect(res.status).toBe(200);
    const freshAdmin = await User.findById(admin.user._id).lean();
    expect(freshAdmin.notifications.some((n) => /insurance claim/i.test(n.message || ''))).toBe(true);
  });

  test('B14W.8 filing a claim claims the policy atomically', async () => {
    // save() on the policy threw VersionError whenever anything else touched
    // it, answering 500 with no claim recorded; the seller could not file.
    const seller = await makeUser('B14W8 seller');
    const buyer = await makeUser('B14W8 buyer');
    const listing = await makeListing(seller.user);
    const tx = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    const policy = await makePolicy(seller.user, tx);

    const originalSave = ShippingInsurance.prototype.save;
    const spy = jest.spyOn(ShippingInsurance.prototype, 'save')
      .mockRejectedValue(new Error('VersionError: No matching document found'));

    let res;
    try {
      res = await request(app)
        .post(`/api/shipping-insurance/${policy._id}/claim`)
        .set('Authorization', `Bearer ${seller.token}`)
        .send({ reason: 'lost in transit' });
    } finally {
      spy.mockRestore();
      ShippingInsurance.prototype.save = originalSave;
    }

    expect(res.status).toBe(200);
    const fresh = await ShippingInsurance.findById(policy._id).lean();
    expect(fresh.status).toBe('claimed');
    expect(fresh.claim.status).toBe('pending');
  });

  test('B14W.9 a review note is bounded before it is stored and shown', async () => {
    const admin = await makeUser('B14W9 admin', { role: 'admin' });
    const seller = await makeUser('B14W9 seller');
    const buyer = await makeUser('B14W9 buyer');
    const listing = await makeListing(seller.user);
    const tx = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    const policy = await makePolicy(seller.user, tx, {
      status: 'claimed',
      claim: { status: 'pending', filedAt: new Date(), reason: 'lost' },
    });

    const res = await request(app)
      .put(`/api/shipping-insurance/${policy._id}/claim/review`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ status: 'denied', notes: 'x'.repeat(5000) });

    expect(res.status).toBe(400);
  });

  test('B14W.10 claim evidence must be an http(s) link', async () => {
    // The admin queue renders evidence as links, so a `javascript:` value is a
    // stored script in a reviewer's browser.
    const seller = await makeUser('B14W10 seller');
    const buyer = await makeUser('B14W10 buyer');
    const listing = await makeListing(seller.user);
    const tx = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    const policy = await makePolicy(seller.user, tx);

    const res = await request(app)
      .post(`/api/shipping-insurance/${policy._id}/claim`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({ reason: 'lost in transit', evidence: ['javascript:alert(document.cookie)'] });

    expect(res.status).toBe(400);
  });
});

describe('B14W — EasyPost tracker webhook', () => {
  const originalSecret = process.env.EASYPOST_WEBHOOK_SECRET;
  beforeAll(() => { process.env.EASYPOST_WEBHOOK_SECRET = EASYPOST_SECRET; });
  afterAll(() => {
    if (originalSecret === undefined) delete process.env.EASYPOST_WEBHOOK_SECRET;
    else process.env.EASYPOST_WEBHOOK_SECRET = originalSecret;
  });

  const trackerPayload = (status) => ({
    description: 'tracker.updated',
    result: {
      id: 'trk_b14w_multi',
      tracking_code: 'TRKB14WMULTI',
      status,
      tracking_details: [{
        datetime: new Date().toISOString(),
        message: 'Delivered',
        tracking_location: { city: 'Austin', state: 'TX' },
      }],
    },
  });

  test('B14W.11 one corrupt parcel does not starve the other parcels on the tracker', async () => {
    // The loop awaited each update in turn; the first transaction that threw
    // aborted the request, so every later parcel sharing the label stayed
    // "shipped" forever and its seller's money was never released.
    const sellerA = await makeUser('B14W11 seller A');
    const sellerB = await makeUser('B14W11 seller B');
    const buyer = await makeUser('B14W11 buyer');
    const listingA = await makeListing(sellerA.user);
    const listingB = await makeListing(sellerB.user);
    const txA = await makeTransaction({
      buyer: buyer.user, seller: sellerA.user, listing: listingA,
      extra: { shipping: { trackerId: 'trk_b14w_multi', trackingNumber: 'TRKB14WMULTI' } },
    });
    const txB = await makeTransaction({
      buyer: buyer.user, seller: sellerB.user, listing: listingB,
      extra: { shipping: { trackerId: 'trk_b14w_multi', trackingNumber: 'TRKB14WMULTI' } },
    });
    const shipmentTracking = require('../services/shipmentTracking');
    const actualApply = jest.requireActual('../services/shipmentTracking').applyOutboundTrackingEvent;
    shipmentTracking.applyOutboundTrackingEvent.mockImplementation(async (transaction, event) => {
      // One legacy row whose carrier mirror is corrupt makes its own update
      // throw; that must not abort the parcels that follow it.
      if (String(transaction._id) === String(txA._id)) throw new Error('corrupt parcel record');
      return actualApply(transaction, event);
    });

    let res;
    try {
      res = await postEasyPost(trackerPayload('delivered'));
    } finally {
      shipmentTracking.applyOutboundTrackingEvent.mockImplementation(
        (...args) => actualApply(...args),
      );
    }

    // The failed parcel must be retried by the provider …
    expect(res.status).toBe(500);
    // … without blocking the sibling that shares the same label.
    const freshB = await Transaction.findById(txB._id).lean();
    expect(freshB.status).toBe('delivered');
  });

  test('B14W.12 a test-mode tracker event cannot advance a live order', async () => {
    // Sandbox and live webhooks share the endpoint; a test-mode scan marked a
    // real order delivered, releasing the seller's money for a parcel that had
    // not moved.
    const seller = await makeUser('B14W12 seller');
    const buyer = await makeUser('B14W12 buyer');
    const listing = await makeListing(seller.user);
    const tx = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      extra: { shipping: { trackerId: 'trk_b14w_testmode', trackingNumber: 'TRKB14WTESTMODE' } },
    });

    const res = await postEasyPost({
      ...trackerPayload('delivered'),
      mode: 'test',
      result: {
        ...trackerPayload('delivered').result,
        id: 'trk_b14w_testmode',
        tracking_code: 'TRKB14WTESTMODE',
      },
    });

    expect(res.status).toBe(200);
    expect(res.body.ignored).toBe(true);
    const fresh = await Transaction.findById(tx._id).lean();
    expect(fresh.status).toBe('paid');
  });
});
