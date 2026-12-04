/**
 * R40 — the promo a /payments/confirm checkout honours must also be CONSUMED,
 * and the receipt must agree with the captured amount in every currency.
 *
 * R40.1 A limited promo was discountable but never spent. create-intent only
 *   ADVISES that the code is still valid, and unlike /confirm-batch (and
 *   /api/cart/checkout) the single-item confirm never reserved a use. Two
 *   checkouts could both take the last use of a `usageLimit: 1` code, so the
 *   seller-funded discount was given away more times than the seller allowed
 *   and usageCount stayed at 0 forever.
 *
 * R40.2 The reservation must be handed back when the checkout fails after it.
 *   A promo use consumed by an order that never happened silently burns the
 *   buyer's code.
 *
 * R40.3 A non-USD promo receipt disagreed with the card capture. The parity
 *   figure subtracted a USD discount from a local-currency total BEFORE
 *   converting ("€117 - $20"), while the receipt converted the discount first
 *   ("€117 - €18.40"). The buyer's card was captured at one number and the
 *   order page showed another.
 */
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  let labels = 0;
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => {
      labels += 1;
      return {
        trackingNumber: `EZR40${String(labels).padStart(4, '0')}`,
        carrier: 'USPS',
        carrierCode: 'USPS',
        service: 'Ground Advantage',
        trackingUrl: 'https://easypost.test/track',
        labelUrl: 'https://easypost.test/label.pdf',
        labelPdfUrl: 'https://easypost.test/label.pdf',
        cost: 3,
        provider: 'easypost',
        shipmentId: `shp_r40_${labels}_${Date.now()}`,
        rateId: 'rate_r40',
        trackerId: 'trk_r40',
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
const Transaction = require('../models/Transaction');
const Promo = require('../models/Promo');
const { getJwtSecret } = require('../config/security');
const { calculatePaymentBreakdown } = require('../config/payments');
const { toUsdCents, convertPrice } = require('../config/currencies');

const JWT_SECRET = getJwtSecret();
const US = {
  fullName: 'R40 Buyer', street1: '40 Discount Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550401',
};
const DE = {
  fullName: 'R40 Kaeufer', street1: 'Discountstrasse 40', city: 'Berlin',
  state: 'BE', postalCode: '10115', country: 'DE', phone: '+49304040',
};

const round2 = (n) => Math.round(n * 100) / 100;
const cents = (n) => Math.round(n * 100);

const makeUser = async (name, email, address = US, country = 'US', currency = 'USD') => {
  const user = await User.create({
    name, email, password: 'password123', country, currency,
    emailVerified: true, authProvider: 'email',
    shippingAddress: { ...address },
  });
  const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
  return { user, token };
};

const makeListing = (seller, price = 100, extra = {}) => Listing.create({
  title: `R40 ${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  description: 'r40 listing',
  price, currency: 'USD', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 10, shipsFrom: 'US', ...extra,
});

const mockIntent = (buyerId, listingIds, { status = 'requires_capture', amount = 0, extraMeta = {} } = {}) => {
  const pi = 'pi_r40_' + Date.now() + Math.random().toString(36).slice(2, 9);
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  global.__mockPaymentIntents[pi] = {
    id: pi, status, amount, currency: 'usd',
    metadata: {
      buyerId: buyerId.toString(),
      itemIds: listingIds.join(','),
      totalUnits: '1',
      ...extraMeta,
    },
  };
  return pi;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('R40.1 — /payments/confirm claims a promo use atomically', () => {
  test('a one-use promo cannot be spent by a second confirmed checkout', async () => {
    const seller = await makeUser('R40.1 seller', `r40_1_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('R40.1 buyer', `r40_1_buyer_${Date.now()}@test.com`);
    const listingA = await makeListing(seller.user, 100);
    const listingB = await makeListing(seller.user, 60);
    const promo = await Promo.create({
      code: `R40P${Date.now()}`,
      seller: seller.user._id,
      discountType: 'fixed',
      discountValue: 20,
      usageLimit: 1,
      isActive: true,
    });

    const first = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        items: [{ listingId: listingA._id.toString() }],
        shippingAddress: { ...US }, buyerCountry: 'US', promoCode: promo.code,
      });
    expect(first.status).toBe(200);
    expect(first.body.promoDiscount).toBe(20);
    const piA = first.body.paymentIntentId;
    expect((await request(app).post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: piA })).status).toBe(200);

    // Both intents exist before either checkout: create-intent's availability
    // check is advisory, so only the claim at confirm can stop the second.
    const second = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        items: [{ listingId: listingB._id.toString() }],
        shippingAddress: { ...US }, buyerCountry: 'US', promoCode: promo.code,
      });
    expect(second.status).toBe(200);
    expect(second.body.promoDiscount).toBe(20);
    const piB = second.body.paymentIntentId;
    expect((await request(app).post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: piB })).status).toBe(200);

    const confirmed = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: piA, listingId: listingA._id.toString(), shippingAddress: { ...US } });
    expect(confirmed.status).toBe(200);
    // One confirmed order == one use, not zero.
    expect((await Promo.findById(promo._id).lean()).usageCount).toBe(1);

    const blocked = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: piB, listingId: listingB._id.toString(), shippingAddress: { ...US } });

    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toMatch(/usage limit/i);
    expect(blocked.body.paymentReleased).toBe(true);
    // No second order and no second capture off the same single use.
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': piB })).toBe(0);
    expect(global.__mockPaymentIntents[piB].amount_captured || 0).toBe(0);
    expect(global.__mockPaymentIntents[piB].status).toBe('canceled');
    expect((await Listing.findById(listingB._id)).quantity).toBe(10);
    expect((await Promo.findById(promo._id).lean()).usageCount).toBe(1);
  });

  test('a checkout that fails after the claim hands the promo use back', async () => {
    const seller = await makeUser('R40.2 seller', `r40_2_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('R40.2 buyer', `r40_2_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    const promo = await Promo.create({
      code: `R40F${Date.now()}`,
      seller: seller.user._id,
      discountType: 'fixed',
      discountValue: 15,
      usageLimit: 5,
      isActive: true,
    });

    const created = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        items: [{ listingId: listing._id.toString() }],
        shippingAddress: { ...US }, buyerCountry: 'US', promoCode: promo.code,
      });
    expect(created.status).toBe(200);
    const pi = created.body.paymentIntentId;
    expect((await request(app).post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: pi })).status).toBe(200);

    const spy = jest.spyOn(Transaction, 'create').mockRejectedValueOnce(new Error('order write failed'));
    let res;
    try {
      res = await request(app).post('/api/payments/confirm')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ paymentIntentId: pi, listingId: listing._id.toString(), shippingAddress: { ...US } });
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(500);
    // The buyer never got the order, so the seller's use must survive.
    expect((await Promo.findById(promo._id).lean()).usageCount).toBe(0);
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': pi })).toBe(0);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
    expect((await Listing.findById(listing._id)).quantity).toBe(10);
  });

  test('an exhausted promo is rejected before any shipping label is bought', async () => {
    const seller = await makeUser('R40.6 seller', `r40_6_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('R40.6 buyer', `r40_6_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    // The buyer authorized while the code was still available (create-intent's
    // check is advisory); a parallel checkout takes the last use first.
    const promo = await Promo.create({
      code: `R40X${Date.now()}`,
      seller: seller.user._id,
      discountType: 'fixed',
      discountValue: 20,
      usageLimit: 1,
      usageCount: 1,
      isActive: true,
    });

    const bd = calculatePaymentBreakdown(100, 'US', 'US', 0.5, 1);
    const pi = mockIntent(buyer.user._id, [listing._id.toString()], {
      amount: toUsdCents(round2(bd.buyer.totalPaid - 20), 'USD'),
      extraMeta: {
        appliedPromoId: promo._id.toString(),
        promoSellerId: seller.user._id.toString(),
        promoDiscount: '20',
        bundleDiscount: '0',
      },
    });

    const easypost = require('../services/easypostService');
    easypost.createShippingLabel.mockClear();

    const res = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: pi, listingId: listing._id.toString(), shippingAddress: { ...US } });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/usage limit/i);
    expect(res.body.paymentReleased).toBe(true);
    // The reservation happens BEFORE postage: an order that can never be
    // discounted must not buy (and immediately refund) a carrier label.
    expect(easypost.createShippingLabel).not.toHaveBeenCalled();
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': pi })).toBe(0);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
    expect((await Promo.findById(promo._id).lean()).usageCount).toBe(1);
    expect((await Listing.findById(listing._id)).quantity).toBe(10);
  });
});

