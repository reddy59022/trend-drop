const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Vendor = require('../models/Vendor');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const { resolveVendorSplit } = require('../services/vendorPayouts');
const { releaseSellerSettlement } = require('../utils/settlement');

const RUN = `vp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
let primary;
let coVendor;
let listing;
let buyer;

const mkUser = (name) => User.create({
  name,
  email: `${name.toLowerCase().replace(/\s+/g, '_')}_${RUN}@test.com`,
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
  shippingAddress: {
    fullName: name,
    street1: '9 Seller Rd',
    city: 'Austin',
    state: 'TX',
    postalCode: '78702',
    country: 'US',
    phone: '+15125550101',
  },
  onboarding: {
    completed: true,
    currentStep: 5,
    completedAt: new Date(),
    steps: { address: { completed: true }, shipping: { completed: true }, payout: { completed: true }, identity: { completed: true }, firstListing: { completed: true } },
  },
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  stats: { totalSales: 5, totalPurchases: 0, strikes: 0 },
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  primary = await mkUser('Vendor Primary');
  coVendor = await mkUser('Vendor Co');
  buyer = await mkUser('Vendor Buyer');
  listing = await Listing.create({
    seller: primary._id,
    title: `Vendor Split Item ${RUN}`,
    description: 'd',
    price: 100,
    category: 'Men',
    condition: 'New with tags',
    available: true,
    sold: false,
    quantity: 5,
    shipsFrom: 'US',
    currency: 'USD',
  });
  await Vendor.create({
    listing: listing._id,
    sellers: [
      { seller: primary._id, commission: 10, isPrimary: true },
      { seller: coVendor._id, commission: 20, isPrimary: false },
    ],
  });
});

afterAll(async () => {
  await Transaction.deleteMany({ listing: listing._id });
  await Payout.deleteMany({ listing: listing._id });
  await Vendor.deleteOne({ listing: listing._id });
  await Listing.deleteOne({ _id: listing._id });
  await User.deleteMany({ _id: { $in: [primary._id, coVendor._id, buyer._id] } });
});

test('a co-vendor commission is a real share of seller earnings, primary keeps the remainder', async () => {
  const split = await resolveVendorSplit(listing._id, 100);
  expect(split.primary.amount).toBe(80);
  expect(split.vendorShareAmount).toBe(20);
  expect(split.vendors).toEqual([
    expect.objectContaining({ seller: String(coVendor._id), amount: 20, commissionPercent: 20 }),
  ]);
});

test('settlement releases each vendor share and records the split on the payout', async () => {
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: primary._id,
    itemPrice: 100,
    currency: 'USD',
    paymentBreakdown: {
      subtotal: 100,
      shippingCost: 0,
      buyerProtectionFee: 5,
      buyerProtectionPercent: 5,
      tax: 0,
      totalPaid: 105,
      platformFee: 8,
      platformFeePercent: 8,
      sellerEarnings: 92,
      sellerCredit: 92,
    },
    vendorSplits: [
      { seller: primary._id, amount: 73.6, commissionPercent: 0, isPrimary: true },
      { seller: coVendor._id, amount: 18.4, commissionPercent: 20, isPrimary: false },
    ],
    status: 'completed',
  });

  await User.updateOne({ _id: primary._id }, { $set: { 'balance.pending': 73.6 } });
  await User.updateOne({ _id: coVendor._id }, { $set: { 'balance.pending': 18.4 } });

  const result = await releaseSellerSettlement(txn);
  expect(result.paid).toBe(true);

  const freshPrimary = await User.findById(primary._id).lean();
  const freshCo = await User.findById(coVendor._id).lean();
  expect(freshPrimary.balance.available).toBeCloseTo(66.24, 2);
  expect(freshCo.balance.available).toBeCloseTo(16.56, 2);
  expect(freshPrimary.balance.pending).toBeCloseTo(0, 2);
  expect(freshCo.balance.pending).toBeCloseTo(0, 2);

  const payout = await Payout.findOne({ transaction: txn._id });
  expect(payout).toBeTruthy();
  expect(payout.seller.toString()).toBe(primary._id.toString());
  expect(payout.payoutAmount).toBeCloseTo(73.6, 2);
  expect(payout.vendorShareAmount).toBeCloseTo(18.4, 2);
  expect(payout.vendorSplits).toEqual([
    expect.objectContaining({ seller: coVendor._id, amount: 18.4, status: 'completed' }),
  ]);
});

test('a co-vendor sees their own payout history and earnings on the dashboard', async () => {
  const token = jwt.sign({ id: coVendor._id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });
  const dashboard = await request(app)
    .get('/api/payouts/dashboard')
    .set('Authorization', `Bearer ${token}`);

  expect(dashboard.status).toBe(200);
  expect(dashboard.body.totalSales).toBeCloseTo(18.4, 2);
  expect(dashboard.body.totalEarnings).toBeCloseTo(18.4, 2);
  const history = dashboard.body.payoutHistory;
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ payoutAmount: 18.4, vendorSale: true });

  const balance = await request(app)
    .get('/api/payouts/balance')
    .set('Authorization', `Bearer ${token}`);
  expect(balance.status).toBe(200);
  expect(balance.body.totalEarned).toBeCloseTo(18.4, 2);
});

test('only the primary seller can invite another vendor member', async () => {
  const outsider = await mkUser('Vendor Outsider');
  const token = jwt.sign({ id: coVendor._id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });

  const res = await request(app)
    .post(`/api/vendors/${(await Vendor.findOne({ listing: listing._id }))._id}/invite`)
    .set('Authorization', `Bearer ${token}`)
    .send({ email: outsider.email, commission: 5 });

  expect(res.status).toBe(403);
  expect((await Vendor.findOne({ listing: listing._id })).sellers).toHaveLength(2);
  await User.deleteOne({ _id: outsider._id });
});

test('checkout credits the co-vendor share instead of only the primary seller', async () => {
  const token = jwt.sign({ id: buyer._id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });
  const pi = `pi_vendor_${RUN}`;
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  global.__mockPaymentIntents[pi] = { id: pi, status: 'succeeded', amount: 0, currency: 'usd', metadata: {} };

  await Listing.updateOne({ _id: listing._id }, { $set: { available: true, sold: false, quantity: 5 } });
  await User.updateOne({ _id: primary._id }, { $set: { 'balance.pending': 0 } });
  await User.updateOne({ _id: coVendor._id }, { $set: { 'balance.pending': 0 } });

  const res = await request(app)
    .post('/api/payments/confirm-batch')
    .set('Authorization', `Bearer ${token}`)
    .send({
      paymentIntentId: pi,
      items: [{ listingId: listing._id, quantity: 1 }],
      shippingAddress: {
        fullName: 'Vendor Buyer', street1: '1 Main St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US',
      },
    });
  expect(res.status).toBe(201);

  const txn = await Transaction.findOne({ buyer: buyer._id, listing: listing._id }).sort({ createdAt: -1 });
  const sellerCredit = txn.paymentBreakdown.sellerCredit;
  const shareTotal = txn.vendorSplits.reduce((sum, split) => sum + split.amount, 0);
  expect(txn.vendorSplits).toHaveLength(2);
  expect(shareTotal).toBeCloseTo(sellerCredit, 2);

  const primaryShare = txn.vendorSplits.find((split) => split.isPrimary);
  const coShare = txn.vendorSplits.find((split) => !split.isPrimary);
  expect(primaryShare.amount).toBeCloseTo(sellerCredit * 0.8, 2);
  expect(coShare.amount).toBeCloseTo(sellerCredit * 0.2, 2);

  const freshPrimary = await User.findById(primary._id).lean();
  const freshCo = await User.findById(coVendor._id).lean();
  expect(freshPrimary.balance.pending).toBeCloseTo(primaryShare.amount, 2);
  expect(freshCo.balance.pending).toBeCloseTo(coShare.amount, 2);

  const payout = await Payout.findOne({ transaction: txn._id });
  expect(payout.payoutAmount).toBeCloseTo(primaryShare.amount, 2);
  expect(payout.vendorShareAmount).toBeCloseTo(coShare.amount, 2);
});

test('shared inventory is the listing stock checkout actually enforces', async () => {
  const token = jwt.sign({ id: primary._id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });

  const empty = await request(app)
    .put('/api/vendors/shared-inventory')
    .set('Authorization', `Bearer ${token}`)
    .send({ listingId: listing._id, quantity: 0 });
  expect(empty.status).toBe(200);

  const soldOut = await Listing.findById(listing._id).lean();
  expect(soldOut.quantity).toBe(0);
  expect(soldOut.available).toBe(false);

  const restocked = await request(app)
    .put('/api/vendors/shared-inventory')
    .set('Authorization', `Bearer ${token}`)
    .send({ listingId: listing._id, quantity: 3 });
  expect(restocked.status).toBe(200);

  const fresh = await Listing.findById(listing._id).lean();
  expect(fresh.quantity).toBe(3);
  expect(fresh.available).toBe(true);
});

test('restocking a sold vendor listing makes it sellable again', async () => {
  const token = jwt.sign({ id: primary._id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });
  await Listing.updateOne(
    { _id: listing._id },
    { $set: { status: 'sold', sold: true, available: false, quantity: 0 } },
  );

  const res = await request(app)
    .put('/api/vendors/shared-inventory')
    .set('Authorization', `Bearer ${token}`)
    .send({ listingId: listing._id, quantity: 2 });
  expect(res.status).toBe(200);

  const fresh = await Listing.findById(listing._id).lean();
  expect(fresh.quantity).toBe(2);
  expect(fresh.sold).toBe(false);
  expect(fresh.available).toBe(true);
  expect(fresh.status).toBe('active');
});

test('single-item checkout credits each vendor share too', async () => {
  const token = jwt.sign({ id: buyer._id }, process.env.JWT_SECRET || 'fallback_secret_change_me', { expiresIn: '30d' });
  const pi = `pi_vendor_single_${RUN}`;
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  global.__mockPaymentIntents[pi] = { id: pi, status: 'succeeded', amount: 0, currency: 'usd', metadata: {} };

  await Listing.updateOne({ _id: listing._id }, { $set: { available: true, sold: false, quantity: 3 } });
  await User.updateOne({ _id: primary._id }, { $set: { 'balance.pending': 0 } });
  await User.updateOne({ _id: coVendor._id }, { $set: { 'balance.pending': 0 } });

  const res = await request(app)
    .post('/api/payments/confirm')
    .set('Authorization', `Bearer ${token}`)
    .send({
      paymentIntentId: pi,
      listingId: listing._id,
      shippingAddress: {
        fullName: 'Vendor Buyer', street1: '1 Main St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US',
      },
      buyerCountry: 'US',
    });
  expect([200, 201]).toContain(res.status);

  const txn = await Transaction.findOne({ buyer: buyer._id, listing: listing._id }).sort({ createdAt: -1 });
  const sellerCredit = txn.paymentBreakdown.sellerCredit;
  const coShare = txn.vendorSplits.find((split) => !split.isPrimary);
  const primaryShare = txn.vendorSplits.find((split) => split.isPrimary);
  expect(primaryShare.amount).toBeCloseTo(sellerCredit * 0.8, 2);
  expect(coShare.amount).toBeCloseTo(sellerCredit * 0.2, 2);

  const freshCo = await User.findById(coVendor._id).lean();
  expect(freshCo.balance.pending).toBeCloseTo(coShare.amount, 2);
});

test('a removed co-vendor cannot leave a sale share uncredited', async () => {
  await User.deleteOne({ _id: coVendor._id });
  const split = await resolveVendorSplit(listing._id, 100);
  expect(split.vendors).toHaveLength(0);
  expect(split.primary.amount).toBe(100);
});

test('settlement does not mark a deleted co-vendor share as paid', async () => {
  const ghost = await mkUser('Vendor Ghost');
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: primary._id,
    itemPrice: 100,
    currency: 'USD',
    paymentBreakdown: {
      subtotal: 100,
      totalPaid: 105,
      platformFee: 8,
      sellerEarnings: 92,
      sellerCredit: 92,
    },
    vendorSplits: [
      { seller: primary._id, amount: 73.6, isPrimary: true },
      { seller: ghost._id, amount: 18.4, commissionPercent: 20, isPrimary: false },
    ],
    status: 'completed',
  });
  await User.updateOne({ _id: primary._id }, { $set: { 'balance.pending': 73.6 } });
  await User.deleteOne({ _id: ghost._id });

  await releaseSellerSettlement(txn);

  const payout = await Payout.findOne({ transaction: txn._id });
  expect(payout.vendorShareAmount).toBe(0);
  expect(payout.vendorSplits).toHaveLength(0);
});
