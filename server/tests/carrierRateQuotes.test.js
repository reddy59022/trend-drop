/**
 * Phase 2 — carrier-rate checkout quotes.
 *
 * The checkout must ask the carrier for a real rate for the combined parcel,
 * fall back to the deterministic table when the carrier cannot answer, carry
 * the authorized quote into capture (so the buyer is never re-priced between
 * authorize and capture), and reconcile the actual label cost against that
 * quote.
 */
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  return {
    ...actual,
    quoteShippingRate: jest.fn(),
    createShippingLabel: jest.fn(),
  };
});

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Payout = require('../models/Payout');
const { sellerReadyFields } = require('./support/sellerReady');
const { calculatePaymentBreakdown } = require('../config/payments');
const { quoteShippingRate, createShippingLabel } = require('../services/easypostService');
const { convertPrice } = require('../config/currencies');
const { clearShippingQuoteCache } = require('../services/checkoutShippingQuote');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `carrier_quote_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const BUYER_ADDRESS = {
  fullName: 'Carrier Buyer',
  street1: '10 Buyer Way',
  city: 'Austin',
  state: 'TX',
  postalCode: '78701',
  country: 'US',
  phone: '+15125550110',
};
const userIds = [];
const listingIds = [];

const makeUser = async (name, tag) => {
  const user = await User.create({
    ...sellerReadyFields(),
    name,
    email: `${tag}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    shippingAddress: {
      ...BUYER_ADDRESS,
      fullName: name,
      street1: '9 Seller Rd',
      postalCode: '78702',
    },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    stats: { totalSales: 1, totalPurchases: 0, strikes: 0 },
  });
  userIds.push(user._id);
  return user;
};

const makeListing = async (seller, price, weight, currency = 'USD') => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `Carrier quote item ${RUN} ${listingIds.length}`,
    description: 'Carrier quote fixture',
    price,
    category: 'Men',
    condition: 'Good',
    images: [],
    quantity: 1,
    available: true,
    sold: false,
    status: 'active',
    weight,
    shipsFrom: 'US',
    currency,
    shipping: { domestic: true, international: false },
  });
  listingIds.push(listing._id);
  return listing;
};

const tokenFor = (user) => jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' });

const carrierRate = (amount = 12.34) => ({
  shipmentId: 'shp_quoted_1',
  rateId: 'rate_quoted_1',
  amount,
  currency: 'USD',
  carrier: 'USPS',
  service: 'Ground Advantage',
  deliveryDays: 3,
  quotedAt: '2026-12-02T12:00:00.000Z',
});

const buyLabel = () => ({
  trackingNumber: 'EZCARRIER1',
  carrier: 'USPS',
  carrierCode: 'USPS',
  service: 'Ground Advantage',
  trackingUrl: 'https://easypost.test/track',
  labelUrl: 'https://easypost.test/label.pdf',
  labelPdfUrl: 'https://easypost.test/label.pdf',
  cost: 15,
  provider: 'easypost',
  shipmentId: 'shp_bought_1',
  rateId: 'rate_bought_1',
  trackerId: 'trk_bought_1',
  estimatedDelivery: new Date(),
  status: 'label_created',
  statusHistory: [],
});

let seller;
let seller2;
let buyer;
let buyerToken;
let first;
let second;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await makeUser('Carrier Seller', 'carrier_seller');
  seller2 = await makeUser('Carrier Seller Two', 'carrier_seller_two');
  buyer = await makeUser('Carrier Buyer', 'carrier_buyer');
  buyerToken = tokenFor(buyer);
  first = await makeListing(seller, 20, 1);
  second = await makeListing(seller, 30, 2);
});

beforeEach(() => {
  quoteShippingRate.mockReset();
  createShippingLabel.mockReset();
  clearShippingQuoteCache();
});

