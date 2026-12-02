/**
 * TDD — an accepted offer combined with a promo on a NON-USD cart.
 *
 * create-intent only subtracts the promo/bundle discount from the authorization
 * when the whole cart is priced in USD (a listing-currency discount cannot be
 * taken off a USD hold); a non-USD cart authorizes the full plan and the
 * discount is applied at capture. `/api/cart/checkout` derived its "list vs
 * offer" price basis by comparing the authorized amount with list − discount and
 * offer − discount, i.e. it assumed the discount HAD been taken off the hold.
 *
 * With an offer and a promo on a euro cart, a €99 offer against a €100 listing
 * with a $20 promo authorizes €99 (full). €99 is above €100 − $20 = ~€81.60, so
 * the basis fell back to LIST: the transaction recorded €100, the seller was
 * credited for €100, and the buyer paid for €99.
 *
 * RED before the fix: the recorded itemPrice is 100, not the accepted 99.
 */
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
const { sellerReadyFields } = require('./support/sellerReady');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `cartofferpromo_${Date.now()}`;

const DE_ADDRESS = {
  fullName: 'De Buyer', street1: 'Hauptstrasse 1', city: 'Berlin',
  state: 'BE', postalCode: '10115', country: 'DE', phone: '+4930123456',
};

const US_ADDRESS = {
  fullName: 'Us Buyer', street1: '10 Parity Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550100',
};

const ids = { users: [], listings: [], promos: [] };
const mockIntents = [];

let seller;
let buyer;
let sellerToken;
let buyerToken;

const mkUser = async (label, country, currency, address = DE_ADDRESS) => {
  const user = await User.create({
    ...sellerReadyFields({ shippingAddress: { ...address, fullName: label } }),
    name: `Cart offer promo ${label}`,
    email: `cart_offer_promo_${label}_${RUN}@test.com`,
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

const seedActor = async (tag) => {
  seller = await mkUser(`Seller ${tag}`, 'DE', 'EUR');
  buyer = await mkUser(`Buyer ${tag}`, 'DE', 'EUR');
  sellerToken = jwt.sign({ id: seller._id }, JWT_SECRET, { expiresIn: '1d' });
  buyerToken = jwt.sign({ id: buyer._id }, JWT_SECRET, { expiresIn: '1d' });
};

const mkListing = async (title, price, currency, shipsFrom = 'DE') => {
  const listing = await Listing.create({
    seller: seller._id, title: `${title} ${RUN}`, description: 'offer promo currency',
    price, currency, category: 'Women', condition: 'New with tags', quantity: 5,
    available: true, sold: false, status: 'active', shipsFrom, weight: 0.5,
  });
  ids.listings.push(listing._id);
  return listing;
};

const acceptOffer = async (listing, price) => {
  const offer = await Offer.create({
    listing: listing._id, buyer: buyer._id, seller: seller._id,
    amount: price, status: 'accepted', acceptedPrice: price,
    acceptedAt: new Date(), acceptedUntil: new Date(Date.now() + 24 * 3600 * 1000),
    acceptedBy: 'seller', currency: listing.currency,
  });
  return offer;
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

const createIntent = (listingId, { negotiatedPrice, promoCode } = {}) => request(app)
  .post('/api/payments/create-intent')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({
    items: [{
      listingId: String(listingId),
      quantity: 1,
      ...(negotiatedPrice != null ? { negotiatedPrice } : {}),
    }],
    shippingAddress: seller?.country === 'US' ? US_ADDRESS : DE_ADDRESS,
    buyerCountry: seller?.country === 'US' ? 'US' : 'DE',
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
    shippingAddress: buyer?.country === 'US' ? US_ADDRESS : DE_ADDRESS,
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
  await Offer.deleteMany({ seller: { $in: ids.users } });
  await Promo.deleteMany({ _id: { $in: ids.promos } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('accepted offer + promo on a non-USD cart', () => {
  test('a euro offer of €99 with a $20 promo still records the offer price', async () => {
    await seedActor('eurpluspromo');
    const listing = await mkListing('Euro offer item', 100, 'EUR');
    await acceptOffer(listing, 99);
    const promo = await makePromo({
      code: `EURPROMO${Date.now() % 1000000}`,
      discountType: 'fixed',
      discountValue: 20,
      usageLimit: 5,
      isActive: true,
    });

    expect((await addToCart(listing._id)).status).toBe(200);

    const ci = await createIntent(listing._id, { negotiatedPrice: 99, promoCode: promo.code });
    expect(ci.status).toBe(200);
    expect(ci.body.promoDiscount).toBe(20); // $20 of a €100 (=$108.70) sale
    const authorized = Number(global.__mockPaymentIntents[ci.body.paymentIntentId].amount) / 100;

    // A non-USD cart keeps the full plan authorized; capture applies the promo.
    expect(authorized).toBeGreaterThan(99 / 0.92); // ~€108.70 line, no $20 off

    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(200);

    const txn = await Transaction.findOne({ listing: listing._id });
    expect(txn).toBeTruthy();
    expect(txn.currency).toBe('EUR');
    // THE ASSERTION: the recorded sale is the accepted €99, not the €100 list
    // price that the promo-discounted comparison picked.
    expect(txn.itemPrice).toBe(99);
  });

  test('a deeply discounted euro offer with a percentage promo also records the offer', async () => {
    await seedActor('eurdeeppromo');
    const listing = await mkListing('Euro deep offer item', 200, 'EUR');
    await acceptOffer(listing, 120);
    const promo = await makePromo({
      code: `EURPCT${Date.now() % 1000000}`,
      discountType: 'percentage',
      discountValue: 10,
      usageLimit: 5,
      isActive: true,
    });

    expect((await addToCart(listing._id)).status).toBe(200);
    const ci = await createIntent(listing._id, { negotiatedPrice: 120, promoCode: promo.code });
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(200);

    const txn = await Transaction.findOne({ listing: listing._id });
    expect(txn.itemPrice).toBe(120);
    expect(txn.currency).toBe('EUR');
  });

  test('a USD cart with an offer and a promo keeps the offer price', async () => {
    // A self-consistent USD cart: US seller, US buyer, US ship-from.
    seller = await mkUser('Seller usd', 'US', 'USD', US_ADDRESS);
    buyer = await mkUser('Buyer usd', 'US', 'USD', US_ADDRESS);
    sellerToken = jwt.sign({ id: seller._id }, JWT_SECRET, { expiresIn: '1d' });
    buyerToken = jwt.sign({ id: buyer._id }, JWT_SECRET, { expiresIn: '1d' });
    const listing = await mkListing('Dollar offer item', 100, 'USD', 'US');
    await acceptOffer(listing, 60);
    const promo = await makePromo({
      code: `USDPROMO${Date.now() % 1000000}`,
      discountType: 'fixed',
      discountValue: 10,
      usageLimit: 5,
      isActive: true,
    });

    expect((await addToCart(listing._id)).status).toBe(200);
    const ci = await createIntent(listing._id, { negotiatedPrice: 60, promoCode: promo.code });
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(200);

    const txn = await Transaction.findOne({ listing: listing._id });
    expect(txn.itemPrice).toBe(60);
    expect(txn.currency).toBe('USD');
  });
});
