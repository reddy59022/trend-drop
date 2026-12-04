/**
 * R41 — POST /api/transactions/batch authorized the WRONG money.
 *
 * R41.1 CURRENCY: the endpoint summed each line's face value in the listing's
 *   own currency and sent that number to Stripe as USD. A €117 order put a
 *   $117 hold on the card (8% short, and every confirm then failed the amount
 *   gate), while an MXN or JPY order held 17x-1300x the real USD price.
 *
 * R41.2 ONE PARCEL: shipping was quoted per listing line, so two items from the
 *   same seller at the same origin paid two carrier charges for one parcel —
 *   the exact behaviour /payments/create-intent and confirm-batch already fixed.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const { getJwtSecret } = require('../config/security');
const { toUsdCents } = require('../config/currencies');

const JWT_SECRET = getJwtSecret();
const US = {
  fullName: 'R41 Buyer', street1: '41 Batch Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550411',
};
const DE = {
  fullName: 'R41 Kaeufer', street1: 'Batchstrasse 41', city: 'Berlin',
  state: 'BE', postalCode: '10115', country: 'DE', phone: '+49304141',
};

const round2 = (n) => Math.round(n * 100) / 100;

const makeUser = async (name, email, address = US, country = 'US', currency = 'USD') => {
  const user = await User.create({
    name, email, password: 'password123', country, currency,
    emailVerified: true, authProvider: 'email',
    shippingAddress: { ...address },
  });
  const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
  return { user, token };
};

const makeListing = (seller, price, extra = {}) => Listing.create({
  title: `R41 ${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  description: 'r41 listing',
  price, currency: 'USD', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 10, shipsFrom: 'US', ...extra,
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('R41.1 — the legacy batch hold is the USD value of the order', () => {
  test('a euro batch authorizes the converted total, not the face value', async () => {
    const seller = await makeUser('R41.1 seller', `r41_1_seller_${Date.now()}@test.com`, DE, 'DE', 'EUR');
    const buyer = await makeUser('R41.1 buyer', `r41_1_buyer_${Date.now()}@test.com`, DE, 'DE', 'EUR');
    const listing = await makeListing(seller.user, 100, { currency: 'EUR', shipsFrom: 'DE' });

    const res = await request(app).post('/api/transactions/batch')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        items: [{ listingId: listing._id.toString(), quantity: 1 }],
        shippingAddress: { ...DE }, buyerCountry: 'DE',
      });

    expect(res.status).toBe(200);
    const line = res.body.items[0].breakdown.buyer;
    const expectedCents = toUsdCents(line.totalPaid, 'EUR');

    // The card is charged in USD: the hold is the euro order's dollar value.
    expect(global.__mockPaymentIntents[res.body.paymentIntentId].amount).toBe(expectedCents);
    expect(res.body.totalAmount).toBe(expectedCents / 100);
    expect(res.body.currency).toBe('USD');
    // Never the euro face value dressed up as dollars.
    expect(global.__mockPaymentIntents[res.body.paymentIntentId].amount).not.toBe(Math.round(line.totalPaid * 100));
  });
});

describe('R41.2 — same-seller lines share one parcel charge', () => {
  test('two items from one seller are quoted as one shipment', async () => {
    const seller = await makeUser('R41.2 seller', `r41_2_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('R41.2 buyer', `r41_2_buyer_${Date.now()}@test.com`);
    const listingA = await makeListing(seller.user, 40);
    const listingB = await makeListing(seller.user, 40);

    const combined = await request(app).post('/api/transactions/batch')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        items: [
          { listingId: listingA._id.toString(), quantity: 1 },
          { listingId: listingB._id.toString(), quantity: 1 },
        ],
        shippingAddress: { ...US }, buyerCountry: 'US',
      });
    expect(combined.status).toBe(200);

    const charges = combined.body.items.map((item) => item.breakdown.buyer.shippingCost);
    // One label for one parcel: exactly one line carries the postage.
    expect(charges.filter((charge) => charge > 0)).toHaveLength(1);
    expect(charges.reduce((sum, charge) => sum + charge, 0)).toBeGreaterThan(0);

    // The receipt sums to the authorized hold.
    const receiptCents = combined.body.items.reduce(
      (sum, item) => sum + toUsdCents(item.breakdown.buyer.totalPaid, 'USD'),
      0,
    );
    expect(global.__mockPaymentIntents[combined.body.paymentIntentId].amount).toBe(receiptCents);
    expect(combined.body.totalAmount).toBe(round2(receiptCents / 100));

    // …and never a second carrier charge for the same parcel.
    const singleShipping = [];
    for (const listing of [listingA, listingB]) {
      const one = await request(app).post('/api/transactions/batch')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ items: [{ listingId: listing._id.toString(), quantity: 1 }], shippingAddress: { ...US }, buyerCountry: 'US' });
      expect(one.status).toBe(200);
      singleShipping.push(one.body.items[0].breakdown.buyer.shippingCost);
    }
    const combinedCharge = charges.reduce((sum, charge) => sum + charge, 0);
    expect(combinedCharge).toBeLessThanOrEqual(round2(singleShipping[0] + singleShipping[1]));
  });
});
