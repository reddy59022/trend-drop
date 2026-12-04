/**
 * R38 — money guards found in the second audit pass.
 *
 * R38.3 A DUPLICATE BUY-NOW CANCELS THE WINNER'S HOLD. POST /api/transactions
 *   creates its transaction, then on ANY later failure runs the compensating
 *   rollback — whose releaseMoney() cancels the shared intent. When a buyer
 *   double-taps Buy Now, the losing request hits the unique
 *   (paymentIntentId, listing) index, rolls back and cancels the hold that the
 *   WINNING request just sold against. The winner then holds a 'paid'
 *   transaction and a pending seller credit against an intent that can never
 *   be captured: the platform pays out money it never collected.
 *
 * R38.4 BUY-NOW NEVER CONSUMED THE ACCEPTED OFFER. The transaction stored
 *   offer + negotiatedPrice but left the offer 'accepted', so every later
 *   buy-now (and every new create-intent) resolved the same agreed price
 *   again, unit after unit.
 *
 * R38.5 /payments/confirm RETURNED ANOTHER BUYER'S ORDER. The idempotency
 *   lookup ran BEFORE verifyIntentBinding and was not scoped to the caller, so
 *   presenting someone else's paymentIntentId returned their transaction
 *   payload (items, address, amounts) with a 200 instead of the 403 the
 *   binding check produces.
 *
 * R38.6 GUEST INTENTS COULD BE CANCELLED BY ANY LOGGED-IN USER. The ownership
 *   gate only ran when metadata.buyerId existed; guest intents carry
 *   guestEmail instead, so any authenticated user holding the id could release
 *   a stranger's hold.
 */
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  let labels = 0;
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => {
      labels += 1;
      return {
        trackingNumber: `EZR38M${String(labels).padStart(4, '0')}`,
        carrier: 'USPS',
        carrierCode: 'USPS',
        service: 'Ground Advantage',
        trackingUrl: 'https://easypost.test/track',
        labelUrl: 'https://easypost.test/label.pdf',
        labelPdfUrl: 'https://easypost.test/label.pdf',
        cost: 3,
        provider: 'easypost',
        shipmentId: `shp_r38m_${labels}_${Date.now()}`,
        rateId: 'rate_r38m',
        trackerId: 'trk_r38m',
        estimatedDelivery: new Date(Date.now() + 5 * 86400000),
        status: 'label_created',
        statusHistory: [],
      };
    }),
    refundShippingLabel: jest.fn(async () => ({ refunded: true, status: 'submitted' })),
  };
});

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const Cart = require('../models/Cart');
const { sellerReadyFields } = require('./support/sellerReady');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `r38m_${Date.now()}`;

const US_ADDRESS = {
  fullName: 'R38M Buyer', street1: '38 Guard Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550339',
};

const ids = { users: [], listings: [] };
const mockIntents = [];

let seller;
let buyer;
let otherBuyer;
let sellerToken;
let buyerToken;
let otherToken;