describe('R40.3 — a non-USD promo receipt agrees with the captured amount', () => {
  test('the euro receipt total is exactly what the card was captured for', async () => {
    const seller = await makeUser('R40.3 seller', `r40_3_seller_${Date.now()}@test.com`, DE, 'DE', 'EUR');
    const buyer = await makeUser('R40.3 buyer', `r40_3_buyer_${Date.now()}@test.com`, DE, 'DE', 'EUR');
    const listing = await makeListing(seller.user, 100, { currency: 'EUR', shipsFrom: 'DE' });
    const promo = await Promo.create({
      code: `R40E${Date.now()}`,
      seller: seller.user._id,
      discountType: 'fixed',
      discountValue: 20, // USD — the settlement currency of promo values
      isActive: true,
    });

    const fullBd = calculatePaymentBreakdown(100, 'DE', 'DE', 0.5, 1);
    // create-intent cannot subtract a USD discount from a EUR total, so a
    // non-USD cart is authorized for its full USD value and capture applies it.
    const pi = mockIntent(buyer.user._id, [listing._id.toString()], {
      amount: toUsdCents(fullBd.buyer.totalPaid, 'EUR'),
      extraMeta: {
        appliedPromoId: promo._id.toString(),
        promoSellerId: seller.user._id.toString(),
        promoDiscount: '20',
        bundleDiscount: '0',
      },
    });

    const res = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: pi, listingId: listing._id.toString(), shippingAddress: { ...DE } });
    expect(res.status).toBe(200);

    const pb = res.body.transaction.paymentBreakdown;
    // The receipt is in euros: $20 at the platform rate is €18.40.
    expect(res.body.transaction.currency).toBe('EUR');
    expect(pb.originalSubtotal).toBe(100);
    expect(pb.discountAmount).toBe(convertPrice(20, 'EUR'));
    expect(pb.subtotal).toBe(round2(100 - convertPrice(20, 'EUR')));
    expect(pb.totalPaid).toBe(round2(fullBd.buyer.totalPaid - convertPrice(20, 'EUR')));

    // …and the card was captured for exactly that receipt total, in USD.
    const captured = global.__mockPaymentIntents[pi].amount_captured;
    expect(captured).toBe(toUsdCents(pb.totalPaid, 'EUR'));
    expect(captured).toBeLessThan(toUsdCents(fullBd.buyer.totalPaid, 'EUR'));
    // Not "€117 minus $20": subtracting 20 face-value units before converting
    // over-charged the buyer by the rate difference.
    expect(captured).not.toBe(toUsdCents(round2(fullBd.buyer.totalPaid - 20), 'EUR'));
  });
});
