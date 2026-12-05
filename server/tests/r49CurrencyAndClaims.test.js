/**
 * R49 — the last three states that disagree about money.
 *
 *  - an auction order stores its own currency but labels the captured payment
 *    USD while holding the local amount;
 *  - an insurance payout records the raw (possibly lowercase) currency while
 *    computing the amount in the normalised one;
 *  - two resolve-dispute clicks both refund, because the route has no claim.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../config/payments', () => {
  const actual = jest.requireActual('../config/payments');
  return { ...actual, issueRefund: jest.fn(), releaseAuthorization: jest.fn(), retrievePaymentIntent: jest.fn() };
});

jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => ({
      id: 'shp_r49', carrier: 'DHL', trackingNumber: 'R49TRACK',
      trackingUrl: 'https://track.test/r49', labelUrl: 'https://label.test/r49', rate: 5,
    })),
  };
});

const app = require('../server');
const payments = require('../config/payments');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Auction = require('../models/Auction');
const Order = require('../models/Order');
const ShippingInsurance = require('../models/ShippingInsurance');
const { collectAuctionPayment } = require('../services/auctionPayment');
const { toUsdCents, toUsdAmount } = require('../config/currencies');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const mkEmail = (tag) => `${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;

const makeUser = async (name, { currency = 'EUR', country = 'DE' } = {}) => {
  const user = await User.create({
    name, email: mkEmail(name.replace(/\s/g, '')), password: 'password123',
    country, currency, emailVerified: true, authProvider: 'email',
    shippingAddress: {
      fullName: name, street1: '1 Test St', city: 'Berlin', state: 'BE',
      postalCode: '10115', country, phone: '+4930000000',
    },
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makeListing = async (seller, currency = 'EUR') => Listing.create({
  title: `R49 listing ${Date.now()}`, description: 'r49', price: 100, currency,
  category: 'Men', size: 'M', condition: 'Good', images: ['https://example.com/p.jpg'],
  seller: seller._id, available: true, quantity: 1, shipsFrom: 'DE', status: 'active',
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  payments.issueRefund.mockResolvedValue({ id: 're_r49', status: 'succeeded' });
  payments.releaseAuthorization.mockResolvedValue({ id: 'pi_r49', status: 'canceled' });
  payments.retrievePaymentIntent.mockResolvedValue({ id: 'pi_r49', status: 'succeeded' });
});

test('R49.1 a won auction order records its captured payment in the auction currency', async () => {
  const seller = await makeUser('R49 seller');
  const buyer = await makeUser('R49 buyer');
  const listing = await makeListing(seller.user);
  const auction = await Auction.create({
    listing: listing._id,
    seller: seller.user._id,
    startTime: new Date(Date.now() - 60 * 60 * 1000),
    endTime: new Date(Date.now() - 1000),
    status: 'closed',
    currency: 'EUR',
    startingBid: 100,
    currentBid: 100,
    reservePrice: 100,
    minBidIncrement: 5,
    bids: [],
  });
  const transaction = await Transaction.create({
    buyer: buyer.user._id, seller: seller.user._id, listing: listing._id,
    itemPrice: 100, currency: 'EUR', status: 'pending', quantity: 1,
    shippingAddress: buyer.user.shippingAddress,
    paymentBreakdown: {
      subtotal: 100, shippingCost: 0, buyerProtectionFee: 8, tax: 0,
      totalPaid: 108, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
    },
  });

  const pi = `pi_r49_auction_${Date.now()}`;
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  global.__mockPaymentIntents[pi] = {
    id: pi,
    status: 'requires_capture',
    amount: toUsdCents(108, 'EUR'),
    currency: 'eur',
    metadata: {
      buyerId: buyer.user._id.toString(),
      listingId: listing._id.toString(),
      auctionId: auction._id.toString(),
    },
  };

  await collectAuctionPayment({
    auction,
    transaction,
    paymentIntentId: pi,
    shippingAddress: buyer.user.shippingAddress,
    buyerId: buyer.user._id,
  });

  const order = await Order.findOne({ 'items.transaction': transaction._id }).lean();
  expect(order).toBeTruthy();
  expect(order.currency).toBe('EUR');
  // `payment` describes the CARD CHARGE, which the platform always captures in
  // USD (routes/payments.js records the same for a normal checkout order).
  // Recording a EUR amount here labelled a EUR hold against a USD intent, so a
  // later refund/reconciliation read the wrong amount and currency.
  expect(order.payment.currency).toBe('USD');
  expect(order.payment.totalHeld).toBe(toUsdAmount(108, 'EUR'));
});

test('R49.2 an insurance payout records the normalised currency it paid in', async () => {
  const seller = await makeUser('R49 insurer');
  const listing = await makeListing(seller.user);
  const transaction = await Transaction.create({
    buyer: seller.user._id, seller: seller.user._id, listing: listing._id,
    itemPrice: 100, currency: 'EUR', status: 'paid',
    paymentBreakdown: {
      subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
      totalPaid: 105, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
    },
  });
  const insurance = await ShippingInsurance.create({
    seller: seller.user._id,
    transaction: transaction._id,
    listing: listing._id,
    itemValue: 100,
    premium: 2,
    currency: 'eur',
    coverageType: 'standard',
    status: 'claimed',
    claim: { status: 'approved', payoutAmount: 100, premiumDeducted: true },
  });

  const res = await request(app).post(`/api/shipping-insurance/${insurance._id}/refund`)
    .set('Authorization', `Bearer ${seller.token}`)
    .send({});

  expect(res.status).toBe(200);
  const after = await ShippingInsurance.findById(insurance._id).lean();
  expect(after.claim.payoutCurrency).toBe('EUR');
});

test('R49.3 two simultaneous dispute resolutions refund once', async () => {
  const seller = await makeUser('R49 d-seller');
  const buyer = await makeUser('R49 d-buyer');
  const listing = await makeListing(seller.user);
  const txn = await Transaction.create({
    buyer: buyer.user._id, seller: seller.user._id, listing: listing._id,
    itemPrice: 100, currency: 'EUR', status: 'disputed', quantity: 1,
    paymentBreakdown: {
      subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
      totalPaid: 105, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
      paymentIntentId: 'pi_r49_double',
    },
  });

  const [a, b] = await Promise.all([
    request(app).post(`/api/orders/${txn._id}/resolve-dispute`)
      .set('Authorization', `Bearer ${seller.token}`).send({ resolution: 'refund' }),
    request(app).post(`/api/orders/${txn._id}/resolve-dispute`)
      .set('Authorization', `Bearer ${seller.token}`).send({ resolution: 'refund' }),
  ]);

  expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
  expect(payments.issueRefund).toHaveBeenCalledTimes(1);
  const after = await Transaction.findById(txn._id).lean();
  expect(after.status).toBe('refunded');
});
