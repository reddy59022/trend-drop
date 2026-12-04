/**
 * R50 — a failed loser-hold release must stay retryable.
 *
 * `releaseLosingAuthorizations` swallowed the provider error and then wrote
 * status 'released' anyway. Nothing retried it, the bidder's money stayed held
 * until the bank dropped the authorization, and support saw "released".
 */
const mongoose = require('mongoose');

jest.mock('../config/payments', () => {
  const actual = jest.requireActual('../config/payments');
  return { ...actual, releaseAuthorization: jest.fn() };
});

const payments = require('../config/payments');
const Auction = require('../models/Auction');
const AuctionBidAuthorization = require('../models/AuctionBidAuthorization');
const User = require('../models/User');
const { releaseLosingAuthorizations } = require('../services/auctionSettlement');

const mkEmail = (tag) => `${tag}_${Date.now()}@test.com`;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

test('R50 a hold whose release failed stays authorized for a retry; released ones are marked', async () => {
  const seller = await User.create({
    name: 'R50 seller', email: mkEmail('r50s'), password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
  });
  const bidder = await User.create({
    name: 'R50 bidder', email: mkEmail('r50b'), password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
  });
  const auction = await Auction.create({
    listing: new mongoose.Types.ObjectId(),
    seller: seller._id,
    startTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
    endTime: new Date(Date.now() - 60 * 1000),
    status: 'closed',
    currency: 'USD',
  });

  const failing = await AuctionBidAuthorization.create({
    auction: auction._id, bidder: bidder._id,
    paymentIntentId: 'pi_r50_fails', bidAmount: 50, totalAmount: 55,
    currency: 'USD', status: 'authorized',
  });
  const working = await AuctionBidAuthorization.create({
    auction: auction._id, bidder: bidder._id,
    paymentIntentId: 'pi_r50_ok', bidAmount: 40, totalAmount: 45,
    currency: 'USD', status: 'authorized',
  });

  payments.releaseAuthorization.mockImplementation(async (pi) => {
    if (pi === 'pi_r50_fails') throw new Error('provider unavailable');
    return { id: pi, status: 'canceled' };
  });

  await releaseLosingAuthorizations(auction._id, null);

  const failedAfter = await AuctionBidAuthorization.findById(failing._id).lean();
  const okAfter = await AuctionBidAuthorization.findById(working._id).lean();
  expect(okAfter.status).toBe('released');
  // Not released by the provider, so not "released" in our ledger either.
  expect(failedAfter.status).toBe('authorized');
  expect(failedAfter.releasedAt).toBeFalsy();
});
