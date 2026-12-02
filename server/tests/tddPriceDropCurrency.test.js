/**
 * The price-drop alert text was hardcoded to dollars: a EUR listing's
 * watchers were told "is now $80 (was $100)" while the listing page showed
 * €80. Buyers who convert prices in their head get the wrong number.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');

const secret = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `pdeur_${Date.now()}`;
const ids = { users: [], listings: [] };

const makeUser = async (name, email, currency) => {
  const user = await User.create({
    name, email, password: 'password123', emailVerified: true, authProvider: 'email',
    country: currency === 'EUR' ? 'DE' : 'US', currency,
  });
  ids.users.push(user._id);
  return user;
};

afterAll(async () => {
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  await mongoose.connection.close();
});

describe('price drop alerts in a non-USD listing', () => {
  test('the alert quotes the listing currency, never a dollar sign', async () => {
    const seller = await makeUser('EUR Seller', `eur_seller_${RUN}@test.com`, 'EUR');
    const liker = await makeUser('EUR Liker', `eur_liker_${RUN}@test.com`, 'EUR');
    const token = jwt.sign({ id: seller._id }, secret, { expiresIn: '1h' });

    const listing = await Listing.create({
      seller: seller._id,
      title: 'Wool coat',
      description: 'Warm',
      price: 100,
      currency: 'EUR',
      category: 'Men',
      condition: 'Good',
      available: true,
      sold: false,
      status: 'active',
      likes: [liker._id],
    });
    ids.listings.push(listing._id);

    const res = await request(app)
      .put(`/api/listings/${listing._id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ price: 80 });
    expect(res.status).toBe(200);

    const freshLiker = await User.findById(liker._id);
    const note = freshLiker.notifications.find((n) => n.type === 'priceDrop');
    expect(note).toBeDefined();
    expect(note.message).toContain('EUR 80');
    expect(note.message).toContain('EUR 100');
    expect(note.message).not.toContain('$80');
    expect(note.message).not.toContain('$100');
  });
});