afterEach(async () => {
  await Payout.deleteMany({ seller: seller._id });
  await Payout.deleteMany({ seller: seller2._id });
  await Transaction.deleteMany({ buyer: buyer._id });
  await Order.deleteMany({ buyer: buyer._id });
  global.__mockPaymentIntents = {};
});

afterAll(async () => {
  await Payout.deleteMany({ seller: seller._id });
  await Payout.deleteMany({ seller: seller2._id });
  await Transaction.deleteMany({ buyer: buyer._id });
  await Order.deleteMany({ buyer: buyer._id });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

const createIntent = () => request(app)
  .post('/api/payments/create-intent')
  .set('Authorization', `Bearer ${buyerToken}`)
  .send({
    items: [
      { listingId: String(first._id), quantity: 1 },
      { listingId: String(second._id), quantity: 1 },
    ],
    shippingAddress: BUYER_ADDRESS,
    buyerCountry: 'US',
  });

describe('carrier-rate checkout quotes', () => {
  test('authorization uses one live carrier rate for the combined parcel', async () => {
    quoteShippingRate.mockResolvedValue(carrierRate(12.34));

    const res = await createIntent();

    expect(res.status).toBe(200);
    // $50 parcel insurance is 2% of the two item values.
    const expectedShipping = Math.round((12.34 + 1.00) * 100) / 100;
    expect(res.body.breakdowns.reduce((sum, b) => sum + b.buyer.shippingCost, 0))
      .toBeCloseTo(expectedShipping, 2);
    expect(res.body.amount).toBeCloseTo(50 + expectedShipping + 2.5, 2);
    expect(quoteShippingRate).toHaveBeenCalledTimes(1);

    const intent = global.__mockPaymentIntents[res.body.paymentIntentId];
    const stored = JSON.parse(intent.metadata.shippingQuote_0);
    expect(stored).toMatchObject({
      source: 'carrier',
      carrier: 'USPS',
      service: 'Ground Advantage',
      amount: expectedShipping,
    });
  });

  test('carrier failure falls back to the deterministic table without blocking checkout', async () => {
    quoteShippingRate.mockRejectedValue(Object.assign(new Error('EasyPost unavailable'), {
      code: 'SHIPPING_PROVIDER_UNAVAILABLE',
    }));
    const internal = calculatePaymentBreakdown(50, 'US', 'US', 3, 1, { freeShipping: false });

    const res = await createIntent();

    expect(res.status).toBe(200);
    expect(res.body.breakdowns.reduce((sum, b) => sum + b.buyer.shippingCost, 0))
      .toBeCloseTo(internal.buyer.shippingCost, 2);
    const intent = global.__mockPaymentIntents[res.body.paymentIntentId];
    const stored = JSON.parse(intent.metadata.shippingQuote_0);
    expect(stored.source).toBe('fallback');
    expect(stored.amount).toBeCloseTo(internal.buyer.shippingCost, 2);
  });

  test('capture reuses the authorized quote and records label-cost variance', async () => {
    quoteShippingRate.mockResolvedValue(carrierRate(12.34));
    createShippingLabel.mockResolvedValue(buyLabel());
    const intent = await createIntent();
    global.__mockPaymentIntents[intent.body.paymentIntentId].status = 'requires_capture';

    // The carrier is allowed to return a different actual label cost later.
    const res = await request(app)
      .post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        paymentIntentId: intent.body.paymentIntentId,
        items: [
          { listingId: String(first._id), quantity: 1 },
          { listingId: String(second._id), quantity: 1 },
        ],
        shippingAddress: BUYER_ADDRESS,
      });

    expect(res.status).toBe(201);
    const txns = await Transaction.find({ buyer: buyer._id }).sort({ createdAt: 1 });
    const lead = txns.find((txn) => txn.paymentBreakdown.shippingCost > 0);
    expect(lead.paymentBreakdown.shippingCost).toBeCloseTo(13.34, 2);
    expect(lead.paymentBreakdown.shippingQuoteAmount).toBeCloseTo(13.34, 2);
    expect(lead.paymentBreakdown.shippingQuoteSource).toBe('carrier');
    expect(lead.paymentBreakdown.labelCost).toBe(15);
    expect(lead.paymentBreakdown.postageVariance).toBeCloseTo(1.66, 2);

    const order = await Order.findOne({ buyer: buyer._id });
    expect(order.shipments).toHaveLength(1);
    expect(order.shipments[0].shippingCost).toBeCloseTo(13.34, 2);
    expect(order.shipments[0].quotedShippingCost).toBeCloseTo(13.34, 2);
    expect(order.shipments[0].labelCost).toBe(15);
    expect(order.shipments[0].postageVariance).toBeCloseTo(1.66, 2);
  });

  test('shipping-quote endpoint returns the live rate for the cart parcel', async () => {
    quoteShippingRate.mockResolvedValue(carrierRate(9.5));
    const quoteFirst = await makeListing(seller, 20, 1);
    const quoteSecond = await makeListing(seller, 30, 2);

    const res = await request(app)
      .post('/api/payments/shipping-quote')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        items: [
          { listingId: String(quoteFirst._id), quantity: 1 },
          { listingId: String(quoteSecond._id), quantity: 1 },
        ],
        shippingAddress: BUYER_ADDRESS,
      });

    expect(res.status).toBe(200);
    expect(res.body.quotes).toHaveLength(1);
    expect(res.body.quotes[0]).toMatchObject({
      key: `${seller._id}::US`,
      source: 'carrier',
      carrier: 'USPS',
      service: 'Ground Advantage',
    });
    expect(res.body.quotes[0].shippingCost).toBeCloseTo(10.5, 2);
  });

  test('shipping-quote endpoint converts USD carrier postage into the parcel currency', async () => {
    quoteShippingRate.mockResolvedValue(carrierRate(9.5));
    const euroFirst = await makeListing(seller, 20, 1, 'EUR');
    const euroSecond = await makeListing(seller, 30, 2, 'EUR');

    const res = await request(app)
      .post('/api/payments/shipping-quote')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        items: [
          { listingId: String(euroFirst._id), quantity: 1 },
          { listingId: String(euroSecond._id), quantity: 1 },
        ],
        shippingAddress: BUYER_ADDRESS,
      });

    expect(res.status).toBe(200);
    expect(res.body.quotes[0].source).toBe('carrier');
    expect(res.body.quotes[0].currency).toBe('EUR');
    const expected = Math.round((convertPrice(9.5, 'EUR') + 1.0) * 100) / 100;
    expect(res.body.quotes[0].shippingCost).toBeCloseTo(expected, 2);
  });

  test('two sellers complete one checkout with separate quotes, labels, payouts and shipments', async () => {
    quoteShippingRate
      .mockResolvedValueOnce(carrierRate(12.34))
      .mockResolvedValueOnce(carrierRate(9.5));
    let labelCall = 0;
    createShippingLabel.mockImplementation(() => Promise.resolve({
      ...buyLabel(),
      trackingNumber: `EZMULTI${labelCall}`,
      shipmentId: `shp_multiseller_${labelCall}`,
      rateId: `rate_multiseller_${labelCall}`,
      trackerId: `trk_multiseller_${labelCall}`,
      cost: labelCall++ === 0 ? 15 : 8,
    }));

    const firstSellerItem = await makeListing(seller, 20, 1);
    const secondSellerItem = await makeListing(seller2, 30, 2);
    const items = [
      { listingId: String(firstSellerItem._id), quantity: 1 },
      { listingId: String(secondSellerItem._id), quantity: 1 },
    ];

    const intent = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ items, shippingAddress: BUYER_ADDRESS, buyerCountry: 'US' });

    expect(intent.status).toBe(200);
    expect(quoteShippingRate).toHaveBeenCalledTimes(2);
    expect(intent.body.amount).toBeCloseTo(50 + 12.74 + 10.1 + 2.5, 2);
    const intentRecord = global.__mockPaymentIntents[intent.body.paymentIntentId];
    expect(intentRecord.metadata.shippingGroupCount).toBe('2');
    const authorizedQuotes = [0, 1].map((index) => JSON.parse(intentRecord.metadata[`shippingQuote_${index}`]));
    expect(authorizedQuotes).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: `${seller._id}::US`, source: 'carrier', amount: 12.74 }),
      expect.objectContaining({ key: `${seller2._id}::US`, source: 'carrier', amount: 10.1 }),
    ]));

    intentRecord.status = 'requires_capture';
    const confirmed = await request(app)
      .post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        paymentIntentId: intent.body.paymentIntentId,
        items,
        shippingAddress: BUYER_ADDRESS,
      });

    expect(confirmed.status).toBe(201);
    expect(createShippingLabel).toHaveBeenCalledTimes(2);
    expect(confirmed.body.transactions).toHaveLength(2);

    const txns = await Transaction.find({ buyer: buyer._id }).sort({ createdAt: 1 });
    expect(txns).toHaveLength(2);
    const bySeller = new Map(txns.map((txn) => [String(txn.seller), txn]));
    expect(bySeller.get(String(seller._id)).paymentBreakdown.shippingCost).toBeCloseTo(12.74, 2);
    expect(bySeller.get(String(seller2._id)).paymentBreakdown.shippingCost).toBeCloseTo(10.1, 2);
    expect(bySeller.get(String(seller._id)).paymentBreakdown.shippingQuoteSource).toBe('carrier');
    expect(bySeller.get(String(seller2._id)).paymentBreakdown.shippingQuoteSource).toBe('carrier');

    const payouts = await Payout.find({ seller: { $in: [seller._id, seller2._id] } });
    expect(payouts).toHaveLength(2);
    expect(new Set(payouts.map((payout) => String(payout.seller))).size).toBe(2);

    const order = await Order.findOne({ buyer: buyer._id });
    expect(order).toBeTruthy();
    expect(order.sellers.map(String).sort()).toEqual([String(seller._id), String(seller2._id)].sort());
    expect(order.shipments).toHaveLength(2);
    const shipmentsBySeller = new Map(order.shipments.map((shipment) => [String(shipment.seller), shipment]));
    expect(shipmentsBySeller.get(String(seller._id)).trackingNumber).toBe('EZMULTI0');
    expect(shipmentsBySeller.get(String(seller2._id)).trackingNumber).toBe('EZMULTI1');
    expect(shipmentsBySeller.get(String(seller._id)).quotedShippingCost).toBeCloseTo(12.74, 2);
    expect(shipmentsBySeller.get(String(seller2._id)).quotedShippingCost).toBeCloseTo(10.1, 2);
    expect(shipmentsBySeller.get(String(seller._id)).postageVariance).toBeCloseTo(2.26, 2);
    expect(shipmentsBySeller.get(String(seller2._id)).postageVariance).toBeCloseTo(-2.1, 2);

    const [firstStock, secondStock] = await Promise.all([
      Listing.findById(firstSellerItem._id),
      Listing.findById(secondSellerItem._id),
    ]);
    expect(firstStock.quantity).toBe(0);
    expect(firstStock.sold).toBe(true);
    expect(secondStock.quantity).toBe(0);
    expect(secondStock.sold).toBe(true);
  });

  test('shipping-quote endpoint rejects an incomplete delivery address', async () => {
    const res = await request(app)
      .post('/api/payments/shipping-quote')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({
        items: [{ listingId: String(first._id), quantity: 1 }],
        shippingAddress: { country: 'US' },
      });

    expect(res.status).toBe(400);
    expect(quoteShippingRate).not.toHaveBeenCalled();
  });
});
