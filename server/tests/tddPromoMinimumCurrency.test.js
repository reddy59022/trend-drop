/**
 * A promo's minimum purchase amount is authored in USD (the seller dashboard
 * shows it as "$X" and fixed discounts are subtracted from a USD charge). The
 * comparison added raw line amounts whatever their currency, so a EUR 100 item
 * counted as "100" toward a $200 minimum instead of $108.70. Every line is now
 * converted to USD before it is counted.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Promo = require('../models/Promo');

const secret = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `promoeur_${Date.now()}`;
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
    seller: seller._id, title: `Promo ${RUN}`, description: 'x', price, currency,
    category: 'Men', condition: 'Good', available: true, sold: false, status: 'active',
    quantity: 10, shipsFrom: 'DE',
  });
  ids.listings.push(listing._id);
  return listing;
};

afterAll(async () => {
  await Promo.deleteMany({ _id: { $in: ids.promos } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

describe('promo minimum purchase is compared in USD', () => {
  let seller; let buyer; let token; let promo;

  beforeAll(async () => {
    seller = await makeUser('Promo Seller', `promo_seller_${RUN}@test.com`, 'EUR', 'DE');
    buyer = await makeUser('Promo Buyer', `promo_buyer_${RUN}@test.com`, 'EUR', 'DE');
    token = jwt.sign({ id: buyer._id }, secret, { expiresIn: '1h' });

    promo = await Promo.create({
      code: `EUR${RUN.slice(-6)}`,
      seller: seller._id,
      discountType: 'percentage',
      discountValue: 10,
      minPurchaseAmount: 200,
      isActive: true,
    });
    ids.promos.push(promo._id);
  });

  test('a EUR cart worth enough dollars clears the minimum', async () => {
    // 184 EUR at 0.92 = 200 USD exactly.
    const listing = await makeListing(seller, 184, 'EUR');

    const res = await request(app)
      .post('/api/promos/validate')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: promo.code, items: [{ listingId: String(listing._id), quantity: 1 }] });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
  });

  test('a EUR cart that is short in dollars is rejected and quotes the USD minimum', async () => {
    const listing = await makeListing(seller, 100, 'EUR'); // 108.70 USD

    const res = await request(app)
      .post('/api/promos/validate')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: promo.code, items: [{ listingId: String(listing._id), quantity: 1 }] });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('USD 200');
    expect(res.body.message).not.toContain('$200');
  });
});
