/**
 * Payout rows must carry the currency of the sale they settle.
 *
 * Payout.create calls that omitted `currency` fell back to the model default
 * ('USD'), so the automatic completion sweep recorded every euro, pound or
 * Australian-dollar sale as a USD payout. The seller's money was credited in
 * the right currency, but the payout ledger — the record finance reconciles and
 * the seller later cashes out against — disagreed with it.
 *
 * RED: the cron-created row for a EUR sale is 'USD'.
 */
const mongoose = require('mongoose');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const { autoProcessOrders } = require('../config/cron');

const DAY = 24 * 60 * 60 * 1000;
const RUN = `payoutcurrency_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

describe('payout currency follows the sale', () => {
  let seller;
  let buyer;
  let listing;

  const makeUser = (name, country, currency) => User.create({
    name,
    email: `${name.toLowerCase()}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country,
    currency,
    shippingAddress: {
      fullName: name, street1: '1 Via Roma', city: 'Milano', state: 'MI',
      postalCode: '20121', country,
    },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency },
  });

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) {
      const { LOCAL_URI } = require('./local/setup');
      await mongoose.connect(LOCAL_URI);
    }
    seller = await makeUser('SweepSeller', 'IT', 'EUR');
    // Established seller: no new-seller hold, so the sweep pays out.
    await User.collection.updateOne(
      { _id: seller._id },
      { $set: { createdAt: new Date(Date.now() - 60 * DAY), 'stats.totalSales': 6 } },
    );
    buyer = await makeUser('SweepBuyer', 'IT', 'EUR');
    listing = await Listing.create({
      title: `Sweep EUR ${RUN}`, description: 'payout currency', price: 200,
      currency: 'EUR', category: 'Women', condition: 'Good', seller: seller._id,
      shipsFrom: 'IT', available: true, status: 'active',
    });
  });

  afterAll(async () => {
    await Payout.deleteMany({ seller: seller._id });
    await Transaction.deleteMany({ seller: seller._id });
    await Listing.deleteMany({ seller: seller._id });
    await User.deleteMany({ _id: { $in: [seller._id, buyer._id] } });
  });

  test('the automatic completion sweep records the payout in EUR', async () => {
    const longAgo = new Date(Date.now() - 15 * DAY);
    const txn = await Transaction.create({
      listing: listing._id,
      buyer: buyer._id,
      seller: seller._id,
      itemPrice: 200,
      currency: 'EUR',
      quantity: 1,
      status: 'buyer_confirmed',
      shipping: { actualDelivery: longAgo, status: 'delivered' },
      buyerConfirmed: { received: true, confirmedAt: longAgo },
      paymentBreakdown: {
        subtotal: 200, shippingCost: 10, buyerProtectionFee: 10, buyerProtectionPercent: 5,
        tax: 0, totalPaid: 220, platformFee: 16, platformFeePercent: 8,
        sellerEarnings: 194, sellerCurrency: 'EUR', buyerCurrency: 'EUR',
      },
    });

    await autoProcessOrders();

    const payout = await Payout.findOne({ transaction: txn._id }).lean();
    expect(payout).toBeTruthy();
    expect(payout.currency).toBe('EUR');
    expect(payout.payoutAmount).toBe(194);
  }, 30000);
});
