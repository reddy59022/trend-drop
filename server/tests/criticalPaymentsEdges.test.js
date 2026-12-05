/**
 * Critical-payments edge coverage (gate: `npm run test:coverage:critical`).
 *
 * The critical coverage gate pins `routes/payments.js` at 100% lines, so every
 * money branch in that route needs a suite in the gate's file list. The R39 and
 * R40 suites cover the offer-claim and promo-claim conflict paths; this suite
 * covers the remaining refusals and discount-ownership branches that decide
 * whether a buyer is charged, and whether a seller funds a discount:
 *
 * CE.1 create-intent refuses an exhausted promo before it mints an intent, so a
 *      buyer can never authorize (and be held for) a total the code no longer
 *      grants.
 * CE.2 confirm refuses an intent bound to a different buyer, so a cheap (or
 *      someone else's) authorization can never capture an expensive listing.
 * CE.3 bundle-discount metadata that is not JSON never crashes the checkout and
 *      never grants an unowned discount: with no ownership map the historical
 *      whole-intent behaviour is kept, while an ownership map that names other
 *      sellers grants nothing to this seller's line.
 * CE.4 a corrupted promo reference refuses the checkout with the hold released
 *      instead of charging full price.
 * CE.5 a failure after an accepted offer was claimed hands the deal back, so a
 *      buyer who was not charged can still buy at the negotiated price.
 */
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  let labels = 0;
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => {
      labels += 1;
      return {
        trackingNumber: `EZCE${String(labels).padStart(4, '0')}`,
        carrier: 'USPS',
        carrierCode: 'USPS',
        service: 'Ground Advantage',
        trackingUrl: 'https://easypost.test/track',
        labelUrl: 'https://easypost.test/label.pdf',
        labelPdfUrl: 'https://easypost.test/label.pdf',
        cost: 3,
        provider: 'easypost',
        shipmentId: `shp_ce_${labels}_${Date.now()}`,
        rateId: 'rate_ce',
        trackerId: 'trk_ce',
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
const Offer = require('../models/Offer');
const Promo = require('../models/Promo');
const { getJwtSecret } = require('../config/security');
const { calculatePaymentBreakdown } = require('../config/payments');
const { toUsdCents, convertPrice } = require('../config/currencies');

const JWT_SECRET = getJwtSecret();
const US = {
  fullName: 'CE Buyer', street1: '5 Edge Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550505',
};

const round2 = (n) => Math.round(n * 100) / 100;
const cents = (n) => Math.round(n * 100);

const makeUser = async (name, email) => {
  const user = await User.create({
    name, email, password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email',
    shippingAddress: { ...US },
  });
  const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
  return { user, token };
};

const makeListing = (seller, price = 100, extra = {}) => Listing.create({
  title: `CE ${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  description: 'edge listing',
  price, currency: 'USD', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 10, shipsFrom: 'US', ...extra,
});

const mockIntent = (buyerId, listingIds, { status = 'requires_capture', amount = 0, extraMeta = {} } = {}) => {
  const pi = 'pi_ce_' + Date.now() + Math.random().toString(36).slice(2, 9);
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

const acceptedOffer = async (buyer, seller, listing, price) => Offer.create({
  listing: listing._id, buyer: buyer.user._id, seller: seller.user._id,
  amount: price, status: 'accepted', acceptedPrice: price,
  acceptedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('CE.1 — create-intent refuses an exhausted promo before authorizing', () => {
  test('an already-spent one-use code is a 400 and mints no intent', async () => {
    const seller = await makeUser('CE.1 seller', `ce_1_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('CE.1 buyer', `ce_1_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    const promo = await Promo.create({
      code: `CE${Date.now()}`,
      seller: seller.user._id,
      discountType: 'fixed',
      discountValue: 20,
      usageLimit: 1,
      usageCount: 1,
      isActive: true,
    });

    const res = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        items: [{ listingId: listing._id.toString() }],
        shippingAddress: { ...US }, buyerCountry: 'US', promoCode: promo.code,
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/usage limit/i);
    // Nothing was authorized, so no hold exists to release later.
    expect(res.body.paymentIntentId).toBeFalsy();
    expect((await Promo.findById(promo._id).lean()).usageCount).toBe(1);
  });
});

describe('CE.2 — confirm refuses an intent bound to another buyer', () => {
  test('capturing someone else\'s authorization is a 403 and charges nothing', async () => {
    const seller = await makeUser('CE.2 seller', `ce_2_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('CE.2 buyer', `ce_2_buyer_${Date.now()}@test.com`);
    const other = await makeUser('CE.2 other', `ce_2_other_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);

    const bd = calculatePaymentBreakdown(100, 'US', 'US', 0.5);
    const pi = mockIntent(other.user._id, [listing._id.toString()], {
      amount: cents(bd.buyer.totalPaid),
    });

    const res = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: pi, listingId: listing._id.toString(), shippingAddress: { ...US } });

    expect(res.status).toBe(403);
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': pi })).toBe(0);
    // The other buyer's hold is untouched.
    expect(global.__mockPaymentIntents[pi].status).toBe('requires_capture');
    expect((await Listing.findById(listing._id)).quantity).toBe(10);
  });
});

describe('CE.3 — bundle discount metadata cannot grant an unowned discount', () => {
  test('unparseable ownership metadata keeps the historical whole-intent discount', async () => {
    const seller = await makeUser('CE.3a seller', `ce_3a_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('CE.3a buyer', `ce_3a_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);

    const fullBd = calculatePaymentBreakdown(100, 'US', 'US', 0.5);
    const pi = mockIntent(buyer.user._id, [listing._id.toString()], {
      amount: toUsdCents(round2(fullBd.buyer.totalPaid - 5), 'USD'),
      extraMeta: { bundleDiscount: '5', bundleDiscountBySeller: '{not-json' },
    });

    const res = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: pi, listingId: listing._id.toString(), shippingAddress: { ...US } });

    expect(res.status).toBe(200);
    // == $5, converted into the listing currency (USD here).
    expect(res.body.transaction.paymentBreakdown.discountAmount).toBe(convertPrice(5, 'USD'));
    expect(res.body.transaction.paymentBreakdown.totalPaid)
      .toBe(round2(fullBd.buyer.totalPaid - 5));
  });

  test('an ownership map that names only other sellers grants this line nothing', async () => {
    const seller = await makeUser('CE.3b seller', `ce_3b_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('CE.3b buyer', `ce_3b_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    const otherSellerId = new mongoose.Types.ObjectId().toString();

    const fullBd = calculatePaymentBreakdown(100, 'US', 'US', 0.5);
    const pi = mockIntent(buyer.user._id, [listing._id.toString()], {
      amount: toUsdCents(fullBd.buyer.totalPaid, 'USD'),
      extraMeta: {
        bundleDiscount: '5',
        bundleDiscountBySeller: JSON.stringify({ [otherSellerId]: 5 }),
      },
    });

    const res = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: pi, listingId: listing._id.toString(), shippingAddress: { ...US } });

    expect(res.status).toBe(200);
    // This seller funded none of the bundle, so their line carries no discount.
    expect(res.body.transaction.paymentBreakdown.discountAmount).toBeFalsy();
    expect(res.body.transaction.paymentBreakdown.totalPaid).toBe(fullBd.buyer.totalPaid);
  });
});

describe('CE.4 — a corrupted promo reference refuses the checkout', () => {
  test('an unparseable promo id releases the hold instead of charging full price', async () => {
    const seller = await makeUser('CE.4 seller', `ce_4_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('CE.4 buyer', `ce_4_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);

    const fullBd = calculatePaymentBreakdown(100, 'US', 'US', 0.5);
    const pi = mockIntent(buyer.user._id, [listing._id.toString()], {
      amount: toUsdCents(round2(fullBd.buyer.totalPaid - 5), 'USD'),
      extraMeta: { promoDiscount: '5', appliedPromoId: 'not-an-object-id' },
    });

    const res = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId: pi, listingId: listing._id.toString(), shippingAddress: { ...US } });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/promo/i);
    expect(res.body.paymentReleased).toBe(true);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': pi })).toBe(0);
  });
});

describe('CE.6 — an ambiguous promo is refused, not guessed', () => {
  test('one code owned by two cart sellers is a 409 and mints no intent', async () => {
    const sellerA = await makeUser('CE.6a seller', `ce_6a_seller_${Date.now()}@test.com`);
    const sellerB = await makeUser('CE.6b seller', `ce_6b_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('CE.6 buyer', `ce_6_buyer_${Date.now()}@test.com`);
    const listingA = await makeListing(sellerA.user, 50);
    const listingB = await makeListing(sellerB.user, 50);
    const code = `CE6${Date.now()}`;
    // Legacy duplicate rows: picking one by database order would silently
    // discount the other seller's line with a code it never issued.
    await Promo.create({ code, seller: sellerA.user._id, discountType: 'fixed', discountValue: 5, isActive: true });
    await Promo.create({ code, seller: sellerB.user._id, discountType: 'fixed', discountValue: 5, isActive: true });

    const res = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        items: [{ listingId: listingA._id.toString() }, { listingId: listingB._id.toString() }],
        shippingAddress: { ...US }, buyerCountry: 'US', promoCode: code,
      });

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/more than one seller/i);
    expect(res.body.paymentIntentId).toBeFalsy();
  });
});

describe('CE.7 — a rollback write failure cannot turn a refusal into a charge', () => {
  test('a batch that cannot hand its first claim back still cancels the intent', async () => {
    const seller = await makeUser('CE.7 seller', `ce_7_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('CE.7 buyer', `ce_7_buyer_${Date.now()}@test.com`);
    const listingA = await makeListing(seller.user, 100);
    const listingB = await makeListing(seller.user, 80);
    const offerA = await acceptedOffer(buyer, seller, listingA, 60);
    const offerB = await acceptedOffer(buyer, seller, listingB, 50);

    const created = await request(app).post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        items: [
          { listingId: listingA._id.toString(), offerId: offerA._id.toString() },
          { listingId: listingB._id.toString(), offerId: offerB._id.toString() },
        ],
        shippingAddress: { ...US }, buyerCountry: 'US',
      });
    expect(created.status).toBe(200);
    const pi = created.body.paymentIntentId;
    global.__mockPaymentIntents[pi].status = 'requires_capture';

    const claimSpy = jest.spyOn(Offer, 'findOneAndUpdate')
      .mockResolvedValueOnce({ _id: offerA._id })
      .mockResolvedValueOnce(null);
    // The hand-back write itself fails (a transient DB error).
    const rollbackSpy = jest.spyOn(Offer, 'updateOne').mockRejectedValue(new Error('rollback write failed'));
    let res;
    try {
      res = await request(app).post('/api/payments/confirm-batch')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          paymentIntentId: pi,
          items: [
            { listingId: listingA._id.toString(), offerId: offerA._id.toString(), quantity: 1 },
            { listingId: listingB._id.toString(), offerId: offerB._id.toString(), quantity: 1 },
          ],
          shippingAddress: { ...US },
        });
    } finally {
      claimSpy.mockRestore();
      rollbackSpy.mockRestore();
    }

    expect(res.status).toBe(409);
    // The buyer was never charged, so a lost rollback cannot leave them short.
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': pi })).toBe(0);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
  });

  test('a single confirm that cannot hand its claim back still cancels the intent', async () => {
    const seller = await makeUser('CE.7b seller', `ce_7b_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('CE.7b buyer', `ce_7b_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    const offer = await acceptedOffer(buyer, seller, listing, 60);

    const bd = calculatePaymentBreakdown(60, 'US', 'US', 0.5);
    const pi = mockIntent(buyer.user._id, [listing._id.toString()], {
      amount: cents(bd.buyer.totalPaid),
    });

    const createSpy = jest.spyOn(Transaction, 'create').mockRejectedValueOnce(new Error('order write failed'));
    const rollbackSpy = jest.spyOn(Offer, 'updateOne').mockRejectedValue(new Error('rollback write failed'));
    let res;
    try {
      res = await request(app).post('/api/payments/confirm')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          paymentIntentId: pi,
          listingId: listing._id.toString(),
          offerId: offer._id.toString(),
          shippingAddress: { ...US },
        });
    } finally {
      createSpy.mockRestore();
      rollbackSpy.mockRestore();
    }

    expect(res.status).toBe(500);
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': pi })).toBe(0);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
  });
});

describe('CE.5 — a failed checkout hands a claimed offer back', () => {
  test('a write failure after the claim leaves the deal buyable', async () => {
    const seller = await makeUser('CE.5 seller', `ce_5_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('CE.5 buyer', `ce_5_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    const offer = await acceptedOffer(buyer, seller, listing, 60);

    const bd = calculatePaymentBreakdown(60, 'US', 'US', 0.5);
    const pi = mockIntent(buyer.user._id, [listing._id.toString()], {
      amount: cents(bd.buyer.totalPaid),
    });

    const spy = jest.spyOn(Transaction, 'create').mockRejectedValueOnce(new Error('order write failed'));
    let res;
    try {
      res = await request(app).post('/api/payments/confirm')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          paymentIntentId: pi,
          listingId: listing._id.toString(),
          offerId: offer._id.toString(),
          shippingAddress: { ...US },
        });
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(500);
    expect((await Offer.findById(offer._id)).status).toBe('accepted');
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': pi })).toBe(0);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
    expect((await Listing.findById(listing._id)).quantity).toBe(10);
  });
});
