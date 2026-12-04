/**
 * R43 — promo identity on the receipt must match the money.
 *
 * R43.1 The single-item /payments/confirm applied a promo discount but recorded
 *   NO promo identity at all: `promoId` was null and `promoDiscount`/`promoCode`
 *   stayed at their defaults, so the buyer's receipt showed an unexplained
 *   discount and no audit trail tied the sale to the code that priced it.
 *
 * R43.2 /payments/confirm-batch stamped the intent's `appliedPromoId` on EVERY
 *   line of the cart. A promo that belongs to (and only discounts) seller A
 *   therefore appeared on seller B's sale record, where no promo money moved —
 *   attributing another seller's discount to a sale that never received it.
 */
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  let labels = 0;
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => {
      labels += 1;
      return {
        trackingNumber: `EZR43${String(labels).padStart(4, '0')}`,
        carrier: 'USPS',
        carrierCode: 'USPS',
        service: 'Ground Advantage',
        trackingUrl: 'https://easypost.test/track',
        labelUrl: 'https://easypost.test/label.pdf',
        labelPdfUrl: 'https://easypost.test/label.pdf',
        cost: 3,
        provider: 'easypost',
        shipmentId: `shp_r43_${labels}_${Date.now()}`,
        rateId: 'rate_r43',
        trackerId: 'trk_r43',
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

const JWT_SECRET = getJwtSecret();
const US = {
  fullName: 'R43 Buyer', street1: '43 Promo Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550431',
};

const round2 = (n) => Math.round(n * 100) / 100;

const makeUser = async (name, email) => {
  const user = await User.create({
    name, email, password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email',
    shippingAddress: { ...US },
  });
  const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
  return { user, token };
};

const makeListing = (seller, price = 100) => Listing.create({
  title: `R43 ${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  description: 'r43 listing',
  price, currency: 'USD', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 10, shipsFrom: 'US',
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('R43.1 — the single-item receipt names the promo that priced it', () => {
  test('promoId, promoDiscount and promoCode are recorded with the discount', async () => {
    const seller = await makeUser('R43.1 seller', `r43_1_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('R43.1 buyer', `r43_1_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    const promo = await Promo.create({
      code: `R43P${Date.now()}`,
      seller: seller.user._id,
      discountType: 'fixed',
      discountValue: 20,
      isActive: true,
    });

    const created = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        items: [{ listingId: listing._id.toString() }],
        shippingAddress: { ...US }, buyerCountry: 'US', promoCode: promo.code,
      });
    expect(created.status).toBe(200);
    const paymentIntentId = created.body.paymentIntentId;
    expect((await request(app).post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId })).status).toBe(200);

    const res = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId, listingId: listing._id.toString(), shippingAddress: { ...US } });
    expect(res.status).toBe(200);

    const txn = await Transaction.findById(res.body.transaction._id).lean();
    expect(String(txn.promoId)).toBe(String(promo._id));
    expect(txn.paymentBreakdown.promoDiscount).toBe(20);
    expect(txn.paymentBreakdown.bundleDiscount).toBe(0);
    expect(txn.paymentBreakdown.promoCode).toBe(promo.code);
    // The split still reconciles with the total discount on the receipt.
    expect(round2(
      txn.paymentBreakdown.promoDiscount + txn.paymentBreakdown.bundleDiscount,
    )).toBe(txn.paymentBreakdown.discountAmount);
  });
});

describe('R43.2 — a promo is only stamped on the lines it actually discounted', () => {
  test('the other seller in a two-seller cart gets no promo attribution', async () => {
    const sellerA = await makeUser('R43.2 seller A', `r43_2a_${Date.now()}@test.com`);
    const sellerB = await makeUser('R43.2 seller B', `r43_2b_${Date.now()}@test.com`);
    const buyer = await makeUser('R43.2 buyer', `r43_2_buyer_${Date.now()}@test.com`);
    const listingA = await makeListing(sellerA.user, 100);
    const listingB = await makeListing(sellerB.user, 100);
    const promo = await Promo.create({
      code: `R43X${Date.now()}`,
      seller: sellerA.user._id,
      discountType: 'fixed',
      discountValue: 20,
      isActive: true,
    });

    const created = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        items: [
          { listingId: listingA._id.toString(), quantity: 1 },
          { listingId: listingB._id.toString(), quantity: 1 },
        ],
        shippingAddress: { ...US }, buyerCountry: 'US', promoCode: promo.code,
      });
    expect(created.status).toBe(200);
    expect(created.body.promoDiscount).toBe(20);
    const paymentIntentId = created.body.paymentIntentId;
    expect((await request(app).post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId })).status).toBe(200);

    const res = await request(app).post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        paymentIntentId,
        items: [
          { listingId: listingA._id.toString(), quantity: 1 },
          { listingId: listingB._id.toString(), quantity: 1 },
        ],
        shippingAddress: { ...US },
      });
    expect(res.status).toBe(201);

    const txns = await Transaction.find({ 'paymentBreakdown.paymentIntentId': paymentIntentId }).lean();
    expect(txns).toHaveLength(2);
    const byListing = new Map(txns.map((t) => [String(t.listing), t]));
    const txnA = byListing.get(String(listingA._id));
    const txnB = byListing.get(String(listingB._id));

    // Seller A's line carries the code and the money.
    expect(String(txnA.promoId)).toBe(String(promo._id));
    expect(txnA.paymentBreakdown.promoDiscount).toBe(20);
    expect(txnA.paymentBreakdown.promoCode).toBe(promo.code);
    expect(txnA.paymentBreakdown.discountAmount).toBe(20);

    // Seller B's line received none of it and must not claim it.
    expect(txnB.paymentBreakdown.discountAmount).toBe(0);
    expect(txnB.paymentBreakdown.promoDiscount).toBe(0);
    expect(txnB.paymentBreakdown.promoCode).toBe('');
    expect(txnB.promoId).toBeNull();
  });
});
