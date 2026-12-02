/**
 * Promo budget exhaustion.
 *
 * A seller's promo code has a usageLimit that caps how many buyers can use it.
 * Checkout (confirm-batch) already consumes exactly one use per placed order,
 * atomically. POST /api/promos/:id/use is the legacy bookkeeping call the older
 * clients make after the order exists — and it also incremented usageCount for
 * *any* authenticated caller, whether or not they had an order.
 *
 * So anyone holding a promo id (it is returned by /promos/validate and listed
 * on the seller's dashboard) could call it in a loop and burn every remaining
 * use, killing the campaign for real buyers without spending a cent.
 *
 * A standalone redemption is still supported (once per customer); the fix is
 * that one account can only ever take one of them, atomically.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Promo = require('../models/Promo');
const Transaction = require('../models/Transaction');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const US = { fullName: 'T', street1: '1 St', city: 'NYC', state: 'NY', postalCode: '10001', country: 'US' };
const created = { users: [], promos: [], transactions: [] };

const makeUser = async (name, email) => {
  const user = await User.create({
    name, email, password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email', shippingAddress: { ...US },
  });
  created.users.push(user._id);
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makePromo = async (seller, overrides = {}) => {
  const promo = await Promo.create({
    code: `TDDP${Date.now()}${Math.floor(Math.random() * 1000)}`,
    seller: seller._id,
    discountType: 'percentage',
    discountValue: 10,
    usageLimit: 5,
    ...overrides,
  });
  created.promos.push(promo._id);
  return promo;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  await Transaction.deleteMany({ _id: { $in: created.transactions } });
  await Promo.deleteMany({ _id: { $in: created.promos } });
  await User.deleteMany({ _id: { $in: created.users } });
  await mongoose.connection.close();
});

describe('POST /api/promos/:id/use needs an order behind it', () => {
  test('a caller with no order cannot burn the campaign budget', async () => {
    const seller = await makeUser('PromoAbuseSeller', `promo_abuse_seller_${Date.now()}@test.com`);
    const stranger = await makeUser('PromoAbuseStranger', `promo_abuse_stranger_${Date.now()}@test.com`);
    const promo = await makePromo(seller.user, { usageLimit: 3 });

    const responses = [];
    for (let i = 0; i < 5; i += 1) {
      responses.push(await request(app)
        .post(`/api/promos/${promo._id}/use`)
        .set('Authorization', 'Bearer ' + stranger.token));
    }

    // One standalone redemption for this caller, never the whole budget: the
    // remaining uses stay available to real buyers.
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 400)).toHaveLength(4);
    const fresh = await Promo.findById(promo._id).lean();
    expect(fresh.usageCount).toBe(1);
  });

  test('the buyer of a real order gets an idempotent no-op', async () => {
    const seller = await makeUser('PromoOrderSeller', `promo_order_seller_${Date.now()}@test.com`);
    const buyer = await makeUser('PromoOrderBuyer', `promo_order_buyer_${Date.now()}@test.com`);
    const promo = await makePromo(seller.user, { usageLimit: 3, usageCount: 1 });

    const txn = await Transaction.create({
      buyer: buyer.user._id,
      seller: seller.user._id,
      listing: new mongoose.Types.ObjectId(),
      quantity: 1,
      itemPrice: 50,
      amount: 50,
      status: 'paid',
      currency: 'USD',
      promoId: promo._id,
      paymentBreakdown: { subtotal: 50, totalPaid: 50, sellerEarnings: 46 },
    });
    created.transactions.push(txn._id);

    const res = await request(app)
      .post(`/api/promos/${promo._id}/use`)
      .set('Authorization', 'Bearer ' + buyer.token);

    expect(res.status).toBe(200);
    expect(res.body.alreadyCounted).toBe(true);
    const fresh = await Promo.findById(promo._id).lean();
    expect(fresh.usageCount).toBe(1);
  });
});
