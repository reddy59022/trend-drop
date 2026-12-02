/**
 * Same-seller checkout shipping.
 *
 * Two listing lines from one seller at one ship-from origin travel in one
 * parcel: the buyer is quoted one combined-weight shipping charge and the
 * platform buys one label. The lines remain separate transactions for fees,
 * payouts and returns.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const Order = require('../models/Order');
const { calculatePaymentBreakdown } = require('../config/payments');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `same_seller_ship_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const mkEmail = (tag) => `${tag}_${RUN}@test.com`;
const US_ADDRESS = {
  fullName: 'Combined Buyer', street1: '10 Buyer Way', city: 'Austin', state: 'TX',
  postalCode: '78701', country: 'US', phone: '555-0110',
};

const userIds = [];
const listingIds = [];

const makeUser = async (name, tag, address = US_ADDRESS) => {
  const user = await User.create({
    name,
    email: mkEmail(tag),
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    shippingAddress: {
      fullName: name, street1: '9 Seller Rd', city: 'Austin', state: 'TX',
      postalCode: '78702', country: 'US', phone: '555-0101',
    },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    stats: { totalSales: 1, totalPurchases: 0, strikes: 0 },
  });
  userIds.push(user._id);
  return user;
};

const makeListing = async (seller, overrides = {}) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `Combined item ${RUN} ${listingIds.length}`,
    description: 'Same-seller shipping fixture',
    price: 20,
    category: 'Men',
    condition: 'Good',
    images: [],
    quantity: 1,
    available: true,
    sold: false,
    status: 'active',
    weight: 1,
    shipsFrom: 'US',
    currency: 'USD',
    ...overrides,
  });
  listingIds.push(listing._id);
  return listing;
};

const tokenFor = (user) => jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' });

const okResponse = (payload) => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(payload),
});

const labelFetch = ({ failAfterLabels = Infinity } = {}) => {
  let labels = 0;
  return jest.fn(async (url) => {
    if (String(url).endsWith('/shipments')) {
      if (labels >= failAfterLabels) return { ok: false, status: 503, text: async () => '{}' };
      labels += 1;
      return okResponse({
        id: `shp_group_${labels}`,
        rates: [{ id: `rate_group_${labels}`, carrier: 'USPS', service: 'Ground', rate: '9.50' }],
      });
    }
    if (String(url).includes('/buy')) {
      const id = String(url).match(/shipments\/([^/]+)\/buy/)?.[1] || 'shp_group';
      return okResponse({
        id,
        tracking_code: `EZGROUP${id.replace(/\D/g, '') || '1'}`,
        postage_label: { label_url: `https://easypost.test/labels/${id}.pdf` },
        tracker: { id: `trk_${id}` },
      });
    }
    if (String(url).endsWith('/refund')) return okResponse({ status: 'submitted' });
    return { ok: false, status: 404, text: async () => '{}' };
  });
};

let originalFetch;
let originalKey;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  originalFetch = global.fetch;
  originalKey = process.env.EASYPOST_API_KEY;
  process.env.EASYPOST_API_KEY = 'ep_test_key';
});

beforeEach(() => {
  global.fetch = labelFetch();
});

afterEach(() => {
  global.fetch = originalFetch;
});

afterAll(async () => {
  global.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.EASYPOST_API_KEY;
  else process.env.EASYPOST_API_KEY = originalKey;
  await Payout.deleteMany({ seller: { $in: userIds } });
  await Transaction.deleteMany({ $or: [{ buyer: { $in: userIds } }, { seller: { $in: userIds } }] });
  await Order.deleteMany({ sellers: { $in: userIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('same-seller shipping groups', () => {
  test('authorization quotes one combined-weight shipping charge across two lines', async () => {
    const seller = await makeUser('Combined Seller', 'seller');
    const buyer = await makeUser('Combined Buyer', 'buyer');
    const first = await makeListing(seller, { price: 20, weight: 1 });
    const second = await makeListing(seller, { price: 30, weight: 2 });

    const response = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({
        items: [
          { listingId: String(first._id), quantity: 1 },
          { listingId: String(second._id), quantity: 1 },
        ],
        shippingAddress: US_ADDRESS,
        buyerCountry: 'US',
      });

    expect(response.status).toBe(200);
    const combined = calculatePaymentBreakdown(50, 'US', 'US', 3, 1, { freeShipping: false });
    const separateFirst = calculatePaymentBreakdown(20, 'US', 'US', 1, 1, { freeShipping: false });
    const separateSecond = calculatePaymentBreakdown(30, 'US', 'US', 2, 1, { freeShipping: false });
    const expectedProtection = separateFirst.buyer.buyerProtectionFee + separateSecond.buyer.buyerProtectionFee;

    expect(separateFirst.buyer.shippingCost + separateSecond.buyer.shippingCost)
      .toBeGreaterThan(combined.buyer.shippingCost);
    expect(response.body.breakdowns.reduce((sum, b) => sum + b.buyer.shippingCost, 0))
      .toBeCloseTo(combined.buyer.shippingCost, 2);
    expect(response.body.amount).toBeCloseTo(
      Math.round((50 + combined.buyer.shippingCost + expectedProtection) * 100) / 100,
      2,
    );

    const intent = global.__mockPaymentIntents[response.body.paymentIntentId];
    intent.status = 'requires_capture';
    global.fetch = labelFetch();

    const confirmed = await request(app)
      .post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({
        paymentIntentId: response.body.paymentIntentId,
        items: [
          { listingId: String(first._id), quantity: 1 },
          { listingId: String(second._id), quantity: 1 },
        ],
        shippingAddress: US_ADDRESS,
      });

    expect(confirmed.status).toBe(201);
    const txns = await Transaction.find({ buyer: buyer._id }).sort({ createdAt: 1 });
    expect(txns).toHaveLength(2);
    expect(txns.reduce((sum, txn) => sum + txn.paymentBreakdown.shippingCost, 0))
      .toBeCloseTo(combined.buyer.shippingCost, 2);
    expect(new Set(txns.map((txn) => txn.shipping.shipmentId)).size).toBe(1);

    const order = await Order.findOne({ buyer: buyer._id });
    expect(order.shipments).toHaveLength(1);
    expect(order.shipments[0].items).toHaveLength(2);
    expect(order.shipments[0].shippingCost).toBeCloseTo(combined.buyer.shippingCost, 2);
    expect(order.shipments[0].trackingNumber).toBeTruthy();
  });

  test('one label is bought for a same-seller group', async () => {
    const seller = await makeUser('Label Seller', 'label_seller');
    const buyer = await makeUser('Label Buyer', 'label_buyer');
    const first = await makeListing(seller, { price: 12, weight: 1 });
    const second = await makeListing(seller, { price: 18, weight: 1 });

    const intentRes = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({
        items: [
          { listingId: String(first._id), quantity: 1 },
          { listingId: String(second._id), quantity: 1 },
        ],
        shippingAddress: US_ADDRESS,
        buyerCountry: 'US',
      });
    global.__mockPaymentIntents[intentRes.body.paymentIntentId].status = 'requires_capture';

    const response = await request(app)
      .post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({
        paymentIntentId: intentRes.body.paymentIntentId,
        items: [
          { listingId: String(first._id), quantity: 1 },
          { listingId: String(second._id), quantity: 1 },
        ],
        shippingAddress: US_ADDRESS,
      });

    expect(response.status).toBe(201);
    const shipmentCalls = global.fetch.mock.calls.filter(([url]) => String(url).endsWith('/shipments'));
    expect(shipmentCalls).toHaveLength(1);
    // 1kg + 1kg, so the single carrier parcel is quoted at the combined 2kg.
    const shipmentPayload = JSON.parse(shipmentCalls[0][1].body);
    expect(shipmentPayload.shipment.parcel.weight).toBeCloseTo(2 * 35.27396195, 1);
  });
});
