/**
 * R37 — cart checkout money-integrity gaps.
 *
 * R37.1 PARTIAL COMMIT ON A STOCK RACE. The commit loop re-checks stock per
 *   line and answered 400 WITHOUT running the compensating rollback. In a
 *   two-line cart where the second line sold out mid-commit, the first line's
 *   transaction, inventory decrement, seller credit, payout and boost ledger
 *   all stayed committed while the buyer's Stripe hold stayed live — and the
 *   retry then died on "payment already used".
 *
 * R37.2 PROMO USE BURNED BY A FAILED CHECKOUT. cart.js claims the promo use
 *   before buying labels, but no failure path gives it back (payments.js does
 *   via releasePromoUse). A usageLimit:1 code was consumed by a checkout that
 *   bought nothing. Order-backed uses stay budget-counted per order (a buyer
 *   may reuse a code later); the Promo `usedBy` array bounds only the
 *   standalone POST /promos/:id/use endpoint.
 *
 * R37.3 AN ACCEPTED OFFER IS NEVER CONSUMED. Both checkout paths resolved and
 *   validated `status:'accepted'` offers but the cart never transitioned them
 *   (confirm-batch and buy-now do). The offer stayed accepted forever, so its
 *   price stayed reusable for every later unit/restock.
 *
 * R37.4 BOOST FEE RECORDED UNCAPPED. The ledger was charged
 *   getBoostFee(listing, preDiscountPrice) × qty while the transaction (and
 *   the seller's credit) used the capped, discounted `boostFee`, so the seller
 *   owed more than was ever deducted.
 */
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  const label = () => ({
    trackingNumber: 'EZR37000001',
    carrier: 'USPS',
    carrierCode: 'USPS',
    service: 'Ground Advantage',
    trackingUrl: 'https://easypost.test/track',
    labelUrl: 'https://easypost.test/label.pdf',
    labelPdfUrl: 'https://easypost.test/label.pdf',
    cost: 0,
    provider: 'easypost',
    shipmentId: `shp_r37_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    rateId: 'rate_r37',
    trackerId: 'trk_r37',
    estimatedDelivery: new Date(Date.now() + 5 * 86400000),
    status: 'label_created',
    statusHistory: [],
  });
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => label()),
    refundShippingLabel: jest.fn(async () => ({ refunded: true, status: 'submitted' })),
  };
});

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Cart = require('../models/Cart');
const Offer = require('../models/Offer');
const Promo = require('../models/Promo');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const { sellerReadyFields } = require('./support/sellerReady');
const { createShippingLabel } = require('../services/easypostService');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `r37_${Date.now()}`;

const US_ADDRESS = {
  fullName: 'R37 Buyer', street1: '37 Integrity Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550337',
};

const ids = { users: [], listings: [], promos: [] };
const mockIntents = [];

let seller;
let buyer;
let sellerToken;
let buyerToken;

const mkUser = async (label) => {
  const user = await User.create({
    ...sellerReadyFields({ shippingAddress: { ...US_ADDRESS, fullName: label } }),
    name: label,
    email: `r37_${label.replace(/\s+/g, '_')}_${RUN}@test.com`,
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

const seedActor = async (tag) => {
  seller = await mkUser(`R37 Seller ${tag}`);
  buyer = await mkUser(`R37 Buyer ${tag}`);
  sellerToken = jwt.sign({ id: seller._id }, JWT_SECRET, { expiresIn: '1d' });
  buyerToken = jwt.sign({ id: buyer._id }, JWT_SECRET, { expiresIn: '1d' });
};

const mkListing = async (title, price, extra = {}) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `${title} ${RUN}`,
    description: 'r37 integrity',
    price,
    currency: 'USD',
    category: 'Women',
    condition: 'New with tags',
    quantity: 5,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'US',
    weight: 0.5,
    ...extra,
  });
  ids.listings.push(listing._id);
  return listing;
};

const makePromo = async (body) => {
  const res = await request(app)
    .post('/api/promos')
    .set('Authorization', `Bearer ${sellerToken}`)
    .send(body);
  if (res.status !== 201) throw new Error(`promo create failed: ${res.status} ${JSON.stringify(res.body)}`);
  ids.promos.push(res.body._id);
  return res.body;
};

const addToCart = (listingId, quantity = 1) => request(app)
  .post('/api/cart/items')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({ listingId: String(listingId), quantity });

const createIntent = (items, { promoCode } = {}) => request(app)
  .post('/api/payments/create-intent')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({
    items,
    shippingAddress: US_ADDRESS,
    buyerCountry: 'US',
    ...(promoCode ? { promoCode } : {}),
  });

const confirmIntent = async (paymentIntentId) => {
  mockIntents.push(paymentIntentId);
  return request(app)
    .post('/api/payments/test-confirm')
    .set('Authorization', `Bearer ${buyerToken}`)
    .send({ paymentIntentId });
};

const checkoutCart = (paymentIntentId) => request(app)
  .post('/api/cart/checkout')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({ paymentIntentId, shippingAddress: US_ADDRESS });

const activeCart = () => Cart.findOne({ user: buyer._id, status: 'active' });

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterEach(() => {
  jest.restoreAllMocks();
  if (createShippingLabel.mockReset) createShippingLabel.mockReset();
  createShippingLabel.mockImplementation(async () => ({
    trackingNumber: 'EZR37000001',
    carrier: 'USPS',
    carrierCode: 'USPS',
    service: 'Ground Advantage',
    labelUrl: 'https://easypost.test/label.pdf',
    cost: 0,
    shipmentId: `shp_r37_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    status: 'label_created',
  }));
});

