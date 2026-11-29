/**
 * REVENUE ZERO-LOSS SUITE
 *
 * One ledger standard for the three parties on every sale:
 *
 *   buyer pays the plan  ==  seller credit + platform fee + boost fee
 *   (in USD, the charge currency) and every refund is issued in USD.
 *
 * Each test below pins a defect that let one party take money the others
 * never agreed to spend:
 *
 *   1. a currency listing (EUR/GBP/JPY/...) was authorized at USD face value,
 *      so the buyer under/over-paid and the platform's fee was never collected;
 *   2. the per-country minimum fee could exceed the item, leaving the seller
 *      with a NEGATIVE credit and the platform books claiming money that was
 *      never captured;
 *   3. a partial refund of a non-USD sale refunded the listing-currency number
 *      as USD;
 *   4. a clawback with nothing left to take was floored at zero, forgiving the
 *      seller's debt and charging the refund to the platform.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const {
  allocateLineLedger,
  roundMoney,
} = require('../criticalRules');
const {
  calculatePaymentBreakdown,
  issueRefund,
} = require('../config/payments');
const { toUsdCents, currencies } = require('../config/currencies');
const { clawbackSellerEarnings } = require('../utils/balances');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const tokenFor = (user) => jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
const US = { fullName: 'T', street1: '1 St', city: 'NYC', state: 'NY', postalCode: '10001', country: 'US' };

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  process.env.INTERNATIONAL_SHOPPING_ENABLED = 'true';
});

describe('line ledger — no leg can leave the line', () => {
  const subtotals = [0.01, 0.4, 0.5, 0.99, 1, 4.99, 5, 19.99, 100, 1234.56];

  test.each(subtotals)('fee + boost + seller credit equals the subtotal at %p', (subtotal) => {
    for (const platformFee of [0, 0.4, 0.5, roundMoney(subtotal * 0.08), subtotal, subtotal * 2]) {
      for (const boostFee of [0, roundMoney(subtotal * 0.1), roundMoney(subtotal * 0.3), subtotal * 2]) {
        const legs = allocateLineLedger({ discountedSubtotal: subtotal, platformFee, boostFee });
        const cents = Math.round(subtotal * 100);
        expect(Math.round(legs.sellerEarnings * 100)
          + Math.round(legs.platformFee * 100)
          + Math.round(legs.boostFee * 100)).toBe(cents);
        expect(legs.sellerEarnings).toBeGreaterThanOrEqual(0);
        expect(legs.platformFee).toBeGreaterThanOrEqual(0);
        expect(legs.boostFee).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test('caps every leg at the line and tolerates empty or negative input', () => {
    expect(allocateLineLedger({ discountedSubtotal: 1, platformFee: 0.5, boostFee: 0.9 }))
      .toEqual({ platformFee: 0.5, boostFee: 0.5, sellerEarnings: 0 });
    expect(allocateLineLedger({ discountedSubtotal: 0.5, platformFee: 5, boostFee: 5 }))
      .toEqual({ platformFee: 0.5, boostFee: 0, sellerEarnings: 0 });
    expect(allocateLineLedger({})).toEqual({ platformFee: 0, boostFee: 0, sellerEarnings: 0 });
    expect(allocateLineLedger({ discountedSubtotal: 10, platformFee: -1, boostFee: -1 }))
      .toEqual({ platformFee: 0, boostFee: 0, sellerEarnings: 10 });
    expect(allocateLineLedger({ discountedSubtotal: NaN, platformFee: NaN, boostFee: NaN }))
      .toEqual({ platformFee: 0, boostFee: 0, sellerEarnings: 0 });
  });

  test('the minimum platform fee never exceeds the item being sold', () => {
    // US minimum fee is 0.50; a 0.40 line used to record a 0.50 fee.
    const breakdown = calculatePaymentBreakdown(0.4, 'US', 'US', 0.5, 1);
    expect(breakdown.seller.platformFee).toBe(0.4);
    expect(breakdown.seller.sellerEarnings).toBe(0);
    expect(breakdown.platform.commission).toBe(0.4);
    // Normal prices still pay the full percentage.
    expect(calculatePaymentBreakdown(100, 'US', 'US', 0.5, 1).seller.platformFee).toBe(8);
  });
});

describe('currency — the buyer is charged in USD, the ledger stays local', () => {
  test('USD value of a local amount is amount / rate, in integer cents', () => {
    expect(toUsdCents(100, 'USD')).toBe(10000);
    expect(toUsdCents(100, 'EUR')).toBe(Math.round(100 * 100 / currencies.EUR.rate));
    expect(toUsdCents(92, 'EUR')).toBe(10000);
    expect(toUsdCents(100, 'GBP')).toBe(Math.round(100 * 100 / currencies.GBP.rate));
    expect(toUsdCents(15000, 'JPY')).toBe(Math.round(15000 * 100 / currencies.JPY.rate));
    expect(toUsdCents(10, 'NOPE')).toBe(1000); // unknown currency = USD
    expect(toUsdCents('bad', 'USD')).toBe(0);
  });

  test('a partial refund of a EUR sale is issued in USD cents', async () => {
    global.__mockPaymentIntents = {};
    global.__mockPaymentIntents['pi_eur_refund'] = {
      id: 'pi_eur_refund', status: 'succeeded', amount: 10870, currency: 'usd', metadata: {},
    };
    global.__mockRefunds = {};
    await issueRefund('pi_eur_refund', 92, 'EUR');
    expect(global.__mockRefunds['pi_eur_refund'].amount).toBe(10000);
  });

  test('create-intent authorizes the USD value of a EUR listing', async () => {
    const seller = await User.create({
      name: 'EUR Seller', email: `eur_seller_${Date.now()}@test.com`, password: 'password123',
      country: 'DE', currency: 'EUR', emailVerified: true, isVerified: true, authProvider: 'email',
      shippingAddress: { ...US, country: 'DE' },
      balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'EUR' },
    });
    const buyer = await User.create({
      name: 'US Buyer', email: `us_buyer_${Date.now()}@test.com`, password: 'password123',
      country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
      shippingAddress: { ...US },
      balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    });
    const listing = await Listing.create({
      title: 'EUR 100 Jacket', description: 'x', price: 100, currency: 'EUR',
      seller: seller._id, category: 'Men', condition: 'New with tags',
      images: ['https://example.com/a.jpg'], quantity: 1, available: true, status: 'active',
      shipsFrom: 'DE', weight: 0.5,
    });

    const res = await request(app)
      .post('/api/payments/create-intent')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ items: [{ listingId: listing._id, quantity: 1 }], buyerCountry: 'US' });

    expect(res.status).toBe(200);
    const breakdown = calculatePaymentBreakdown(100, 'DE', 'US', 0.5, 1);
    const expectedCents = toUsdCents(breakdown.buyer.totalPaid, 'EUR');
    expect(Math.round(res.body.amount * 100)).toBe(expectedCents);
    // Guard the guard: the authorization must NOT be the EUR face value.
    expect(Math.round(res.body.amount * 100)).not.toBe(Math.round(breakdown.buyer.totalPaid * 100));

    const pi = global.__mockPaymentIntents[res.body.paymentIntentId];
    expect(pi.currency).toBe('usd');
    expect(pi.amount).toBe(expectedCents);
  });
});

describe('clawback — a refunded sale is never charged to the platform', () => {
  test('a shortfall becomes a receivable, not a write-off', async () => {
    const seller = await User.create({
      name: 'Claw Seller', email: `claw_${Date.now()}@test.com`, password: 'password123',
      country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
      shippingAddress: { ...US },
      balance: { available: 5, pending: 0, totalEarned: 50, totalPaidOut: 45, currency: 'USD' },
    });
    await clawbackSellerEarnings(seller._id, 12);
    const after = await User.findById(seller._id);
    expect(after.balance.available).toBe(0);   // took what was there
    expect(after.balance.pending).toBe(-7);    // collected from future sales
    expect(after.balance.totalEarned).toBe(38);
    await User.findByIdAndDelete(seller._id);
  });
});
