/**
 * R52 — credit must never change currency on the way back.
 *
 * `restoreTransactionCredit` added the transaction's credit amount to the
 * buyer's balance without checking the balance currency. A EUR checkout for a
 * buyer whose balance is denominated in USD would silently turn €40 into $40,
 * and the marker it wrote made the mistake permanent (no retry could correct
 * it). The guard must leave the marker unset so the restore stays retryable.
 */
const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const { restoreTransactionCredit, restoreReservedCredit } = require('../utils/accountCredit');

const mkEmail = (tag) => `${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;

const makeBuyer = async (balanceCurrency) => User.create({
  name: 'R52 buyer', email: mkEmail('r52'), password: 'password123',
  country: 'DE', currency: 'EUR', emailVerified: true, authProvider: 'email',
  balance: { available: 10, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: balanceCurrency },
});

const makeTransaction = async (buyer, currency = 'EUR') => Transaction.create({
  buyer: buyer._id, seller: buyer._id, listing: new mongoose.Types.ObjectId(),
  itemPrice: 100, currency, status: 'refunded', quantity: 1,
  paymentBreakdown: {
    subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
    totalPaid: 105, platformFee: 8, shippingPayout: 0, sellerEarnings: 92,
    paymentIntentId: `pi_r52_${Date.now()}`,
    accountCredit: 40,
  },
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

test('R52.1 a mismatched balance currency is never credited and the marker stays unset', async () => {
  const buyer = await makeBuyer('USD');
  const txn = await makeTransaction(buyer, 'EUR');

  const credited = await restoreTransactionCredit(txn, { reason: 'test' });

  expect(credited).toBe(0);
  const after = await User.findById(buyer._id).lean();
  expect(after.balance.available).toBe(10);
  const row = await Transaction.findById(txn._id).lean();
  // Retryable: once the balance currency is corrected, the restore can run.
  expect(row.paymentBreakdown.accountCreditRestoredAt).toBeFalsy();
});

test('R52.2 the retry succeeds once the balance currency matches', async () => {
  const buyer = await makeBuyer('USD');
  const txn = await makeTransaction(buyer, 'EUR');

  expect(await restoreTransactionCredit(txn, { reason: 'test' })).toBe(0);
  await User.updateOne({ _id: buyer._id }, { $set: { 'balance.currency': 'EUR' } });

  expect(await restoreTransactionCredit(txn, { reason: 'test' })).toBe(40);
  const after = await User.findById(buyer._id).lean();
  expect(after.balance.available).toBe(50);
  const row = await Transaction.findById(txn._id).lean();
  expect(row.paymentBreakdown.accountCreditRestoredAt).toBeTruthy();
});

test('R52.3 reserved credit is not paid out into a different currency either', async () => {
  const buyer = await makeBuyer('USD');

  const credited = await restoreReservedCredit(buyer._id, 25, 'EUR');

  expect(credited).toBe(0);
  const after = await User.findById(buyer._id).lean();
  expect(after.balance.available).toBe(10);
});
