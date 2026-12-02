/**
 * TDD — the promo/bundle discount on a CART checkout must exist on the receipt.
 *
 * create-intent lowered the authorization by the discount (USD carts) and
 * capture applies it (non-USD carts), but `/api/cart/checkout` recorded
 * `subtotal`/`totalPaid` from the UNDISCOUNTED line totals and credited the
 * seller the full price. A seller-funded promo therefore paid the seller money
 * the platform never collected, and the buyer's receipt had no discount line at
 * all — only a total that quietly disagreed with the line items.
 *
 * These tests pin the receipt contract for both a dollar and a euro cart: the
 * discount is stored in the line's own currency, the subtotal/paid amount are
 * net of it, the platform fee is charged on the discounted amount, and the
 * seller is credited only what was charged. They also pin that a promo's use is
 * reserved at checkout, so a limited code cannot be spent twice by two carts.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Cart = require('../models/Cart');
const Promo = require('../models/Promo');
const Transaction = require('../models/Transaction');
const { sellerReadyFields } = require('./support/sellerReady');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `cartpromo_${Date.now()}`;
const round2 = (value) => Math.round(Number(value) * 100) / 100;

const US_ADDRESS = {
  fullName: 'Us Buyer', street1: '10 Receipt Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550111',
};

const DE_ADDRESS = {
  fullName: 'De Buyer', street1: 'Hauptstrasse 2', city: 'Berlin',
  state: 'BE', postalCode: '10115', country: 'DE', phone: '+4930123457',
};

const ids = { users: [], listings: [], promos: [] };
const mockIntents = [];

let seller;
let buyer;
let sellerToken;
let buyerToken;

const mkUser = async (label, country, currency, address) => {
  const user = await User.create({
    ...sellerReadyFields({ shippingAddress: { ...address, fullName: label } }),
    name: `Cart promo ${label}`,
    email: `cart_promo_${label}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country,
    currency,
    shippingAddress: { ...address, fullName: label },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });
  ids.users.push(user._id);
  return user;
};

const seedActor = async (tag, country = 'US', currency = 'USD', address = US_ADDRESS) => {
  seller = await mkUser(`Seller ${tag}`, country, currency, address);
  buyer = await mkUser(`Buyer ${tag}`, country, currency, address);
  sellerToken = jwt.sign({ id: seller._id }, JWT_SECRET, { expiresIn: '1d' });
  buyerToken = jwt.sign({ id: buyer._id }, JWT_SECRET, { expiresIn: '1d' });
};

const mkListing = async (title, price, currency, shipsFrom) => {
  const listing = await Listing.create({
    seller: seller._id, title: `${title} ${RUN}`, description: 'cart promo receipt',
    price, currency, category: 'Women', condition: 'New with tags', quantity: 5,
    available: true, sold: false, status: 'active', shipsFrom, weight: 0.5,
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

const createIntent = (listingId, { promoCode } = {}) => request(app)
  .post('/api/payments/create-intent')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({
    items: [{ listingId: String(listingId), quantity: 1 }],
    shippingAddress: seller.country === 'US' ? US_ADDRESS : DE_ADDRESS,
    buyerCountry: seller.country === 'US' ? 'US' : 'DE',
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
  .send({
    paymentIntentId,
    shippingAddress: buyer.country === 'US' ? US_ADDRESS : DE_ADDRESS,
  });

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  for (const id of mockIntents) {
    if (global.__mockPaymentIntents) delete global.__mockPaymentIntents[id];
  }
  await Transaction.deleteMany({ buyer: { $in: ids.users } });
  await Cart.deleteMany({ user: { $in: ids.users } });
  await Promo.deleteMany({ _id: { $in: ids.promos } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('cart checkout records the promo discount on the receipt', () => {
  test('a dollar cart stores the discount and credits only the discounted sale', async () => {
    await seedActor('usd');
    const listing = await mkListing('Dollar promo item', 100, 'USD', 'US');
    const promo = await makePromo({
      code: `CARTPROMOUSD${Date.now() % 1000000}`,
      discountType: 'fixed',
      discountValue: 10,
      usageLimit: 5,
      isActive: true,
    });

    expect((await addToCart(listing._id)).status).toBe(200);
    const ci = await createIntent(listing._id, { promoCode: promo.code });
    expect(ci.status).toBe(200);
    const authorized = Number(global.__mockPaymentIntents[ci.body.paymentIntentId].amount) / 100;
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(200);

    const txn = await Transaction.findOne({ listing: listing._id });
    expect(txn).toBeTruthy();
    const b = txn.paymentBreakdown;

    // The receipt shows both the listed price and the $10 discount line.
    expect(b.originalSubtotal).toBe(100);
    expect(b.discountAmount).toBe(10);
    expect(b.promoDiscount).toBe(10);
    expect(b.bundleDiscount).toBe(0);
    expect(b.discountCurrency).toBe('USD');
    expect(b.subtotal).toBe(90);
    expect(String(txn.promoId)).toBe(String(promo._id));
    expect(b.promoCode).toBe(promo.code);

    // What the buyer paid is the discounted line total — the same amount the
    // card was authorized for.
    expect(round2(b.totalPaid)).toBe(round2(authorized));
    expect(b.totalPaid).toBeLessThan(round2(b.shippingCost + b.buyerProtectionFee + 100));

    // The platform charges its fee on the discounted amount and the seller is
    // never credited the $10 the platform did not collect.
    expect(b.platformFee).toBe(round2(90 * (b.platformFeePercent / 100)));
    const sellerNet = round2(90 - b.platformFee - b.boostFee - b.sellerPostageSubsidy);
    expect(round2(b.sellerCredit)).toBe(sellerNet);
    expect(b.totalPaid - b.platformFee).toBeLessThan(b.totalPaid);

    // The limited use was actually consumed.
    const claimed = await Promo.findById(promo._id).lean();
    expect(claimed.usageCount).toBe(1);
  });

  test('a euro cart records the discount in euros, not dollars', async () => {
    await seedActor('eur', 'DE', 'EUR', DE_ADDRESS);
    const listing = await mkListing('Euro promo item', 100, 'EUR', 'DE');
    const promo = await makePromo({
      code: `CARTPROMOEUR${Date.now() % 1000000}`,
      discountType: 'fixed',
      discountValue: 20, // USD
      usageLimit: 5,
      isActive: true,
    });

    expect((await addToCart(listing._id)).status).toBe(200);
    const ci = await createIntent(listing._id, { promoCode: promo.code });
    expect(ci.status).toBe(200);
    expect(ci.body.promoDiscount).toBe(20);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(200);

    const txn = await Transaction.findOne({ listing: listing._id });
    const b = txn.paymentBreakdown;
    expect(txn.currency).toBe('EUR');
    // $20 at the platform rate is €18.40 — the euro receipt shows euros.
    expect(b.discountAmount).toBe(18.4);
    expect(b.promoDiscount).toBe(18.4);
    expect(b.discountCurrency).toBe('EUR');
    expect(b.originalSubtotal).toBe(100);
    expect(b.subtotal).toBe(81.6);
    expect(b.platformFee).toBe(round2(81.6 * (b.platformFeePercent / 100)));
    expect(round2(b.sellerCredit)).toBe(
      round2(81.6 - b.platformFee - b.boostFee - b.sellerPostageSubsidy),
    );
  });

  test('a cart without a promo keeps originalSubtotal equal to the subtotal', async () => {
    await seedActor('nopromo');
    const listing = await mkListing('Plain item', 40, 'USD', 'US');

    expect((await addToCart(listing._id)).status).toBe(200);
    const ci = await createIntent(listing._id);
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(200);

    const txn = await Transaction.findOne({ listing: listing._id });
    expect(txn.paymentBreakdown.discountAmount).toBe(0);
    expect(txn.paymentBreakdown.originalSubtotal).toBe(40);
    expect(txn.paymentBreakdown.subtotal).toBe(40);
    expect(txn.promoId).toBeNull();
  });

  test('a one-use promo cannot be spent by a second cart', async () => {
    await seedActor('limit');
    const listing = await mkListing('Limited promo item', 50, 'USD', 'US');
    const promo = await makePromo({
      code: `CARTPROMOONE${Date.now() % 1000000}`,
      discountType: 'fixed',
      discountValue: 5,
      usageLimit: 1,
      isActive: true,
    });

    expect((await addToCart(listing._id)).status).toBe(200);
    const first = await createIntent(listing._id, { promoCode: promo.code });
    expect(first.status).toBe(200);

    // Both intents exist before either checkout: create-intent's availability
    // check is advisory, so the reservation has to happen at checkout.
    const second = await createIntent(listing._id, { promoCode: promo.code });
    expect(second.status).toBe(200);

    expect((await confirmIntent(first.body.paymentIntentId)).status).toBe(200);
    expect((await checkoutCart(first.body.paymentIntentId)).status).toBe(200);

    // The first checkout emptied the cart; the second shopper's cart is built
    // and paid for independently, so only the promo claim can stop it.
    expect((await addToCart(listing._id)).status).toBe(200);
    expect((await confirmIntent(second.body.paymentIntentId)).status).toBe(200);
    const blocked = await checkoutCart(second.body.paymentIntentId);
    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toMatch(/usage limit/i);

    expect(await Transaction.countDocuments({ listing: listing._id })).toBe(1);
    const claimed = await Promo.findById(promo._id).lean();
    expect(claimed.usageCount).toBe(1);
  });
});
