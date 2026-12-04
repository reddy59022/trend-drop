/**
 * R47 — lifecycle guards that a real user walks into.
 *
 *  - a tracked return can never be received (carrier scans advance the status
 *    past 'shipped', which the receive gate demanded exactly);
 *  - a deleted counterparty turns two detail screens into 500s;
 *  - two simultaneous label clicks buy postage twice from one sale.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../config/payments', () => {
  const actual = jest.requireActual('../config/payments');
  return { ...actual, issueRefund: jest.fn(actual.issueRefund) };
});

jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  return { ...actual, createShippingLabel: jest.fn() };
});

const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Return = require('../models/Return');
const Offer = require('../models/Offer');
const easypost = require('../services/easypostService');
const { recordReturnTrackingEvent } = require('../services/returnShipmentSync');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const mkEmail = (tag) => `${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@test.com`;

const makeUser = async (name) => {
  const user = await User.create({
    name, email: mkEmail(name.replace(/\s/g, '')), password: 'password123',
    country: 'US', currency: 'USD', emailVerified: true, authProvider: 'email',
    shippingAddress: {
      fullName: name, street1: '1 Test St', city: 'Austin', state: 'TX',
      postalCode: '78701', country: 'US', phone: '+15555550000',
    },
  });
  return { user, token: jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' }) };
};

const makeListing = async (seller) => Listing.create({
  title: `R47 listing ${Date.now()}`, description: 'r47',
  price: 50, currency: 'USD', category: 'Men', size: 'M', condition: 'Good',
  images: ['https://example.com/p.jpg'], seller: seller._id, available: true,
  quantity: 1, shipsFrom: 'US', status: 'active',
});

const makeTransaction = async ({ buyer, seller, listing, overrides = {} }) => Transaction.create({
  buyer: buyer._id, seller: seller._id, listing: listing._id,
  itemPrice: 50, currency: 'USD', status: 'delivered',
  paymentBreakdown: {
    subtotal: 50, shippingCost: 0, buyerProtectionFee: 2.5, tax: 0,
    totalPaid: 52.5, platformFee: 4, shippingPayout: 0, sellerEarnings: 46,
    paymentIntentId: `pi_r47_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
  },
  ...overrides,
});

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('R47 — return receiving', () => {
  test('R47.1 a return whose parcel is in transit can still be received', async () => {
    const seller = await makeUser('R47 seller');
    const buyer = await makeUser('R47 buyer');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    const returnRequest = await Return.create({
      transaction: txn._id,
      buyer: buyer.user._id,
      seller: seller.user._id,
      listing: listing._id,
      reason: 'Item not as described',
      description: 'r47',
      status: 'shipped',
      trackingNumber: 'R47TRACK',
      returnTrackingNumber: 'R47TRACK',
    });

    // A carrier scan is the normal next event after handover.
    await recordReturnTrackingEvent({
      returnRequest,
      transaction: txn,
      status: 'in_transit',
      trackingNumber: 'R47TRACK',
    });
    const scanned = await Return.findById(returnRequest._id);
    expect(scanned.status).toBe('in_transit');

    const res = await request(app).put(`/api/returns/${returnRequest._id}/receive`)
      .set('Authorization', `Bearer ${seller.token}`)
      .send({});

    expect(res.status).toBe(200);
    const after = await Return.findById(returnRequest._id);
    expect(['received', 'refunded', 'completed']).toContain(after.status);
  });
});

describe('R47 — deleted counterparties', () => {
  test('R47.2 a seller can still open a return whose buyer deleted their account', async () => {
    const seller = await makeUser('R47 s2');
    const buyer = await makeUser('R47 b2');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({ buyer: buyer.user, seller: seller.user, listing });
    const returnRequest = await Return.create({
      transaction: txn._id,
      buyer: buyer.user._id,
      seller: seller.user._id,
      listing: listing._id,
      reason: 'Defective',
      status: 'pending',
    });
    await User.deleteOne({ _id: buyer.user._id });

    const res = await request(app).get(`/api/returns/${returnRequest._id}`)
      .set('Authorization', `Bearer ${seller.token}`);

    expect(res.status).toBe(200);
    expect(res.body.buyer).toBeFalsy();
    expect(res.body.returnLabel).toBeUndefined();
  });

  test('R47.3 an offer detail still loads when the buyer is gone', async () => {
    const seller = await makeUser('R47 s3');
    const buyer = await makeUser('R47 b3');
    const listing = await makeListing(seller.user);
    const offer = await Offer.create({
      listing: listing._id, buyer: buyer.user._id, seller: seller.user._id,
      amount: 40, currency: 'USD', status: 'pending',
    });
    await User.deleteOne({ _id: buyer.user._id });

    const res = await request(app).get(`/api/offers/${offer._id}`)
      .set('Authorization', `Bearer ${seller.token}`);

    expect(res.status).toBe(200);
  });
});

describe('R47 — shipping labels', () => {
  test('R47.4 two simultaneous label requests buy postage once', async () => {
    const seller = await makeUser('R47 s4');
    const buyer = await makeUser('R47 b4');
    const listing = await makeListing(seller.user);
    const txn = await makeTransaction({
      buyer: buyer.user, seller: seller.user, listing,
      overrides: { status: 'paid', shippingAddress: buyer.user.shippingAddress },
    });

    easypost.createShippingLabel.mockReset();
    easypost.createShippingLabel.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return {
        id: `shp_${Math.random()}`, carrier: 'USPS',
        trackingNumber: `TRK${Date.now()}`, trackingUrl: 'https://track.test/1',
        labelUrl: 'https://label.test/1', rate: 5,
      };
    });

    const [a, b] = await Promise.all([
      request(app).post(`/api/shipping/label/${txn._id}`).set('Authorization', `Bearer ${seller.token}`).send({}),
      request(app).post(`/api/shipping/label/${txn._id}`).set('Authorization', `Bearer ${seller.token}`).send({}),
    ]);

    expect(easypost.createShippingLabel).toHaveBeenCalledTimes(1);
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(200);
    const after = await Transaction.findById(txn._id).lean();
    expect(after.shipping.trackingNumber).toMatch(/^TRK/);
  });
});
