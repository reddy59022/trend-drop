/**
 * R56 — a coupon belongs to exactly one seller, even in a combined order.
 *
 * The buyer checks out one cart that can hold several sellers' items, but a
 * promo code is issued by one seller and may only discount that seller's lines.
 * The checkout service already scoped the discount base, but code lookups were
 * not seller-aware: the same code could exist for two sellers (the index is
 * per-seller), and whichever row the database returned first decided the
 * discount. Creation now binds a code to one seller platform-wide, and legacy
 * duplicates are resolved against the cart or refused as ambiguous.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Promo = require('../models/Promo');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const tokenFor = (id) => jwt.sign({ id }, SECRET, { expiresIn: '30d' });
const SHIPPING = {
  fullName: 'Coupon Buyer', street1: '1 Promo Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550123',
};

const mkUser = (name, email) => User.create({
  name, email, password: 'password123', emailVerified: true, country: 'US',
  currency: 'USD', authProvider: 'email',
  shippingAddress: { ...SHIPPING, fullName: name },
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

const mkListing = (seller, title) => Listing.create({
  seller: seller._id, title, description: 'coupon scope test', price: 100,
  category: 'Men', condition: 'New with tags', quantity: 5, available: true,
  sold: false, status: 'active', shipsFrom: 'US', currency: 'USD', weight: 1,
});

let sellerA;
let sellerB;
let buyer;
let buyerToken;
let listingA;
let listingB;
let extraListings = [];
let promoA;

const validate = (code, items) => request(app).post('/api/promos/validate')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({ code, items });

const cart = () => [
  { listingId: String(listingA._id), quantity: 1 },
  { listingId: String(listingB._id), quantity: 1 },
];

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  sellerA = await mkUser('Coupon Seller A', `coupon_a_${stamp}@test.com`);
  sellerB = await mkUser('Coupon Seller B', `coupon_b_${stamp}@test.com`);
  buyer = await mkUser('Coupon Buyer', `coupon_buyer_${stamp}@test.com`);
  buyerToken = tokenFor(buyer._id);
  listingA = await mkListing(sellerA, `Coupon item A ${stamp}`);
  listingB = await mkListing(sellerB, `Coupon item B ${stamp}`);
});

afterAll(async () => {
  const buyerIds = [buyer?._id].filter(Boolean);
  const sellerIds = [sellerA?._id, sellerB?._id].filter(Boolean);
  await Order.deleteMany({ buyer: { $in: buyerIds } });
  await Transaction.deleteMany({ buyer: { $in: buyerIds } });
  await Promo.deleteMany({ seller: { $in: sellerIds } });
  await Listing.deleteMany({
    _id: { $in: [listingA?._id, listingB?._id, ...extraListings].filter(Boolean) },
  });
  await User.deleteMany({ _id: { $in: [...sellerIds, ...buyerIds] } });
});

describe('R56 — coupon ownership in a multi-seller cart', () => {
  test('R56.1 a code is platform-unique: another seller cannot recreate it', async () => {
    const created = await request(app).post('/api/promos')
      .set('Authorization', `Bearer ${tokenFor(sellerA._id)}`)
      .send({ code: 'R56SAVE', discountType: 'percentage', discountValue: 10 });
    expect(created.status).toBe(201);
    expect(String(created.body.seller)).toBe(String(sellerA._id));
    promoA = created.body;

    const stolen = await request(app).post('/api/promos')
      .set('Authorization', `Bearer ${tokenFor(sellerB._id)}`)
      .send({ code: 'R56SAVE', discountType: 'percentage', discountValue: 50 });
    expect(stolen.status).toBe(400);
    expect(stolen.body.message).toMatch(/already exists/i);
  });

  test('R56.2 validation only counts the owner\'s lines', async () => {
    const mixed = await validate('R56SAVE', [
      { listingId: String(listingA._id), price: 100, quantity: 1 },
      { listingId: String(listingB._id), price: 100, quantity: 1 },
    ]);
    expect(mixed.status).toBe(200);
    expect(mixed.body.promo.discountAmount).toBe(10);
    expect(mixed.body.promo.eligibleTotal).toBe(100);

    const foreignOnly = await validate('R56SAVE', [
      { listingId: String(listingB._id), price: 100, quantity: 1 },
    ]);
    expect(foreignOnly.status).toBe(400);
    expect(foreignOnly.body.message).toMatch(/does not apply/i);

    // A minimum spend is the owner's minimum: another seller's $100 must not
    // unlock a $150 threshold for seller A.
    const minPromo = await request(app).post('/api/promos')
      .set('Authorization', `Bearer ${tokenFor(sellerA._id)}`)
      .send({
        code: 'R56MIN', discountType: 'fixed', discountValue: 5,
        minPurchaseAmount: 150,
      });
    expect(minPromo.status).toBe(201);
    const belowMin = await validate('R56MIN', [
      { listingId: String(listingA._id), price: 100, quantity: 1 },
      { listingId: String(listingB._id), price: 100, quantity: 1 },
    ]);
    expect(belowMin.status).toBe(400);
    expect(belowMin.body.message).toMatch(/Minimum purchase/i);
  });

  test('R56.3 checkout discounts only the owner\'s transaction', async () => {
    const intent = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        items: cart(), shippingAddress: SHIPPING, buyerCountry: 'US',
        promoCode: 'R56SAVE',
      });
    expect(intent.status).toBe(200);
    expect(intent.body.promoDiscount).toBe(10);
    expect(intent.body.appliedPromo.code).toBe('R56SAVE');

    const confirmedPayment = await request(app).post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ paymentIntentId: intent.body.paymentIntentId });
    expect(confirmedPayment.status).toBe(200);

    const confirm = await request(app).post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        paymentIntentId: intent.body.paymentIntentId,
        items: cart(), shippingAddress: SHIPPING,
      });
    expect(confirm.status).toBe(201);

    const txnA = await Transaction.findOne({ buyer: buyer._id, listing: listingA._id }).lean();
    const txnB = await Transaction.findOne({ buyer: buyer._id, listing: listingB._id }).lean();
    expect(txnA.paymentBreakdown.promoDiscount).toBe(10);
    expect(String(txnA.promoId)).toBe(String(promoA._id));
    expect(txnA.paymentBreakdown.promoCode).toBe('R56SAVE');
    expect(txnA.paymentBreakdown.discountAmount).toBe(10);

    // Seller B's item carries no discount at all: not the amount, not the
    // identity, and its seller earnings are $10 higher than A's identical item.
    expect(txnB.paymentBreakdown.promoDiscount || 0).toBe(0);
    expect(txnB.paymentBreakdown.discountAmount || 0).toBe(0);
    expect(txnB.paymentBreakdown.promoCode || '').toBe('');
    expect(txnB.promoId).toBeNull();
    // Commission is charged on the discounted sale: A earns $10 less item
    // revenue but pays $0.80 less commission, so B's payout is $9.20 higher.
    expect(
      Math.round((txnB.paymentBreakdown.sellerEarnings - txnA.paymentBreakdown.sellerEarnings) * 100) / 100,
    ).toBe(9.2);
  });

  test('R56.4 legacy duplicate codes resolve to the cart owner, or refuse if ambiguous', async () => {
    // Bypass the API to model rows written before codes were platform-unique.
    await Promo.create([
      {
        code: 'R56DUP', seller: sellerA._id, discountType: 'percentage',
        discountValue: 10, isActive: true,
      },
      {
        code: 'R56DUP', seller: sellerB._id, discountType: 'percentage',
        discountValue: 20, isActive: true,
      },
    ]);
    // Fresh stock: the checkout above consumed the first pair.
    const listingA2 = await mkListing(sellerA, `Coupon duplicate A ${Date.now()}`);
    const listingB2 = await mkListing(sellerB, `Coupon duplicate B ${Date.now()}`);
    extraListings.push(listingA2._id, listingB2._id);
    const duplicateCart = () => [
      { listingId: String(listingA2._id), quantity: 1 },
      { listingId: String(listingB2._id), quantity: 1 },
    ];

    const onlyB = await validate('R56DUP', [
      { listingId: String(listingB2._id), price: 100, quantity: 1 },
    ]);
    expect(onlyB.status).toBe(200);
    expect(onlyB.body.promo.discountAmount).toBe(20);

    const onlyA = await validate('R56DUP', [
      { listingId: String(listingA2._id), price: 100, quantity: 1 },
    ]);
    expect(onlyA.status).toBe(200);
    expect(onlyA.body.promo.discountAmount).toBe(10);

    const ambiguous = await validate('R56DUP', [
      { listingId: String(listingA2._id), price: 100, quantity: 1 },
      { listingId: String(listingB2._id), price: 100, quantity: 1 },
    ]);
    expect(ambiguous.status).toBe(409);

    const intent = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        items: duplicateCart(), shippingAddress: SHIPPING, buyerCountry: 'US',
        promoCode: 'R56DUP',
      });
    expect(intent.status).toBe(409);
    expect(intent.body.message).toMatch(/more than one seller/i);
  });
});
