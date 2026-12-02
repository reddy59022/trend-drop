/**
 * Promo values are authored in USD (the seller dashboard shows "$X" and fixed
 * discounts are subtracted from a USD charge), but the discount was calculated
 * on a raw sum of line prices. A 10% code on a €100 (=$108.70) cart therefore
 * gave $10 instead of $10.87, and a fixed $10 code was reported without saying
 * which currency it is in.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Promo = require('../models/Promo');

const secret = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `promodisc_${Date.now()}`;
const ids = { users: [], listings: [], promos: [] };

const makeUser = async (name, email, currency, country) => {
  const user = await User.create({
    name, email, password: 'password123', emailVerified: true, authProvider: 'email',
    country, currency,
  });
  ids.users.push(user._id);
  return user;
};

const makeListing = async (seller, price, currency) => {
  const listing = await Listing.create({
    seller: seller._id, title: `Discount ${RUN}`, description: 'x', price, currency,
    category: 'Men', condition: 'Good', available: true, sold: false, status: 'active',
    quantity: 10, shipsFrom: 'DE',
  });
  ids.listings.push(listing._id);
  return listing;
};

let seller; let buyer; let token;

beforeAll(async () => {
  seller = await makeUser('Discount Seller', `disc_seller_${RUN}@test.com`, 'EUR', 'DE');
  buyer = await makeUser('Discount Buyer', `disc_buyer_${RUN}@test.com`, 'EUR', 'DE');
  token = jwt.sign({ id: buyer._id }, secret, { expiresIn: '1h' });
});

afterAll(async () => {
  await Promo.deleteMany({ _id: { $in: ids.promos } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

const makePromo = async (discountType, discountValue, minPurchaseAmount = 0) => {
  const promo = await Promo.create({
    code: `D${Date.now().toString().slice(-6)}${Math.random().toString(36).slice(2, 4)}`.toUpperCase(),
    seller: seller._id,
    discountType,
    discountValue,
    minPurchaseAmount,
    isActive: true,
  });
  ids.promos.push(promo._id);
  return promo;
};

const validate = (promo, listing) =>
  request(app)
    .post('/api/promos/validate')
    .set('Authorization', `Bearer ${token}`)
    .send({ code: promo.code, items: [{ listingId: String(listing._id), quantity: 1 }] });

describe('promo discounts are calculated in USD', () => {
  test('a 10% code on a €100 item discounts 10% of $108.70', async () => {
    const promo = await makePromo('percentage', 10);
    const listing = await makeListing(seller, 100, 'EUR');

    const res = await validate(promo, listing);

    expect(res.status).toBe(200);
    expect(res.body.promo.discountAmount).toBeCloseTo(10.87, 2);
    expect(res.body.promo.discountCurrency).toBe('USD');
    expect(res.body.promo.eligibleTotal).toBeCloseTo(108.7, 2);
  });

  test('a fixed $10 code caps at the USD value of the cart', async () => {
    const promo = await makePromo('fixed', 10);
    const listing = await makeListing(seller, 5, 'EUR'); // $5.43

    const res = await validate(promo, listing);

    expect(res.status).toBe(200);
    expect(res.body.promo.discountAmount).toBeCloseTo(5.43, 2);
    expect(res.body.promo.discountCurrency).toBe('USD');
  });
});
