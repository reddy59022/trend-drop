/**
 * Cart mutations under concurrent requests.
 *
 * The bag is mutated from several places at once in real use: checkout calls
 * clearCart(), which fires one DELETE per line, and a double-tapped Add to Bag
 * sends two POSTs. Both routes used to read the cart document, mutate the
 * in-memory array and save() it back, so Mongoose's optimistic concurrency
 * rejected the loser with a VersionError — a 500 that left the bag
 * half-cleared (observed during a real checkout: one item stayed behind).
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Cart = require('../models/Cart');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const created = { users: [], listings: [] };

let buyer;
let token;
let slowFindOne;

// Force the overlap the browser produces: hold every cart document read open
// for a moment so two requests hold the SAME document version. The old
// read-modify-save path then loses one save to Mongoose's optimistic
// concurrency (VersionError → 500); an atomic $pull/$push never does.
const holdCartReads = () => {
  const realFindOne = Cart.findOne.bind(Cart);
  slowFindOne = jest.spyOn(Cart, 'findOne').mockImplementation((...args) => {
    const query = realFindOne(...args);
    return new Promise((resolve, reject) => {
      setTimeout(() => query.then(resolve, reject), 40);
    });
  });
};

afterEach(() => {
  if (slowFindOne) slowFindOne.mockRestore();
  slowFindOne = null;
});

const makeUser = async (label) => {
  const user = await User.create({
    name: label,
    email: `${label.toLowerCase()}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@example.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    role: 'user',
    country: 'US',
    currency: 'USD',
    shippingAddress: {
      fullName: label, street1: '1 Test St', city: 'Austin',
      state: 'TX', postalCode: '78701', country: 'US',
    },
  });
  created.users.push(user._id);
  return user;
};

const makeListing = async (seller, title) => {
  const listing = await Listing.create({
    title,
    description: 'cart concurrency',
    price: 25,
    category: 'Men',
    condition: 'Good',
    seller: seller._id,
    available: true,
    sold: false,
    status: 'active',
    quantity: 5,
    shipsFrom: 'US',
    currency: 'USD',
    weight: 1,
  });
  created.listings.push(listing._id);
  return listing;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  buyer = await makeUser('CartBuyer');
  token = jwt.sign({ id: buyer._id }, SECRET, { expiresIn: '1d' });
});

afterAll(async () => {
  await Cart.deleteMany({ user: { $in: created.users } });
  await Listing.deleteMany({ _id: { $in: created.listings } });
  await User.deleteMany({ _id: { $in: created.users } });
});

describe('cart mutations under concurrent requests', () => {
  test('two parallel removals both succeed and empty the bag', async () => {
    const seller = await makeUser('RemoveSeller');
    const first = await makeListing(seller, 'Concurrent removal A');
    const second = await makeListing(seller, 'Concurrent removal B');
    await Cart.deleteMany({ user: buyer._id });
    await Cart.create({
      user: buyer._id,
      status: 'active',
      items: [
        { listing: first._id, quantity: 1 },
        { listing: second._id, quantity: 1 },
      ],
    });

    // Exactly what clearCart() does: every line removed at the same time.
    holdCartReads();
    const [resA, resB] = await Promise.all([
      request(app).delete(`/api/cart/items/${first._id}`).set('Authorization', `Bearer ${token}`),
      request(app).delete(`/api/cart/items/${second._id}`).set('Authorization', `Bearer ${token}`),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const cart = await Cart.findOne({ user: buyer._id, status: 'active' });
    expect(cart.items).toHaveLength(0);
  });

  test('two parallel bag loads prune stale lines without a 500', async () => {
    const seller = await makeUser('StaleSeller');
    const live = await makeListing(seller, 'Live line');
    const stale = await makeListing(seller, 'Stale line');
    // The seller unpublished it after it went into the bag: the GET self-heals
    // by dropping the line, which used to replace the array and save().
    await Listing.updateOne({ _id: stale._id }, { $set: { available: false, status: 'draft' } });
    await Cart.deleteMany({ user: buyer._id });
    await Cart.create({
      user: buyer._id,
      status: 'active',
      items: [
        { listing: live._id, quantity: 1 },
        { listing: stale._id, quantity: 1 },
      ],
    });

    holdCartReads();
    const [resA, resB] = await Promise.all([
      request(app).get('/api/cart').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/cart').set('Authorization', `Bearer ${token}`),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const cart = await Cart.findOne({ user: buyer._id, status: 'active' });
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0].listing.toString()).toBe(live._id.toString());
  });

  test('two parallel adds of the same listing resolve to a single line', async () => {
    const seller = await makeUser('AddSeller');
    const listing = await makeListing(seller, 'Concurrent add');
    await Cart.deleteMany({ user: buyer._id });

    holdCartReads();
    const [resA, resB] = await Promise.all([
      request(app).post('/api/cart/items').set('Authorization', `Bearer ${token}`)
        .send({ listingId: String(listing._id), quantity: 1 }),
      request(app).post('/api/cart/items').set('Authorization', `Bearer ${token}`)
        .send({ listingId: String(listing._id), quantity: 2 }),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const cart = await Cart.findOne({ user: buyer._id, status: 'active' });
    expect(cart.items).toHaveLength(1);
    // Whichever request won the race, the line carries an accepted quantity —
    // never a duplicate line for the same listing.
    expect([1, 2]).toContain(cart.items[0].quantity);
  });
});
