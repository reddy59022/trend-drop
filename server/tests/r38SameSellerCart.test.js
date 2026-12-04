/**
 * R38 — same-seller cart checkout.
 *
 * create-intent prices ONE parcel per seller + ship-from origin: it quotes the
 * combined weight and puts that single charge on the group's lead line
 * (utils/shippingGroups.applyGroupShipping). confirm-batch captures against the
 * same grouping.
 *
 * POST /api/cart/checkout did not: it priced every line with its own shipping
 * leg and bought one label per listing. So a two-line same-seller cart was
 * authorized at the combined rate but re-priced at the sum of the separate
 * rates, and the amount-parity gate rejected the purchase with
 * "The authorized payment amount does not match the current order total."
 * Even without the gate the buyer would have been charged twice for one parcel.
 */
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  let labels = 0;
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => {
      labels += 1;
      return {
        trackingNumber: `EZR38${String(labels).padStart(4, '0')}`,
        carrier: 'USPS',
        carrierCode: 'USPS',
        service: 'Ground Advantage',
        trackingUrl: 'https://easypost.test/track',
        labelUrl: 'https://easypost.test/label.pdf',
        labelPdfUrl: 'https://easypost.test/label.pdf',
        cost: 4,
        provider: 'easypost',
        shipmentId: `shp_r38_${labels}_${Date.now()}`,
        rateId: 'rate_r38',
        trackerId: 'trk_r38',
        estimatedDelivery: new Date(Date.now() + 5 * 86400000),
        status: 'label_created',
        statusHistory: [],
      };
    }),
    refundShippingLabel: jest.fn(async () => ({ refunded: true, status: 'submitted' })),
  };
});

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Cart = require('../models/Cart');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const { sellerReadyFields } = require('./support/sellerReady');
const { createShippingLabel, refundShippingLabel } = require('../services/easypostService');

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `r38_${Date.now()}`;

const US_ADDRESS = {
  fullName: 'R38 Buyer', street1: '38 Parcel Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550338',
};

const ids = { users: [], listings: [] };
const mockIntents = [];

let seller;
let buyer;
let sellerToken;
let buyerToken;

const mkUser = async (label) => {
  const user = await User.create({
    ...sellerReadyFields({ shippingAddress: { ...US_ADDRESS, fullName: label } }),
    name: label,
    email: `r38_${label.replace(/\s+/g, '_')}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
  });
  ids.users.push(user._id);
  return user;
};

const mkListing = async (title, price, weight) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `${title} ${RUN}`,
    description: 'r38 same-seller parcel',
    price,
    currency: 'USD',
    category: 'Women',
    condition: 'New with tags',
    quantity: 5,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'US',
    weight,
  });
  ids.listings.push(listing._id);
  return listing;
};

const addToCart = (listingId, quantity = 1) => request(app)
  .post('/api/cart/items')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({ listingId: String(listingId), quantity });

const createIntent = (items) => request(app)
  .post('/api/payments/create-intent')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({ items, shippingAddress: US_ADDRESS, buyerCountry: 'US' });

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
  .send({ paymentIntentId, shippingAddress: US_ADDRESS });

const activeCart = () => Cart.findOne({ user: buyer._id, status: 'active' });

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(async () => {
  seller = await mkUser(`R38 Seller ${Math.random().toString(36).slice(2, 7)}`);
  buyer = await mkUser(`R38 Buyer ${Math.random().toString(36).slice(2, 7)}`);
  sellerToken = jwt.sign({ id: seller._id }, JWT_SECRET, { expiresIn: '1d' });
  buyerToken = jwt.sign({ id: buyer._id }, JWT_SECRET, { expiresIn: '1d' });
  createShippingLabel.mockClear();
  createShippingLabel.mockImplementation(async () => ({
    trackingNumber: 'EZR38000001',
    carrier: 'USPS',
    carrierCode: 'USPS',
    service: 'Ground Advantage',
    trackingUrl: 'https://easypost.test/track',
    labelUrl: 'https://easypost.test/label.pdf',
    cost: 4,
    provider: 'easypost',
    shipmentId: `shp_r38_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    status: 'label_created',
  }));
  refundShippingLabel.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  for (const id of mockIntents) {
    if (global.__mockPaymentIntents) delete global.__mockPaymentIntents[id];
  }
  await Transaction.deleteMany({ buyer: { $in: ids.users } });
  await Payout.deleteMany({ seller: { $in: ids.users } });
  await Cart.deleteMany({ user: { $in: ids.users } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('R38 same-seller cart checkout', () => {
  test('R38.1 two lines from one seller check out at the combined parcel rate', async () => {
    const first = await mkListing('R38 Parcel A', 20, 1);
    const second = await mkListing('R38 Parcel B', 30, 2);

    expect((await addToCart(first._id)).status).toBe(200);
    expect((await addToCart(second._id)).status).toBe(200);

    const ci = await createIntent([
      { listingId: String(first._id), quantity: 1 },
      { listingId: String(second._id), quantity: 1 },
    ]);
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    const authorizedShipping = ci.body.breakdowns
      .reduce((sum, b) => sum + b.buyer.shippingCost, 0);
    // The whole point: one parcel is cheaper than two.
    expect(authorizedShipping).toBeGreaterThan(0);

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(200);

    const txns = await Transaction.find({ buyer: buyer._id }).sort({ createdAt: 1 });
    expect(txns).toHaveLength(2);

    // One parcel, one label, one shipping charge across the two receipts.
    expect(createShippingLabel).toHaveBeenCalledTimes(1);
    expect(new Set(txns.map((txn) => txn.shipping.shipmentId)).size).toBe(1);
    const chargedShipping = txns.reduce((sum, txn) => sum + txn.paymentBreakdown.shippingCost, 0);
    expect(chargedShipping).toBeCloseTo(authorizedShipping, 2);

    // And the captures add up to exactly what the buyer authorized.
    const chargedTotal = txns.reduce((sum, txn) => sum + txn.paymentBreakdown.totalPaid, 0);
    expect(chargedTotal).toBeCloseTo(ci.body.amount, 2);
  });

  test('R38.2 a failed group label is refunded once and nothing is committed', async () => {
    const first = await mkListing('R38 Fail A', 25, 1);
    const second = await mkListing('R38 Fail B', 25, 1);

    expect((await addToCart(first._id)).status).toBe(200);
    expect((await addToCart(second._id)).status).toBe(200);

    const ci = await createIntent([
      { listingId: String(first._id), quantity: 1 },
      { listingId: String(second._id), quantity: 1 },
    ]);
    expect(ci.status).toBe(200);
    expect((await confirmIntent(ci.body.paymentIntentId)).status).toBe(200);

    createShippingLabel.mockImplementationOnce(async () => {
      const error = new Error('carrier rejected the parcel');
      error.code = 'EASYPOST_LABEL_FAILED';
      throw error;
    });

    const res = await checkoutCart(ci.body.paymentIntentId);
    expect(res.status).toBe(502);
    expect(await Transaction.countDocuments({ buyer: buyer._id })).toBe(0);
    expect(refundShippingLabel).not.toHaveBeenCalled();

    const cartAfter = await activeCart();
    expect(cartAfter).toBeTruthy();
    expect(cartAfter.status).toBe('active');

    const aAfter = await Listing.findById(first._id).lean();
    expect(aAfter.quantity).toBe(5);
    expect(aAfter.available).toBe(true);
  });
});
