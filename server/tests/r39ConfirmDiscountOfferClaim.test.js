/**
 * R39 — the two remaining /payments/confirm money gaps.
 *
 * R39.1 DISCOUNT NEVER REACHED THE SELLER. create-intent subtracts a
 *   promo/bundle discount from the authorized total, and /confirm compared the
 *   authorized amount against that discounted total — but then recorded the
 *   UNDISCOUNTED breakdown and credited the seller the undiscounted earnings.
 *   The buyer paid 80 for a 100 item whose 20 promo the seller funded, and the
 *   seller was still credited for 100: the platform pays out money it never
 *   collected. The receipt was also self-contradictory (totalPaid full,
 *   cashPaid discounted).
 *
 * R39.2 ACCEPTED OFFERS WERE CONSUMED WITH A READ-THEN-SAVE. Both /confirm and
 *   /confirm-batch read the offer as 'accepted' and later saved
 *   status:'completed' unconditionally. Two checkouts racing on the same
 *   accepted offer both sell at the negotiated price: two transactions, two
 *   labels, two seller credits, one agreement.
 */
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  let labels = 0;
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => {
      labels += 1;
      return {
        trackingNumber: `EZR39${String(labels).padStart(4, '0')}`,
        carrier: 'USPS',
        carrierCode: 'USPS',
        service: 'Ground Advantage',
        trackingUrl: 'https://easypost.test/track',
        labelUrl: 'https://easypost.test/label.pdf',
        labelPdfUrl: 'https://easypost.test/label.pdf',
        cost: 3,
        provider: 'easypost',
        shipmentId: `shp_r39_${labels}_${Date.now()}`,
        rateId: 'rate_r39',
        trackerId: 'trk_r39',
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
const Payout = require('../models/Payout');
const Offer = require('../models/Offer');
const Promo = require('../models/Promo');
const { getJwtSecret } = require('../config/security');
const { calculatePaymentBreakdown } = require('../config/payments');

const JWT_SECRET = getJwtSecret();
const US = {
  fullName: 'R39 Buyer', street1: '39 Discount Way', city: 'Austin',
  state: 'TX', postalCode: '78701', country: 'US', phone: '+15555550391',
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
  title: `R39 ${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  description: 'r39 listing',
  price, currency: 'USD', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 10, shipsFrom: 'US', ...extra,
});

const mockIntent = (buyerId, listingIds, { status = 'succeeded', amount = 0, extraMeta = {} } = {}) => {
  const pi = 'pi_r39_' + Date.now() + Math.random().toString(36).slice(2, 9);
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

const acceptedOffer = async (buyer, seller, listing, price, extra = {}) => Offer.create({
  listing: listing._id, buyer: buyer.user._id, seller: seller.user._id,
  amount: price, status: 'accepted', acceptedPrice: price,
  acceptedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000), ...extra,
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('R39.1 — a promo discount is funded by the seller it belongs to (receipt + credit)', () => {
  test('confirm records the discount and credits the seller on the discounted subtotal', async () => {
    const seller = await makeUser('R39.1 seller', `r39_1_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('R39.1 buyer', `r39_1_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    const promo = await Promo.create({
      code: `R39P${Date.now()}`,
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
    expect(created.body.promoDiscount).toBe(20);
    const paymentIntentId = created.body.paymentIntentId;

    const tc = await request(app).post('/api/payments/test-confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId });
    expect(tc.status).toBe(200);

    const sellerBefore = (await User.findById(seller.user._id)).balance?.pending || 0;

    const res = await request(app).post('/api/payments/confirm')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({ paymentIntentId, listingId: listing._id.toString(), shippingAddress: { ...US } });
    expect(res.status).toBe(200);

    const tx = res.body.transaction;
    const pb = tx.paymentBreakdown;
    const fullBd = calculatePaymentBreakdown(100, 'US', 'US', 0.5);
    const discountedBd = calculatePaymentBreakdown(80, 'US', 'US', 0.5);

    // Receipt: the discount is recorded, not silently baked into cashPaid.
    expect(pb.originalSubtotal).toBe(100);
    expect(pb.discountAmount).toBe(20);
    expect(pb.subtotal).toBe(80);
    expect(tx.itemPrice).toBe(80);
    expect(pb.totalPaid).toBe(round2(fullBd.buyer.totalPaid - 20));
    expect(pb.cashPaid).toBe(pb.totalPaid);
    // The line reconciles: discounted item + shipping + protection = total.
    expect(round2(pb.subtotal + pb.shippingCost + pb.buyerProtectionFee)).toBe(pb.totalPaid);

    // The buyer is charged exactly the authorized (discounted) total.
    expect(global.__mockPaymentIntents[paymentIntentId].amount_captured).toBe(cents(pb.totalPaid));

    // Commission and earnings follow the discounted price. (The boost fee is
    // seller-only, so it is read from the stored ledger, not the buyer view.)
    const storedPb = (await Transaction.findById(tx._id).lean()).paymentBreakdown;
    expect(pb.platformFee).toBe(discountedBd.seller.platformFee);
    expect(pb.sellerEarnings)
      .toBe(round2(80 - storedPb.platformFee - storedPb.boostFee - storedPb.sellerPostageSubsidy));
    expect(storedPb.totalPaid).toBe(round2(fullBd.buyer.totalPaid - 20));
    expect(pb.sellerEarnings).toBeLessThan(fullBd.seller.sellerEarnings);

    // Seller balance and payout mirror the receipt exactly.
    const sellerAfter = (await User.findById(seller.user._id)).balance?.pending || 0;
    expect(round2(sellerAfter - sellerBefore)).toBe(pb.sellerEarnings);
    const payout = await Payout.findOne({ paymentIntentId });
    expect(payout.salePrice).toBe(80);
    expect(payout.commissionAmount).toBe(pb.platformFee);
    expect(payout.payoutAmount).toBe(pb.sellerEarnings);
  });
});

describe('R39.2 — /payments/confirm consumes an accepted offer atomically', () => {
  test('an offer claimed by a concurrent winner can never fund a second purchase', async () => {
    const seller = await makeUser('R39.2 seller', `r39_2_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('R39.2 buyer', `r39_2_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    const offer = await acceptedOffer(buyer, seller, listing, 60);

    // The losing request read the deal while it was still 'accepted'...
    const staleOffer = await Offer.findById(offer._id);
    // ...then the winner committed it.
    const winnerTxn = new mongoose.Types.ObjectId();
    await Offer.updateOne(
      { _id: offer._id },
      { $set: { status: 'completed', transaction: winnerTxn } },
    );

    const bd = calculatePaymentBreakdown(60, 'US', 'US', 0.5);
    const pi = mockIntent(buyer.user._id, [listing._id.toString()], {
      status: 'requires_capture', amount: cents(bd.buyer.totalPaid),
    });
    const sellerBefore = (await User.findById(seller.user._id)).balance?.pending || 0;

    const spy = jest.spyOn(Offer, 'findOne').mockResolvedValue(staleOffer);
    let res;
    try {
      res = await request(app).post('/api/payments/confirm')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ paymentIntentId: pi, listingId: listing._id.toString(), shippingAddress: { ...US } });
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/offer/i);

    // Nothing was committed off the stolen deal.
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': pi })).toBe(0);
    expect(await Payout.countDocuments({ paymentIntentId: pi })).toBe(0);
    const sellerAfter = (await User.findById(seller.user._id)).balance?.pending || 0;
    expect(round2(sellerAfter - sellerBefore)).toBe(0);
    const stillHeld = await Listing.findById(listing._id);
    expect(stillHeld.quantity).toBe(10);
    expect(stillHeld.sold).toBeFalsy();

    // The winner's claim is intact and the buyer's hold was released.
    const offerAfter = await Offer.findById(offer._id);
    expect(offerAfter.status).toBe('completed');
    expect(String(offerAfter.transaction)).toBe(String(winnerTxn));
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
  });
});

describe('R39.3 — /payments/confirm-batch consumes accepted offers atomically', () => {
  test('a stale accepted-offer read cannot overwrite the winner and sell twice', async () => {
    const seller = await makeUser('R39.3 seller', `r39_3_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('R39.3 buyer', `r39_3_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    const offer = await acceptedOffer(buyer, seller, listing, 60);

    const staleOffer = await Offer.findById(offer._id);
    const winnerTxn = new mongoose.Types.ObjectId();
    await Offer.updateOne(
      { _id: offer._id },
      { $set: { status: 'completed', transaction: winnerTxn } },
    );

    const bd = calculatePaymentBreakdown(60, 'US', 'US', 0.5);
    const pi = mockIntent(buyer.user._id, [listing._id.toString()], {
      status: 'requires_capture', amount: cents(bd.buyer.totalPaid),
    });
    const sellerBefore = (await User.findById(seller.user._id)).balance?.pending || 0;

    const spy = jest.spyOn(Offer, 'findById').mockResolvedValue(staleOffer);
    let res;
    try {
      res = await request(app).post('/api/payments/confirm-batch')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          paymentIntentId: pi,
          items: [{ listingId: listing._id.toString(), offerId: offer._id.toString(), quantity: 1 }],
          shippingAddress: { ...US },
        });
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(409);
    expect(res.body.failedItem).toBe(listing._id.toString());

    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': pi })).toBe(0);
    expect(await Payout.countDocuments({ paymentIntentId: pi })).toBe(0);
    const sellerAfter = (await User.findById(seller.user._id)).balance?.pending || 0;
    expect(round2(sellerAfter - sellerBefore)).toBe(0);
    const stillHeld = await Listing.findById(listing._id);
    expect(stillHeld.quantity).toBe(10);
    expect(stillHeld.sold).toBeFalsy();

    const offerAfter = await Offer.findById(offer._id);
    expect(offerAfter.status).toBe('completed');
    expect(String(offerAfter.transaction)).toBe(String(winnerTxn));
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
  });

  test('a conflict on the second deal hands the first claim back', async () => {
    const seller = await makeUser('R39.3c seller', `r39_3c_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('R39.3c buyer', `r39_3c_buyer_${Date.now()}@test.com`);
    const listingA = await makeListing(seller.user, 100);
    const listingB = await makeListing(seller.user, 80);
    const offerA = await acceptedOffer(buyer, seller, listingA, 60);
    const offerB = await acceptedOffer(buyer, seller, listingB, 50);

    // Authorize the real combined-parcel total: create-intent quotes one parcel
    // for both lines, so its amount is the only exact-match authorization.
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

    // The first claim succeeds, the second loses to a concurrent checkout.
    const claimSpy = jest.spyOn(Offer, 'findOneAndUpdate')
      .mockResolvedValueOnce({ _id: offerA._id })
      .mockResolvedValueOnce(null);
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
    }

    expect(res.status).toBe(409);
    expect(res.body.failedItem).toBe(listingB._id.toString());
    // No half-consumed checkout: both deals are still buyable.
    expect((await Offer.findById(offerA._id)).status).toBe('accepted');
    expect((await Offer.findById(offerB._id)).status).toBe('accepted');
    expect(await Transaction.countDocuments({ 'paymentBreakdown.paymentIntentId': pi })).toBe(0);
    expect(global.__mockPaymentIntents[pi].status).toBe('canceled');
    expect((await Listing.findById(listingA._id)).quantity).toBe(10);
    expect((await Listing.findById(listingB._id)).quantity).toBe(10);
  });

  test('a successful batch purchase still stamps the offer with its transaction', async () => {
    const seller = await makeUser('R39.3b seller', `r39_3b_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('R39.3b buyer', `r39_3b_buyer_${Date.now()}@test.com`);
    const listing = await makeListing(seller.user, 100);
    const offer = await acceptedOffer(buyer, seller, listing, 60);

    const bd = calculatePaymentBreakdown(60, 'US', 'US', 0.5);
    const pi = mockIntent(buyer.user._id, [listing._id.toString()], {
      status: 'requires_capture', amount: cents(bd.buyer.totalPaid),
    });

    const res = await request(app).post('/api/payments/confirm-batch')
      .set('Authorization', `Bearer ${buyer.token}`)
      .send({
        paymentIntentId: pi,
        items: [{ listingId: listing._id.toString(), offerId: offer._id.toString(), quantity: 1 }],
        shippingAddress: { ...US },
      });

    expect(res.status).toBe(201);
    const txnId = res.body.transactions[0]._id;
    const offerAfter = await Offer.findById(offer._id);
    expect(offerAfter.status).toBe('completed');
    expect(String(offerAfter.transaction)).toBe(String(txnId));
  });
});
