/**
 * The minimum-purchase rejection said "$200" for a EUR cart. Promo minimums
 * are compared against a raw sum of the seller's line prices, so the only
 * honest currency to quote is the one those lines share.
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

afterAll(async () => {
  await Promo.deleteMany({ _id: { $in: ids.promos } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

describe('promo minimum purchase message currency', () => {
  test('an all-EUR promo quotes its minimum in EUR, not dollars', async () => {
    const seller = await makeUser('Promo Seller', `promo_seller_${RUN}@test.com`, 'EUR', 'DE');
    const buyer = await makeUser('Promo Buyer', `promo_buyer_${RUN}@test.com`, 'EUR', 'DE');
    const token = jwt.sign({ id: buyer._id }, secret, { expiresIn: '1h' });

    const listing = await Listing.create({
      seller: seller._id,
      title: 'Linen shirt',
      description: 'Light',
      price: 100,
      currency: 'EUR',
      category: 'Men',
      condition: 'Good',
      available: true,
      sold: false,
      status: 'active',
      quantity: 1,
      shipsFrom: 'DE',
    });
    ids.listings.push(listing._id);

    const promo = await Promo.create({
      code: `EUR${RUN.slice(-6)}`,
      seller: seller._id,
      discountType: 'percentage',
      discountValue: 10,
      minPurchaseAmount: 200,
      isActive: true,
    });
    ids.promos.push(promo._id);

    const res = await request(app)
      .post('/api/promos/validate')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: promo.code, items: [{ listingId: String(listing._id), quantity: 1 }] });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('EUR 200');
    expect(res.body.message).not.toContain('$200');
  });
});
