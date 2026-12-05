/**
 * R66 — payout reporting, shop-boost and carrier-event defects.
 *
 * Each test fails against the code before this round:
 *
 * R66.1 The payout dashboard detected "completed sales without a payout record"
 *   by comparing `payout.transaction.toString()` with a transaction id. The ref
 *   was POPULATED, and Mongoose's Document#toString() returns its inspect()
 *   string, so EVERY completed sale looked like an orphan: its seller earnings
 *   were counted twice in pendingAmount/pendingFromTransactions and
 *   salesWithoutPayoutRecord.
 *
 * R66.2 Refunded/failed payouts were summed into totalSales, totalCommission
 *   and totalPayouts, so money that went back to the buyer kept being reported
 *   as sales volume and as cash still owed to the seller.
 *
 * R66.3 A completed sale whose listing was removed answered 500 (TypeError on
 *   `transaction.listing._id`) on both payout endpoints: the seller's cash-out
 *   was permanently stuck with no explanation instead of a clear 409.
 *
 * R66.4 The commission fallback used today's 8% even when the sale stored a
 *   discounted `platformFeePercent`, so the payout record contradicted the fee
 *   the seller was actually charged (salePrice − commission ≠ payoutAmount).
 *
 * R66.5 Renewing a live shop boost reset endDate to now+days, destroying the
 *   unused paid remainder; the find-then-create also raced on the unique seller
 *   index and answered E11000 as a 500.
 *
 * R66.6 Deactivating the shop boost forced `boost.active: true` on every
 *   individually-boosted listing, resurrecting a boost whose endDate had
 *   already passed — a free, permanent boost.
 *
 * R66.7 A legacy label with only a tracking number could never be voided: the
 *   sibling query filtered on `shipmentId: ''`, which matched every other
 *   transaction and reported phantom parcel-mates.
 *
 * R66.8 A carrier (or sandbox) event timestamped in the future was stored as
 *   `shipping.actualDelivery`; escrow release is measured from it, so the
 *   seller's money never unlocked.
 *
 * R66.9 Any tracking event could overwrite the order's tracking number,
 *   re-pointing a paid order at a different parcel.
 *
 * R66.10 A batch label is shared by several transactions. The EasyPost webhook
 *   applied the carrier event to ONE of them, so sibling lines stayed 'shipped'
 *   forever: their buyers never saw delivery and their sellers were never paid.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const ShopBoost = require('../models/ShopBoost');
const { getJwtSecret } = require('../config/security');
const { applyOutboundTrackingEvent } = require('../services/shipmentTracking');
const { removeShopBoostFromSeller } = require('../services/shopBoostService');

const JWT_SECRET = getJwtSecret();
const RUN = `r66_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const DAY = 24 * 60 * 60 * 1000;
const WEBHOOK_SECRET = 'whsec_r66_easypost';

const ids = { users: [], listings: [], txns: [] };

const makeUser = async (label, extra = {}) => {
  const user = await User.create({
    name: `R66 ${label}`,
    email: `r66_${label}_${RUN}_${Math.random().toString(36).slice(2, 8)}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    shippingAddress: {
      fullName: `R66 ${label}`, street1: '1 Test St', city: 'Austin',
      state: 'TX', postalCode: '78701', country: 'US',
    },
    ...extra,
  });
  ids.users.push(user._id);
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makeListing = async (sellerId, extra = {}) => {
  const listing = await Listing.create({
    seller: sellerId,
    title: `R66 item ${Math.random().toString(36).slice(2, 8)}`,
    description: 'r66 fixture',
    price: 100,
    category: 'Men',
    condition: 'Good',
    images: [],
    quantity: 1,
    available: true,
    sold: false,
    weight: 0.5,
    shipsFrom: 'US',
    currency: 'USD',
    ...extra,
  });
  ids.listings.push(listing._id);
  return listing;
};

const makeTransaction = async ({ sellerId, buyerId, listingId, extra = {} }) => {
  const txn = await Transaction.create({
    seller: sellerId,
    buyer: buyerId,
    listing: listingId,
    itemPrice: 100,
    currency: 'USD',
    status: 'completed',
    paymentBreakdown: {
      subtotal: 100,
      shippingCost: 0,
      buyerProtectionFee: 0,
      tax: 0,
      totalPaid: 100,
      platformFee: 8,
      sellerEarnings: 92,
    },
    ...extra,
  });
  ids.txns.push(txn._id);
  return txn;
};

let seller;
let sellerToken;
let buyer;

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  const sellerFixture = await makeUser('seller');
  seller = sellerFixture.user;
  sellerToken = sellerFixture.token;
  buyer = (await makeUser('buyer')).user;
});

afterAll(async () => {
  await Payout.deleteMany({ seller: { $in: ids.users } });
  await Transaction.deleteMany({ _id: { $in: ids.txns } });
  await ShopBoost.deleteMany({ seller: { $in: ids.users } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await User.deleteMany({ _id: { $in: ids.users } });
  delete process.env.EASYPOST_WEBHOOK_SECRET;
});

beforeEach(async () => {
  await Payout.deleteMany({ seller: { $in: ids.users } });
  await Transaction.deleteMany({ _id: { $in: ids.txns } });
  await ShopBoost.deleteMany({ seller: { $in: ids.users } });
});

const asSeller = (req) => req.set('Authorization', `Bearer ${sellerToken}`);

describe('R66 payouts — reporting and cash-out', () => {
  test('R66.1 a completed sale that already has a payout is not reported as an orphan', async () => {
    const listing = await makeListing(seller._id);
    const txn = await makeTransaction({ sellerId: seller._id, buyerId: buyer._id, listingId: listing._id });
    await Payout.create({
      seller: seller._id,
      transaction: txn._id,
      listing: listing._id,
      salePrice: 100,
      commissionRate: 0.08,
      commissionAmount: 8,
      payoutAmount: 92,
      status: 'completed',
      paidAt: new Date(),
    });

    const res = await asSeller(request(app).get('/api/payouts/dashboard'));
    expect(res.status).toBe(200);

    // The sale was paid through its payout row: no orphan earnings at all.
    expect(res.body.salesWithoutPayoutRecord).toBe(0);
    expect(res.body.pendingFromTransactions).toBe(0);
    expect(res.body.pendingAmount).toBe(0);
    expect(res.body.pendingCount).toBe(0);
    expect(res.body.totalSales).toBe(100);
    expect(res.body.totalEarnings).toBe(92);
  });

  test('R66.2 a refunded payout is neither sales volume nor money still owed', async () => {
    const listing = await makeListing(seller._id);
    const txn = await makeTransaction({
      sellerId: seller._id,
      buyerId: buyer._id,
      listingId: listing._id,
      extra: { status: 'refunded' },
    });
    await Payout.create({
      seller: seller._id,
      transaction: txn._id,
      listing: listing._id,
      salePrice: 200,
      commissionRate: 0.08,
      commissionAmount: 16,
      payoutAmount: 184,
      status: 'refunded',
      refundedAt: new Date(),
    });

    const res = await asSeller(request(app).get('/api/payouts/dashboard'));
    expect(res.status).toBe(200);

    expect(res.body.totalSales).toBe(0);
    expect(res.body.totalCommission).toBe(0);
    expect(res.body.totalPayouts).toBe(0);
    expect(res.body.pendingAmount).toBe(0);
    expect(res.body.reconciledTotalSales).toBe(0);
  });

  test('R66.3 cashing out a sale whose listing was removed is a clear 409, not a 500', async () => {
    const txn = await makeTransaction({
      sellerId: seller._id,
      buyerId: buyer._id,
      listingId: new mongoose.Types.ObjectId(), // never created → populate() yields null
    });

    const res = await asSeller(request(app).post(`/api/payouts/process/${txn._id}`));
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/listing/i);
    expect(await Payout.countDocuments({ transaction: txn._id })).toBe(0);
  });

  test('R66.4 the payout quotes the fee rate this sale was charged, not today’s 8%', async () => {
    const listing = await makeListing(seller._id);
    const txn = await makeTransaction({
      sellerId: seller._id,
      buyerId: buyer._id,
      listingId: listing._id,
      extra: {
        // A Pro-plan sale: the stored percentage survives, the flat fee does not.
        paymentBreakdown: {
          subtotal: 100,
          shippingCost: 0,
          buyerProtectionFee: 0,
          tax: 0,
          totalPaid: 100,
          platformFeePercent: 5,
          sellerEarnings: 95,
        },
      },
    });

    const res = await asSeller(request(app).post(`/api/payouts/process/${txn._id}`));
    expect(res.status).toBe(201);
    expect(res.body.payout.commissionAmount).toBe(5);
    // Self-consistent triple: gross = platform cut + seller payout, to the cent.
    expect(
      Math.round((res.body.payout.salePrice - res.body.payout.commissionAmount) * 100) / 100,
    ).toBe(res.body.payout.payoutAmount);
  });
});

describe('R66 shop boost — paid time and reversion', () => {
  test('R66.5 renewing a live shop boost stacks the new days on the paid remainder', async () => {
    const endDate = new Date(Date.now() + 10 * DAY);
    await ShopBoost.create({
      seller: seller._id,
      active: true,
      tier: 'standard',
      startDate: new Date(),
      endDate,
      durationDays: 30,
      feePercent: 10,
    });

    const res = await asSeller(request(app).post('/api/shop-boost')).send({ durationDays: 30 });
    expect(res.status).toBe(200);
    expect(res.body.shopBoost.active).toBe(true);

    const expectedEnd = endDate.getTime() + 30 * DAY;
    expect(Math.abs(new Date(res.body.shopBoost.endDate).getTime() - expectedEnd)).toBeLessThan(10000);
  });

  test('R66.6 deactivating the shop boost does not resurrect an expired individual boost', async () => {
    const expired = await makeListing(seller._id, {
      boost: {
        active: true,
        tier: 'premium',
        source: 'both',
        individuallyBoosted: true,
        priorityScore: 250,
        endDate: new Date(Date.now() - DAY),
      },
    });
    const live = await makeListing(seller._id, {
      boost: {
        active: true,
        tier: 'premium',
        source: 'both',
        individuallyBoosted: true,
        priorityScore: 250,
        endDate: new Date(Date.now() + 5 * DAY),
      },
    });

    await removeShopBoostFromSeller(seller._id);

    const expiredAfter = await Listing.findById(expired._id);
    expect(expiredAfter.boost.active).toBe(false);
    // A boost that is still inside its paid period keeps working.
    const liveAfter = await Listing.findById(live._id);
    expect(liveAfter.boost.active).toBe(true);
  });
});

describe('R66 shipping — label and carrier events', () => {
  test('R66.7 a legacy label with no carrier shipment id can still be voided', async () => {
    const listing = await makeListing(seller._id);
    const txn = await makeTransaction({
      sellerId: seller._id,
      buyerId: buyer._id,
      listingId: listing._id,
      extra: {
        status: 'paid',
        shipping: { trackingNumber: 'LEGACYTRACK1', labelCreated: true, labelCost: 6 },
      },
    });

    const res = await asSeller(request(app).post(`/api/shipping/void/${txn._id}`));
    expect(res.status).toBe(200);
    expect(res.body.voided).toBe(true);
    expect(res.body.refundStatus).toBe('no_shipment');

    const saved = await Transaction.findById(txn._id);
    expect(saved.shipping.voided).toBe(true);
    expect(saved.shipping.labelCreated).toBe(false);
  });

  test('R66.8 a carrier event stamped in the future cannot freeze escrow release', async () => {
    const listing = await makeListing(seller._id);
    const txn = await makeTransaction({
      sellerId: seller._id,
      buyerId: buyer._id,
      listingId: listing._id,
      extra: {
        status: 'shipped',
        shipping: { trackingNumber: 'EZR66FUTURE', trackerId: 'trk_r66_future', trackingHistory: [] },
      },
    });

    const future = new Date(Date.now() + 3 * DAY);
    const result = await applyOutboundTrackingEvent(txn, {
      status: 'delivered',
      trackingNumber: 'EZR66FUTURE',
      timestamp: future,
    });
    expect(result.advanced).toBe(true);

    const saved = await Transaction.findById(txn._id);
    expect(saved.status).toBe('delivered');
    expect(new Date(saved.shipping.actualDelivery).getTime()).toBeLessThanOrEqual(Date.now() + 2000);
  });

  test('R66.9 a carrier event cannot re-point the order at a different parcel', async () => {
    const listing = await makeListing(seller._id);
    const txn = await makeTransaction({
      sellerId: seller._id,
      buyerId: buyer._id,
      listingId: listing._id,
      extra: {
        status: 'shipped',
        shipping: { trackingNumber: 'EZR66REAL', trackerId: 'trk_r66_real', trackingHistory: [] },
      },
    });

    await applyOutboundTrackingEvent(txn, {
      status: 'in_transit',
      trackingNumber: 'EZR66ATTACKER',
    });

    const saved = await Transaction.findById(txn._id);
    expect(saved.status).toBe('in_transit');
    expect(saved.shipping.trackingNumber).toBe('EZR66REAL');
  });

  test('R66.10 one shared label advances every transaction on it', async () => {
    const listingA = await makeListing(seller._id);
    const listingB = await makeListing(seller._id);
    const shared = {
      trackingNumber: 'EZR66SHARED',
      trackerId: 'trk_r66_shared',
      shipmentId: 'shp_r66_shared',
      labelCreated: true,
      trackingHistory: [],
    };
    const first = await makeTransaction({
      sellerId: seller._id, buyerId: buyer._id, listingId: listingA._id,
      extra: { status: 'shipped', shipping: { ...shared } },
    });
    const second = await makeTransaction({
      sellerId: seller._id, buyerId: buyer._id, listingId: listingB._id,
      extra: { status: 'shipped', shipping: { ...shared } },
    });

    const body = {
      description: 'tracker.updated',
      result: {
        id: 'trk_r66_shared',
        tracking_code: 'EZR66SHARED',
        status: 'delivered',
        tracking_details: [{
          status: 'delivered',
          message: 'Delivered, front door',
          datetime: new Date().toISOString(),
          tracking_location: { city: 'Austin', state: 'TX' },
        }],
      },
    };
    const raw = JSON.stringify(body);
    const signature = `hmac-sha256-hex=${crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex')}`;

    process.env.EASYPOST_WEBHOOK_SECRET = WEBHOOK_SECRET;
    const res = await request(app)
      .post('/api/shipping/easypost-webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hmac-Signature', signature)
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.matched).toBe(true);
    expect(res.body.advanced).toBe(true);
    expect((await Transaction.findById(first._id)).status).toBe('delivered');
    expect((await Transaction.findById(second._id)).status).toBe('delivered');
  });
});