const mkUser = async (label) => {
  const user = await User.create({
    ...sellerReadyFields({ shippingAddress: { ...US_ADDRESS, fullName: label } }),
    name: label,
    email: `r38m_${label.replace(/\s+/g, '_')}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  });
  ids.users.push(user._id);
  return user;
};

const mkListing = async (title, price, extra = {}) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `${title} ${RUN}`,
    description: 'r38 money guards',
    price,
    currency: 'USD',
    category: 'Men',
    condition: 'Good',
    quantity: 5,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'US',
    weight: 1,
    ...extra,
  });
  ids.listings.push(listing._id);
  return listing;
};

const createIntent = (items, token = buyerToken) => request(app)
  .post('/api/payments/create-intent')
  .set('Authorization', `Bearer ${token}`)
  .send({ items, shippingAddress: US_ADDRESS, buyerCountry: 'US' });

const confirmIntent = async (paymentIntentId, token = buyerToken) => {
  mockIntents.push(paymentIntentId);
  return request(app)
    .post('/api/payments/test-confirm')
    .set('Authorization', `Bearer ${token}`)
    .send({ paymentIntentId });
};

const buyNow = (listingId, paymentIntentId, token = buyerToken) => request(app)
  .post('/api/transactions')
  .set('Authorization', `Bearer ${token}`)
  .send({ listingId: String(listingId), paymentIntentId, shippingAddress: US_ADDRESS });

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(async () => {
  const tag = Math.random().toString(36).slice(2, 7);
  seller = await mkUser(`R38M Seller ${tag}`);
  buyer = await mkUser(`R38M Buyer ${tag}`);
  otherBuyer = await mkUser(`R38M Other ${tag}`);
  sellerToken = jwt.sign({ id: seller._id }, JWT_SECRET, { expiresIn: '1d' });
  buyerToken = jwt.sign({ id: buyer._id }, JWT_SECRET, { expiresIn: '1d' });
  otherToken = jwt.sign({ id: otherBuyer._id }, JWT_SECRET, { expiresIn: '1d' });
});

afterAll(async () => {
  for (const id of mockIntents) {
    if (global.__mockPaymentIntents) delete global.__mockPaymentIntents[id];
  }
  await Transaction.deleteMany({ buyer: { $in: ids.users } });
  await Payout.deleteMany({ seller: { $in: ids.users } });
  await Cart.deleteMany({ user: { $in: ids.users } });
  await Offer.deleteMany({ seller: { $in: ids.users } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('R38 money guards', () => {
  test('R38.3 a duplicate buy-now does not cancel the winning hold', async () => {
    const listing = await mkListing('Duplicate buy now', 50);
    const ci = await createIntent([{ listingId: String(listing._id), quantity: 1 }]);
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const [first, second] = await Promise.all([
      buyNow(listing._id, ci.body.paymentIntentId),
      buyNow(listing._id, ci.body.paymentIntentId),
    ]);

    const created = [first, second].filter((res) => res.status === 201);
    expect(created).toHaveLength(1);
    // The loser must never cancel the authorization the winner sold against.
    expect(global.__mockPaymentIntents[ci.body.paymentIntentId].status).toBe('requires_capture');
    expect(await Transaction.countDocuments({ buyer: buyer._id })).toBe(1);
  });

  test('R38.4 buy-now consumes the accepted offer so it cannot price a second unit', async () => {
    const listing = await mkListing('Offer consumption', 50, { quantity: 3 });
    const offer = await Offer.create({
      listing: listing._id,
      buyer: buyer._id,
      seller: seller._id,
      amount: 60,
      acceptedPrice: 40,
      status: 'accepted',
      acceptedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    const ci = await createIntent([{ listingId: String(listing._id), quantity: 1 }]);
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const first = await buyNow(listing._id, ci.body.paymentIntentId);
    expect(first.status).toBe(201);
    const afterFirst = await Offer.findById(offer._id).lean();
    expect(afterFirst.status).toBe('completed');

    // The agreed price is spent: the next unit is authorized at list price.
    const next = await createIntent([{ listingId: String(listing._id), quantity: 1 }]);
    expect(next.status).toBe(200);
    expect(next.body.items[0].price).toBe(50);
    expect((await confirmIntent(next.body.paymentIntentId)).status).toBe(200);
    const second = await buyNow(listing._id, next.body.paymentIntentId);
    expect(second.status).toBe(201);
  });

  test('R38.5 /payments/confirm refuses another buyer the intent', async () => {
    const listing = await mkListing('Confirm IDOR', 45);
    const ci = await createIntent([{ listingId: String(listing._id), quantity: 1 }]);
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);
    expect((await buyNow(listing._id, ci.body.paymentIntentId)).status).toBe(201);

    const hijack = await request(app)
      .post('/api/payments/confirm')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ paymentIntentId: ci.body.paymentIntentId, listingId: String(listing._id) });

    expect(hijack.status).toBe(403);
    expect(hijack.body.transaction).toBeUndefined();
  });

  test('R38.6 an unrelated user cannot cancel a guest intent', async () => {
    const listing = await mkListing('Guest hold', 30);
    const ci = await createIntent([{ listingId: String(listing._id), quantity: 1 }]);
    expect(ci.status).toBe(200);
    const intent = global.__mockPaymentIntents[ci.body.paymentIntentId];
    intent.status = 'requires_capture';
    // A guest authorization carries guestEmail, not buyerId.
    intent.metadata = { guestEmail: 'guest@example.com', itemIds: String(listing._id) };

    const res = await request(app)
      .post('/api/payments/cancel-payment')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ paymentIntentId: ci.body.paymentIntentId });

    expect(res.status).toBe(403);
    expect(global.__mockPaymentIntents[ci.body.paymentIntentId].status).toBe('requires_capture');
  });
});
