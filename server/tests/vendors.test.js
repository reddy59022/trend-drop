const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Vendor = require('../models/Vendor');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';

let user;
let userToken;
let coVendor;
let seedBase;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  
  seedBase = `vendor_${Date.now()}_`;
  
  user = await User.create({
    name: 'Vendor User', email: `${seedBase}vendor@test.com`, password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    shippingAddress: { fullName: 'User', street1: '123 St', city: 'City', state: 'CA', postalCode: '90210', country: 'US' },
  });

  userToken = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });

  coVendor = await User.create({
    name: 'Co Vendor', email: `${seedBase}covendor@test.com`, password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    shippingAddress: { fullName: 'Co', street1: '456 St', city: 'City', state: 'CA', postalCode: '90210', country: 'US' },
  });
});

afterAll(async () => {
  if (user) await User.findByIdAndDelete(user._id);
  if (coVendor) await User.findByIdAndDelete(coVendor._id);
  await Vendor.deleteMany({});
  await Listing.deleteMany({ seller: user?._id });
  await mongoose.connection.close();
});

describe('v58.0 Multi-Vendor Marketplace', () => {
  test('v58.1 - Should require auth for vendors', async () => {
    const res = await request(app).get('/api/vendors');
    expect(res.status).toBe(401);
  });

  test('v58.2 - Should get vendor listings', async () => {
    const res = await request(app)
      .get('/api/vendors')
      .set('Authorization', `Bearer ${userToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  test('v58.3 - Should create vendor listing', async () => {
    const listing = await Listing.create({
      seller: user._id,
      title: 'Vendor Seed Listing',
      description: 'vendor e2e seed',
      price: 60,
      category: 'Men',
      condition: 'New with tags',
      quantity: 5,
      available: true,
      sold: false,
      status: 'active',
      shipsFrom: 'US',
      currency: 'USD',
      weight: 0.5,
    });
    const res = await request(app)
      .post('/api/vendors')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: listing._id.toString(), commission: 10 });
    expect(res.status).toBe(201);
    expect(res.body.sellers).toBeDefined();
    expect(res.body.sellers[0].commission).toBe(0);
  });

  test('v58.4 - Should update shared inventory', async () => {
    const invListing = await Listing.create({
      seller: user._id,
      title: 'Vendor Inventory Listing',
      description: 'vendor inventory seed',
      price: 40,
      category: 'Men',
      condition: 'New with tags',
      quantity: 5,
      available: true,
      sold: false,
      status: 'active',
      shipsFrom: 'US',
      currency: 'USD',
      weight: 0.5,
    });
    const vendor = await Vendor.create({
      listing: invListing._id,
      sellers: [{ seller: user._id, commission: 10, isPrimary: true }]
    });

    const res = await request(app)
      .put('/api/vendors/shared-inventory')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: invListing._id.toString(), quantity: 20 });
    expect(res.status).toBe(200);
  });

  test('v58.4b - Should reject a malformed listing id on shared inventory', async () => {
    const res = await request(app)
      .put('/api/vendors/shared-inventory')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: 'not-an-object-id', quantity: 5 });
    expect(res.status).toBe(400);
  });

  test('v58.5 - Should reject a fake or duplicate listing id', async () => {
    const fake = await request(app)
      .post('/api/vendors')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: 'listing-1', commission: 10 });
    expect(fake.status).toBe(400);

    const listing = await Listing.create({
      seller: user._id, title: 'Duplicate Vendor Listing', description: 'duplicate',
      price: 30, category: 'Men', condition: 'Good', quantity: 1,
      available: true, sold: false, status: 'active', shipsFrom: 'US', currency: 'USD',
    });
    const first = await request(app)
      .post('/api/vendors')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: listing._id.toString(), commission: 10 });
    expect(first.status).toBe(201);
    const duplicate = await request(app)
      .post('/api/vendors')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: listing._id.toString(), commission: 10 });
    expect(duplicate.status).toBe(400);
  });

  test('v58.5b - concurrent creates cannot open two vendor rows for one listing', async () => {
    const listing = await Listing.create({
      seller: user._id, title: 'Concurrent Vendor Listing', description: 'race',
      price: 30, category: 'Men', condition: 'Good', quantity: 1,
      available: true, sold: false, status: 'active', shipsFrom: 'US', currency: 'USD',
    });
    const [a, b] = await Promise.all([
      request(app).post('/api/vendors').set('Authorization', `Bearer ${userToken}`)
        .send({ listingId: listing._id.toString(), commission: 0 }),
      request(app).post('/api/vendors').set('Authorization', `Bearer ${userToken}`)
        .send({ listingId: listing._id.toString(), commission: 0 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 400]);
    expect(await Vendor.countDocuments({ listing: listing._id })).toBe(1);
  });

  test('v58.5c - concurrent invites cannot exceed the 100% commission cap', async () => {
    const listing = await Listing.create({
      seller: user._id, title: 'Concurrent Invite Listing', description: 'race',
      price: 30, category: 'Men', condition: 'Good', quantity: 1,
      available: true, sold: false, status: 'active', shipsFrom: 'US', currency: 'USD',
    });
    const created = await request(app)
      .post('/api/vendors')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: listing._id.toString(), commission: 0 });
    expect(created.status).toBe(201);
    const inviterA = await User.create({
      name: 'Invite Race A', email: `${seedBase}race-a@test.com`, password: 'password123',
      country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    });
    const inviterB = await User.create({
      name: 'Invite Race B', email: `${seedBase}race-b@test.com`, password: 'password123',
      country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    });

    const [a, b] = await Promise.all([
      request(app).post(`/api/vendors/${created.body._id}/invite`)
        .set('Authorization', `Bearer ${userToken}`)
        .send({ email: inviterA.email, commission: 60 }),
      request(app).post(`/api/vendors/${created.body._id}/invite`)
        .set('Authorization', `Bearer ${userToken}`)
        .send({ email: inviterB.email, commission: 60 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const vendor = await Vendor.findById(created.body._id);
    const total = vendor.sellers.filter((member) => !member.isPrimary)
      .reduce((sum, member) => sum + member.commission, 0);
    expect(total).toBeLessThanOrEqual(100);
    await User.deleteMany({ _id: { $in: [inviterA._id, inviterB._id] } });
  });

  test('v58.6 - Should invite a co-vendor by email and enforce the commission cap', async () => {
    const listing = await Listing.create({
      seller: user._id, title: 'Invite Vendor Listing', description: 'invite',
      price: 30, category: 'Men', condition: 'Good', quantity: 1,
      available: true, sold: false, status: 'active', shipsFrom: 'US', currency: 'USD',
    });
    const created = await request(app)
      .post('/api/vendors')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: listing._id.toString(), commission: 10 });
    expect(created.status).toBe(201);

    const invited = await request(app)
      .post(`/api/vendors/${created.body._id}/invite`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ email: coVendor.email, commission: 20 });
    expect(invited.status).toBe(200);
    expect(invited.body.sellers).toHaveLength(2);

    const duplicate = await request(app)
      .post(`/api/vendors/${created.body._id}/invite`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ email: coVendor.email, commission: 20 });
    expect(duplicate.status).toBe(400);

    const overCapListing = await Listing.create({
      seller: user._id, title: 'Cap Vendor Listing', description: 'cap',
      price: 30, category: 'Men', condition: 'Good', quantity: 1,
      available: true, sold: false, status: 'active', shipsFrom: 'US', currency: 'USD',
    });
    const overCap = await request(app)
      .post('/api/vendors')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: overCapListing._id.toString(), commission: 90 });
    expect(overCap.status).toBe(201);
    const capUser = await User.create({
      name: 'Cap Vendor', email: `${seedBase}capvendor@test.com`, password: 'password123',
      country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    });
    const coSeat = await request(app)
      .post(`/api/vendors/${overCap.body._id}/invite`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ email: coVendor.email, commission: 20 });
    expect(coSeat.status).toBe(200);
    const tooMuch = await request(app)
      .post(`/api/vendors/${overCap.body._id}/invite`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ email: capUser.email, commission: 90 });
    expect(tooMuch.status).toBe(400);
    await User.deleteOne({ _id: capUser._id });
  });

  test('v58.7 - primary can edit a co-vendor commission but a co-vendor cannot', async () => {
    const listing = await Listing.create({
      seller: user._id, title: 'Commission Edit Listing', description: 'edit',
      price: 30, category: 'Men', condition: 'Good', quantity: 1,
      available: true, sold: false, status: 'active', shipsFrom: 'US', currency: 'USD',
    });
    const created = await request(app).post('/api/vendors')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: listing._id.toString(), commission: 0 });
    const invited = await request(app).post(`/api/vendors/${created.body._id}/invite`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ email: coVendor.email, commission: 20 });
    expect(invited.status).toBe(200);

    const edited = await request(app)
      .put(`/api/vendors/${created.body._id}/members/${coVendor._id}`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ commission: 35 });
    expect(edited.status).toBe(200);
    const member = edited.body.sellers.find((row) => String(row.seller?._id || row.seller) === String(coVendor._id));
    expect(member.commission).toBe(35);

    const coToken = jwt.sign({ id: coVendor._id }, JWT_SECRET, { expiresIn: '30d' });
    const forbidden = await request(app)
      .put(`/api/vendors/${created.body._id}/members/${coVendor._id}`)
      .set('Authorization', `Bearer ${coToken}`)
      .send({ commission: 90 });
    expect(forbidden.status).toBe(403);

    const overCap = await request(app)
      .put(`/api/vendors/${created.body._id}/members/${coVendor._id}`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ commission: 101 });
    expect(overCap.status).toBe(400);
  });

  test('v58.8 - primary can remove a co-vendor and a co-vendor can leave', async () => {
    const listing = await Listing.create({
      seller: user._id, title: 'Remove Vendor Listing', description: 'remove',
      price: 30, category: 'Men', condition: 'Good', quantity: 1,
      available: true, sold: false, status: 'active', shipsFrom: 'US', currency: 'USD',
    });
    const created = await request(app).post('/api/vendors')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ listingId: listing._id.toString(), commission: 0 });
    await request(app).post(`/api/vendors/${created.body._id}/invite`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ email: coVendor.email, commission: 20 });

    const removed = await request(app)
      .delete(`/api/vendors/${created.body._id}/members/${coVendor._id}`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(removed.status).toBe(200);
    expect(removed.body.sellers).toHaveLength(1);
    expect(removed.body.sellers.some((row) => String(row.seller?._id || row.seller) === String(coVendor._id))).toBe(false);

    await request(app).post(`/api/vendors/${created.body._id}/invite`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ email: coVendor.email, commission: 20 });
    const coToken = jwt.sign({ id: coVendor._id }, JWT_SECRET, { expiresIn: '30d' });
    const left = await request(app)
      .delete(`/api/vendors/${created.body._id}/members/${coVendor._id}`)
      .set('Authorization', `Bearer ${coToken}`);
    expect(left.status).toBe(200);
    expect(left.body.sellers).toHaveLength(1);

    const primaryLeaves = await request(app)
      .delete(`/api/vendors/${created.body._id}/members/${user._id}`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(primaryLeaves.status).toBe(400);
  });
});