afterAll(async () => {
  for (const id of mockIntents) {
    if (global.__mockPaymentIntents) delete global.__mockPaymentIntents[id];
  }
  await Transaction.deleteMany({ buyer: { $in: ids.users } });
  await Payout.deleteMany({ seller: { $in: ids.users } });
  await Cart.deleteMany({ user: { $in: ids.users } });
  await Offer.deleteMany({ seller: { $in: ids.users } });
  await Promo.deleteMany({ _id: { $in: ids.promos } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('R37 cart checkout integrity', () => {
  test('R37.1 a stock race on the second line undoes the lines already sold', async () => {
    await seedActor('race');
    // Two DIFFERENT sellers: same-seller lines share one combined shipping
    // quote at authorization but are charged per label at checkout, which is a
    // separate concern from the stock race under test here.
    const sellerB = await mkUser('R37 Seller race B');
    const lineA = await mkListing('Race item A', 40);
    const lineB = await mkListing('Race item B', 30, { seller: sellerB._id });

    expect((await addToCart(lineA._id)).status).toBe(200);
    expect((await addToCart(lineB._id)).status).toBe(200);

    const ci = await createIntent([
      { listingId: String(lineA._id), quantity: 1 },
      { listingId: String(lineB._id), quantity: 1 },
    ]);
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    // Simulate the race: another checkout takes B's last unit between the
    // preflight gate and B's turn in the commit loop.
    const realCreate = Transaction.create.bind(Transaction);
    jest.spyOn(Transaction, 'create').mockImplementationOnce(async (...args) => {
      await Listing.updateOne({ _id: lineB._id }, { $set: { quantity: 0 } });
      return realCreate(...args);
    });

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(400);

    // Nothing from the aborted checkout may survive.
    expect(await Transaction.countDocuments({ buyer: buyer._id })).toBe(0);
    expect(await Payout.countDocuments({ seller: { $in: [seller._id, sellerB._id] } })).toBe(0);

    const sellerAfter = await User.findById(seller._id).lean();
    expect(sellerAfter.balance.pending).toBe(0);
    const sellerBAfter = await User.findById(sellerB._id).lean();
    expect(sellerBAfter.balance.pending).toBe(0);

    const aAfter = await Listing.findById(lineA._id).lean();
    expect(aAfter.quantity).toBe(5);
    expect(aAfter.quantitySold || 0).toBe(0);
    expect(aAfter.available).toBe(true);

    const cartAfter = await activeCart();
    expect(cartAfter).toBeTruthy();

    // The buyer's hold must be released, not left live on a purchase that
    // never happened (the harness records Stripe's 'canceled').
    expect(['cancelled', 'canceled']).toContain(
      global.__mockPaymentIntents[ci.body.paymentIntentId].status,
    );
  });

  test('R37.2 a failed checkout gives the promo use back', async () => {
    await seedActor('promorelease');
    const listing = await mkListing('Promo release item', 100);
    const promo = await makePromo({
      code: `R37PROMOREL${Date.now() % 1000000}`,
      discountType: 'fixed',
      discountValue: 10,
      usageLimit: 1,
      isActive: true,
    });

    expect((await addToCart(listing._id)).status).toBe(200);
    const ci = await createIntent([{ listingId: String(listing._id), quantity: 1 }], { promoCode: promo.code });
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    // The label purchase is the first step after the promo claim; make it fail.
    createShippingLabel.mockRejectedValueOnce(new Error('carrier unreachable'));

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(502);

    const after = await Promo.findById(promo._id).lean();
    expect(after.usageCount).toBe(0);
    expect((after.usedBy || []).map(String)).not.toContain(String(buyer._id));
  });

  test('R37.3 a successful cart checkout consumes the accepted offer exactly once', async () => {
    await seedActor('offerconsume');
    const listing = await mkListing('Offer consume item', 100);
    const offer = await Offer.create({
      listing: listing._id,
      buyer: buyer._id,
      seller: seller._id,
      amount: 60,
      status: 'accepted',
      acceptedPrice: 60,
      acceptedAt: new Date(),
      acceptedUntil: new Date(Date.now() + 24 * 3600 * 1000),
      acceptedBy: 'seller',
      currency: 'USD',
    });

    expect((await addToCart(listing._id)).status).toBe(200);
    const ci = await createIntent([{ listingId: String(listing._id), quantity: 1, negotiatedPrice: 60 }]);
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(200);

    const txn = await Transaction.findOne({ listing: listing._id }).lean();
    expect(txn.itemPrice).toBe(60);

    const consumed = await Offer.findById(offer._id).lean();
    expect(consumed.status).toBe('completed');
    expect(String(consumed.transaction)).toBe(String(txn._id));

    // The price is not reusable: a second authorization at the offer price is
    // refused because no accepted offer remains.
    expect((await addToCart(listing._id)).status).toBe(200);
    const second = await createIntent([{ listingId: String(listing._id), quantity: 1, negotiatedPrice: 60 }]);
    expect(second.status).toBe(400);
    expect(second.body.message).toMatch(/accepted offer/i);
  });

  test('R37.4 the boost ledger records exactly the fee the sale charged', async () => {
    await seedActor('boostledger');
    const listing = await mkListing('Boost ledger item', 100, {
      boost: { active: true, tier: 'elite', fee: 0, durationDays: 14, priorityScore: 3 },
    });
    const promo = await makePromo({
      code: `R37BOOST${Date.now() % 1000000}`,
      discountType: 'fixed',
      discountValue: 79,
      usageLimit: 5,
      isActive: true,
    });

    expect((await addToCart(listing._id)).status).toBe(200);
    const ci = await createIntent([{ listingId: String(listing._id), quantity: 1 }], { promoCode: promo.code });
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(200);

    const txn = await Transaction.findOne({ listing: listing._id }).lean();
    const after = await Listing.findById(listing._id).lean();
    expect(txn.paymentBreakdown.boostFee).toBeGreaterThan(0);
    expect(after.boost.feeLedger.owed).toBe(txn.paymentBreakdown.boostFee);
  });

  test('R37.5 an order-backed promo use is budgeted once per order, not once per buyer', async () => {
    await seedActor('promoperorder');
    const listing = await mkListing('Promo budget item', 50);
    const promo = await makePromo({
      code: `R37PERORDER${Date.now() % 1000000}`,
      discountType: 'fixed',
      discountValue: 5,
      usageLimit: 10,
      isActive: true,
    });

    expect((await addToCart(listing._id)).status).toBe(200);
    const first = await createIntent([{ listingId: String(listing._id), quantity: 1 }], { promoCode: promo.code });
    expect(first.status).toBe(200);
    expect((await confirmIntent(first.body.paymentIntentId)).status).toBe(200);
    expect((await checkoutCart(first.body.paymentIntentId)).status).toBe(200);
    expect((await Promo.findById(promo._id).lean()).usageCount).toBe(1);

    // A deployed (legacy) client also calls POST /promos/:id/use after the
    // order exists. That must not charge the campaign twice for one order.
    const legacy = await request(app)
      .post(`/api/promos/${promo._id}/use`)
      .set('Authorization', `Bearer ${buyerToken}`);
    expect([200, 400]).toContain(legacy.status);
    expect((await Promo.findById(promo._id).lean()).usageCount).toBe(1);

    // Budgeted by orders, not by buyer: the same buyer's second order spends
    // exactly one more use (R32.6 pins the same rule for the batch path).
    expect((await addToCart(listing._id)).status).toBe(200);
    const second = await createIntent([{ listingId: String(listing._id), quantity: 1 }], { promoCode: promo.code });
    expect(second.status).toBe(200);
    expect((await confirmIntent(second.body.paymentIntentId)).status).toBe(200);
    expect((await checkoutCart(second.body.paymentIntentId)).status).toBe(200);
    expect((await Promo.findById(promo._id).lean()).usageCount).toBe(2);
  });
});
