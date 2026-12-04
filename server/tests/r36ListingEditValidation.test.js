/**
 * R36 — PUT /api/listings/:id accepted values that corrupt money and catalog
 * state, and returned 500 for others.
 *
 * Proven defects (server/routes/listings.js):
 *   shippingUpdate.shippingCost = Number(shippingCost);   // no finite/min check
 *   if (status) updateData.status = status;               // no whitelist
 *   if (weight) updateData.weight = Number(weight);        // no finite check
 * and the update runs through findByIdAndUpdate with no validators, so:
 *   {shippingCost:"-50"}     -> 200, buyer checkout shipping line goes -50
 *   {shippingCost:"Infinity"}-> 200, every downstream total becomes Infinity
 *   {shippingCost:"abc"}     -> 500 CastError instead of 400
 *   {weight:"abc"}           -> 500 CastError instead of 400
 *   {status:"sold"}          -> 200, a sold-but-never-purchased listing
 *   {status:"banana"}        -> 200, row hidden from every status:'active' query
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../server.js');
const User = require('../models/User');
const Listing = require('../models/Listing');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const EMAIL = 'r36_edit_seller@test.com';

let seller;
let token;
let listing;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  seller = await User.create({
    ...sellerReadyFields(),
    name: 'R36 Edit Seller',
    email: EMAIL,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
  token = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '30d' });

  listing = await Listing.create({
    seller: seller._id,
    title: 'R36 Editable Listing',
    description: 'r36',
    price: 50,
    currency: 'USD',
    images: ['https://test.image.url/r36.jpg'],
    category: 'Women',
    condition: 'Good',
    weight: 1,
    weightUnit: 'kg',
    shipsFrom: 'US',
    shipping: { domestic: true, international: false, freeShipping: false, shippingCost: 3.99 },
    quantity: 2,
    status: 'active',
    available: true,
  });
});

afterAll(async () => {
  await Listing.deleteMany({ seller: seller._id });
  await User.deleteMany({ email: EMAIL });
});

const edit = (body) => request(app)
  .put(`/api/listings/${listing._id}`)
  .set('Authorization', `Bearer ${token}`)
  .send(body);

describe('R36 listing edit input validation', () => {
  test.each([
    ['negative shipping cost', { shippingCost: '-50' }],
    ['infinite shipping cost', { shippingCost: 'Infinity' }],
    ['non-numeric shipping cost', { shippingCost: 'abc' }],
    ['NaN shipping cost', { shippingCost: 'NaN' }],
    ['negative weight', { weight: -1 }],
    ['non-numeric weight', { weight: 'abc' }],
    ['zero weight', { weight: 0 }],
  ])('R36.5 rejects a %s with 400', async (_label, body) => {
    const res = await edit(body);
    expect(res.status).toBe(400);

    const fresh = await Listing.findById(listing._id).lean();
    expect(fresh.shipping.shippingCost).toBe(3.99);
    expect(Number.isFinite(fresh.shipping.shippingCost)).toBe(true);
    expect(fresh.weight).toBe(1);
  });

  test.each([
    ['sold', 'sold'],
    ['an unknown status', 'banana'],
    ['deleted', 'deleted'],
  ])('R36.6 rejects setting status to %s', async (_label, status) => {
    const res = await edit({ status });
    expect(res.status).toBe(400);

    const fresh = await Listing.findById(listing._id).lean();
    expect(fresh.status).toBe('active');
  });

  test('R36.7 still accepts a valid shipping cost, weight and draft status', async () => {
    const res = await edit({ shippingCost: 4.5, weight: 1.5, status: 'draft' });
    expect(res.status).toBe(200);

    const fresh = await Listing.findById(listing._id).lean();
    expect(fresh.shipping.shippingCost).toBe(4.5);
    expect(fresh.weight).toBe(1.5);
    expect(fresh.status).toBe('draft');

    // Restore for any later test in this file.
    await Listing.updateOne({ _id: listing._id }, { $set: { status: 'active', available: true } });
  });

  test('R36.8 accepts a zero shipping cost (free shipping) and an active status', async () => {
    const res = await edit({ shippingCost: 0, status: 'active' });
    expect(res.status).toBe(200);
    const fresh = await Listing.findById(listing._id).lean();
    expect(fresh.shipping.shippingCost).toBe(0);
    expect(fresh.status).toBe('active');
  });
});
