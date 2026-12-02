/**
 * TDD — leaderboard-style analytics must fold mixed currencies into one unit.
 *
 * The seller-badge tier is derived from counts (sales, rating, returns) and is
 * currency-independent; that is the correct shape and these tests pin it so a
 * future edit cannot reintroduce a "total sales value" threshold that ranks a
 * ¥1,000,000 order above a €10,000 one by the raw number.
 *
 * The admin dashboard was the opposite: it summed every completed payout's
 * commission — dollars, euros and yen — into one figure the UI labels as USD,
 * so a 9.20 EUR commission counted as 9.20 USD (8% under) and a 1,495 JPY one
 * as 1,495 USD (1300% over). Commission must be folded to USD per currency.
 *
 * RED before the fix: totalCommission is the raw mixed sum and no per-currency
 * breakdown is returned.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const Rating = require('../models/Rating');
const SellerBadge = require('../models/SellerBadge');
const { computeSellerStats, tierForStats } = require('../utils/sellerStats');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `leaderboard_${Date.now()}`;
const ids = { users: [], listings: [], payouts: [], txns: [] };

let admin;
let adminToken;
let seller;
let sellerToken;
let badgeSeller;
let badgeSellerToken;

const mkUser = async (label, fields = {}) => {
  const user = await User.create({
    name: `Leaderboard ${label}`,
    email: `leaderboard_${label}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    ...fields,
  });
  ids.users.push(user._id);
  return user;
};

const mkPayout = async (currency, commission) => {
  const listing = await mkListing(currency, commission * 3);
  const txn = await Transaction.create({
    listing: listing._id, buyer: admin._id, seller: seller._id, quantity: 1,
    itemPrice: commission * 3, currency, status: 'completed',
    paymentBreakdown: { subtotal: commission * 3, totalPaid: commission * 3, sellerEarnings: commission * 2 },
  });
  ids.txns.push(txn._id);
  const payout = await Payout.create({
    seller: seller._id,
    transaction: txn._id,
    listing: listing._id,
    salePrice: commission * 3,
    commissionAmount: commission,
    payoutAmount: commission * 2,
    currency,
    status: 'completed',
    provider: 'stripe',
  });
  ids.payouts.push(payout._id);
  return payout;
};

const mkListing = async (currency, price, ownerId = seller._id) => {
  const listing = await Listing.create({
    seller: ownerId,
    title: `Leaderboard item ${RUN} ${Math.random().toString(36).slice(2, 6)}`,
    description: 'leaderboard currency fixture',
    price,
    currency,
    category: 'Women',
    condition: 'Good',
    quantity: 5,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'US',
    weight: 0.5,
  });
  ids.listings.push(listing._id);
  return listing;
};

const mkSale = async (currency, price, status = 'completed', ownerId = seller._id, buyerId = admin._id) => {
  const listing = await mkListing(currency, price, ownerId);
  const txn = await Transaction.create({
    listing: listing._id,
    buyer: buyerId,
    seller: ownerId,
    quantity: 1,
    itemPrice: price,
    currency,
    status,
    paymentBreakdown: { subtotal: price, totalPaid: price, sellerEarnings: price * 0.9 },
  });
  ids.txns.push(txn._id);
  return txn;
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  admin = await mkUser('admin', { role: 'admin' });
  seller = await mkUser('seller', { country: 'DE', currency: 'EUR' });
  badgeSeller = await mkUser('badge-seller', { country: 'JP', currency: 'JPY' });
  adminToken = jwt.sign({ id: admin._id }, SECRET, { expiresIn: '1d' });
  sellerToken = jwt.sign({ id: seller._id }, SECRET, { expiresIn: '1d' });
  badgeSellerToken = jwt.sign({ id: badgeSeller._id }, SECRET, { expiresIn: '1d' });
});

afterAll(async () => {
  await Payout.deleteMany({ _id: { $in: ids.payouts } });
  await Transaction.deleteMany({ _id: { $in: ids.txns } });
  await Listing.deleteMany({ _id: { $in: ids.listings } });
  await Rating.deleteMany({ seller: { $in: [seller._id, badgeSeller._id] } });
  await SellerBadge.deleteMany({ userId: { $in: [seller._id, badgeSeller._id] } });
  await User.deleteMany({ _id: { $in: ids.users } });
});

describe('admin platform commission folds mixed currencies into USD', () => {
  test('commission from dollar, euro and yen payouts totals one USD figure', async () => {
    await mkPayout('USD', 10);    // $10
    await mkPayout('EUR', 9.2);   // €9.20 = $10
    await mkPayout('JPY', 1495);  // ¥1495 = $10
    const pendingListing = await mkListing('JPY', 1500);
    const pendingTxn = await Transaction.create({
      listing: pendingListing._id, buyer: admin._id, seller: seller._id, quantity: 1,
      itemPrice: 1500, currency: 'JPY', status: 'completed',
      paymentBreakdown: { subtotal: 1500, totalPaid: 1500, sellerEarnings: 1000 },
    });
    ids.txns.push(pendingTxn._id);
    const pending = await Payout.create({
      seller: seller._id, transaction: pendingTxn._id, listing: pendingListing._id,
      salePrice: 1500, commissionAmount: 500, payoutAmount: 1000,
      currency: 'JPY', status: 'pending', provider: 'stripe',
    });
    ids.payouts.push(pending._id);

    const res = await request(app)
      .get('/api/admin/dashboard')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    // $10 + $10 + $10 — the pending payout is not platform revenue yet, and no
    // currency is credited at its own face value.
    expect(res.body.stats.totalCommission).toBe(30);
    expect(res.body.stats.totalCommissionCurrency).toBe('USD');

    const breakdown = res.body.stats.commissionByCurrency;
    expect(Array.isArray(breakdown)).toBe(true);
    const byCode = Object.fromEntries(breakdown.map((row) => [row.currency, row.commission]));
    expect(byCode).toEqual({ USD: 10, EUR: 9.2, JPY: 1495 });
  });
});

describe('seller badge stats are count-based, not raw money sums', () => {
  test('a huge yen volume cannot promote a seller past its sales count', async () => {
    // 12 completed sales: 11 small yen sales + 1 enormous one. A raw-sum rule
    // would rank this seller first; the tier only counts completed sales.
    const otherBuyer = await mkUser('badge-buyer', { country: 'JP', currency: 'JPY' });
    for (let i = 0; i < 11; i += 1) await mkSale('JPY', 1000, 'completed', badgeSeller._id, otherBuyer._id);
    await mkSale('JPY', 100000000, 'completed', badgeSeller._id, otherBuyer._id);

    const ratedListing = await mkListing('JPY', 1000, badgeSeller._id);
    await Rating.create({
      listing: ratedListing._id, reviewer: otherBuyer._id, seller: badgeSeller._id, rating: 5,
    });

    const stats = await computeSellerStats(badgeSeller._id);
    expect(stats.salesCount).toBe(12);
    expect(stats.avgRating).toBe(5);
    expect(stats.returnRate).toBe(0);
    expect(tierForStats(stats)).toBe('silver');
    // Nothing in the stats contract is a money total that could mix currencies.
    expect(Object.keys(stats).sort()).toEqual(['avgRating', 'responseRate', 'returnRate', 'salesCount']);

    const badgeRes = await request(app)
      .get('/api/seller-badges/me')
      .set('Authorization', `Bearer ${badgeSellerToken}`);
    expect(badgeRes.status).toBe(200);
    expect(badgeRes.body.badge.salesCount).toBe(12);
    expect(badgeRes.body.badge.tier).toBe('silver');
  });

  test('cancelled yen orders never count toward the badge', async () => {
    const before = await computeSellerStats(badgeSeller._id);
    await mkSale('JPY', 1000, 'cancelled_by_buyer', badgeSeller._id);
    await mkSale('JPY', 1000, 'refunded', badgeSeller._id);

    const after = await computeSellerStats(badgeSeller._id);
    expect(after.salesCount).toBe(before.salesCount);
    expect(tierForStats(after)).toBe(tierForStats(before));
  });
});
