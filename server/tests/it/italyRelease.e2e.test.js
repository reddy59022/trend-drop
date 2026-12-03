/**
 * ITALY RELEASE JOURNEY — full user actions end to end on local MongoDB.
 *
 * Runs against the real local MongoDB via tests/local/setup.js: a Milan seller,
 * a Rome buyer, EUR listings and EUR money, plus the platform surfaces that make
 * a market releasable. Italy is an EU market, so the journey also checks the
 * 14-day statutory withdrawal window that applies from delivery, not the
 * platform's shorter default.
 *
 * Money contract:
 *   - listings, offers, auctions, balances and transactions are in EUR;
 *   - the card authorization/capture is USD (settlement currency), so €250 must
 *     authorize 250 / 0.92 = $271.74, not $250;
 *   - VAT is asserted separately: Italy's 22% IVA is configured but not yet
 *     collected at checkout (see the final test), which is the open blocker.
 */
const request = require('supertest');
const { requestOrderReturnWithEvidence } = require('../../test-support/returnEvidenceTestKit');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const { LOCAL_URI } = require('../local/setup');
const app = require('../../server');

const User = require('../../models/User');
const PendingUser = require('../../models/PendingUser');
const Transaction = require('../../models/Transaction');
const Order = require('../../models/Order');
const LoyaltyProgram = require('../../models/LoyaltyProgram');
const Auction = require('../../models/Auction');
const { sellerReadyFields } = require('../support/sellerReady');
const { bidWithAuthorization } = require('../support/auctionAuth');
const { grantAuctionAccess } = require('../support/auctionAccess');
const { CURRENT_VERSIONS } = require('../../config/legal');
const { calculateTax } = require('../../config/tax');
const { toUsdAmount } = require('../../config/currencies');
const { returnWindowFor } = require('../../config/orderLifecycle');

const RUN = `it_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const EUR_RATE = 0.92; // units of EUR per USD (config/currencies.js)
const PASSWORD = 'MilanoDuomo123!';

const MILAN = {
  fullName: 'Giulia Venditrice', street1: 'Via Montenapoleone 8', city: 'Milano',
  state: 'MI', postalCode: '20121', country: 'IT', phone: '+393401234567',
};
const ROME = {
  fullName: 'Marco Compratore', street1: 'Via del Corso 12', city: 'Roma',
  state: 'RM', postalCode: '00186', country: 'IT', phone: '+393479876543',
};

const state = {
  seller: null, sellerToken: null,
  buyer: null, buyerToken: null,
  admin: null, adminToken: null,
  listings: [],
  intentIds: [],
  purchase: null,
};

const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '30d' });
const authed = (req, token) => req.set('Authorization', `Bearer ${token}`);

/** Register -> verify the emailed token -> log in, as an Italian visitor does. */
const registerAndLogin = async (name, email, address) => {
  const reg = (() => {
    const req = request(app).post('/api/auth/register');
    const fields = {
      name,
      email,
      password: PASSWORD,
      country: 'IT',
      termsVersion: CURRENT_VERSIONS.terms,
      privacyVersion: CURRENT_VERSIONS.privacy,
      termsAccepted: 'true',
      privacyAccepted: 'true',
      ageConfirmed: 'true',
    };
    Object.entries(fields).forEach(([key, value]) => req.field(key, value));
    return req;
  })();
  const regRes = await reg;
  if (![200, 201].includes(regRes.status)) {
    throw new Error(`IT register failed: ${regRes.status} ${JSON.stringify(regRes.body)}`);
  }

  const pending = await PendingUser.findOne({ email: email.toLowerCase() });
  if (!pending) throw new Error('registration did not create a pending account');
  const verified = await request(app).post('/api/auth/verify-email').send({ token: pending.verificationToken });
  if (![200, 201].includes(verified.status)) {
    throw new Error(`IT verify failed: ${verified.status} ${JSON.stringify(verified.body)}`);
  }

  const login = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  if (login.status !== 200 || !login.body.token) {
    throw new Error(`IT login failed: ${login.status} ${JSON.stringify(login.body)}`);
  }

  await User.updateOne(
    { email: email.toLowerCase() },
    sellerReadyFields({ shippingAddress: { ...address, fullName: name } }),
  );

  const user = await User.findOne({ email: email.toLowerCase() });
  return { user, token: login.body.token };
};

const createListing = async (token, { title, price, currency = 'EUR', shipsFrom = 'IT' }) => {
  const res = await authed(request(app).post('/api/listings'), token)
    .field('title', `${title} ${RUN}`)
    .field('description', 'Italian release journey listing')
    .field('price', String(price))
    .field('currency', currency)
    .field('category', 'Women')
    .field('condition', 'New with tags')
    .field('quantity', '3')
    .field('shipsFrom', shipsFrom)
    .field('weight', '0.8')
    .field('weightUnit', 'kg');
  if (res.status !== 201) {
    throw new Error(`listing create failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  const listing = res.body.listing || res.body;
  state.listings.push(listing._id);
  return listing;
};

const createIntent = (token, listingId) => authed(
  request(app).post('/api/payments/create-intent'), token,
).send({
  items: [{ listingId: String(listingId), quantity: 1 }],
  shippingAddress: ROME,
  buyerCountry: 'IT',
});

const authorizeIntent = (token, paymentIntentId) => {
  state.intentIds.push(paymentIntentId);
  return authed(request(app).post('/api/payments/test-confirm'), token).send({ paymentIntentId });
};

const confirmBatch = (token, paymentIntentId, items) => authed(
  request(app).post('/api/payments/confirm-batch'), token,
).send({ paymentIntentId, items, shippingAddress: ROME });

const mockIntent = (id) => global.__mockPaymentIntents[id];

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(LOCAL_URI, { serverSelectionTimeoutMS: 8000 });
  }
  await mongoose.connection.dropDatabase();

  state.seller = await registerAndLogin('Giulia Venditrice', `giulia_${RUN}@example.com`, MILAN);
  await grantAuctionAccess(state.seller.user._id);
  state.sellerToken = state.seller.token;
  state.buyer = await registerAndLogin('Marco Compratore', `marco_${RUN}@example.com`, ROME);
  state.buyerToken = state.buyer.token;

  const admin = await User.create({
    ...sellerReadyFields({ shippingAddress: { ...ROME, fullName: 'Platform Admin IT' } }),
    name: 'Platform Admin IT',
    email: `admin_${RUN}@example.com`,
    password: PASSWORD,
    emailVerified: true,
    country: 'IT',
    currency: 'EUR',
    authProvider: 'email',
    shippingAddress: { ...ROME, fullName: 'Platform Admin IT' },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'EUR' },
    role: 'admin',
  });
  state.admin = { user: admin, token: tokenFor(admin._id) };
  state.adminToken = state.admin.token;
});

afterAll(async () => {
  for (const id of state.intentIds) {
    if (global.__mockPaymentIntents) delete global.__mockPaymentIntents[id];
  }
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
});

describe('Italy release: platform availability', () => {
  test('the API is healthy and reports Italy as a supported EUR market', async () => {
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);

    const status = await request(app).get('/api/marketplace/status?country=IT');
    expect(status.status).toBe(200);
    expect(status.body.country).toBe('IT');
    expect(status.body.currency).toBe('EUR');
    expect(status.body.supported).toBe(true);
    expect(status.body.code).toBe('REGION_SUPPORTED');
  });

  test('an Italian account signs up, verifies and lands on a EUR balance', async () => {
    const me = await authed(request(app).get('/api/auth/me'), state.buyerToken);
    expect(me.status).toBe(200);
    const account = me.body.user || me.body;
    expect(account.country).toBe('IT');
    expect(account.currency).toBe('EUR');
    expect(account.balance?.currency).toBe('EUR');
  });
});

describe('Italy release: seller features', () => {
  test('a Milan seller lists an item in EUR and a Rome buyer finds it', async () => {
    const created = await createListing(state.sellerToken, { title: 'Cappotto di Lana', price: 250 });
    const detail = await request(app).get(`/api/listings/${created._id}`);
    expect(detail.status).toBe(200);
    const listing = detail.body.listing || detail.body;
    expect(listing.currency).toBe('EUR');
    expect(listing.shipsFrom).toBe('IT');
    expect(Number(listing.price)).toBe(250);

    const search = await request(app).get(`/api/listings?search=${encodeURIComponent('Cappotto di Lana')}`);
    expect(search.status).toBe(200);
    const found = (search.body.listings || search.body).find((l) => String(l._id) === String(created._id));
    expect(found).toBeTruthy();
    expect(found.currency).toBe('EUR');
  });
});

describe('Italy release: buyer features', () => {
  test('a Rome buyer checks out a EUR cart: USD authorization, EUR receipt', async () => {
    const listing = state.listings[0];
    const items = [{ listingId: String(listing), quantity: 1 }];

    const intentRes = await createIntent(state.buyerToken, listing);
    expect(intentRes.status).toBe(200);
    const { paymentIntentId, amount } = intentRes.body;

    // €250 is $271.74 — the platform never authorizes €250 as $250.
    const expectedUsd = 250 / EUR_RATE;
    expect(Number(amount)).toBeGreaterThanOrEqual(round2(expectedUsd));
    expect(Number(amount)).toBeLessThan(expectedUsd + 40);

    expect((await authorizeIntent(state.buyerToken, paymentIntentId)).status).toBe(200);
    const res = await confirmBatch(state.buyerToken, paymentIntentId, items);
    expect([200, 201]).toContain(res.status);

    const txn = await Transaction.findOne({ listing });
    expect(txn).toBeTruthy();
    expect(txn.currency).toBe('EUR');
    expect(round2(txn.paymentBreakdown.subtotal)).toBe(250);
    expect(txn.paymentBreakdown.totalPaid).toBeGreaterThanOrEqual(250);
    expect(round2(txn.paymentBreakdown.sellerCredit)).toBeLessThan(250);
    expect(txn.paymentBreakdown.sellerCredit).toBeGreaterThan(200);

    const capturedUsd = mockIntent(paymentIntentId).amount_captured / 100;
    expect(Math.abs(capturedUsd - txn.paymentBreakdown.totalPaid / EUR_RATE)).toBeLessThanOrEqual(0.02);

    const orderId = res.body.orders?.[0]?._id || res.body.transactions?.[0]?._id || txn._id;
    state.purchase = { txn, paymentIntentId, orderId };
  });

  test('an Italian offer is denominated in EUR', async () => {
    const listing = await createListing(state.sellerToken, { title: 'Borsa in Pelle', price: 350 });
    const offerRes = await authed(request(app).post('/api/offers'), state.buyerToken)
      .send({ listingId: String(listing._id), amount: 300, currency: 'EUR' });
    expect(offerRes.status).toBe(201);
    expect(offerRes.body.currency).toBe('EUR');
    expect(Number(offerRes.body.amount)).toBe(300);
  });

  test('an Italian auction takes EUR bids and reports the USD ordering value', async () => {
    const listing = await createListing(state.sellerToken, { title: 'Vinile Raro', price: 300 });
    const auctionRes = await authed(request(app).post('/api/auctions'), state.sellerToken).send({
      listingId: String(listing._id),
      startTime: new Date(Date.now() - 60 * 1000).toISOString(),
      endTime: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
      currency: 'EUR',
    });
    expect(auctionRes.status).toBe(201);
    const auction = auctionRes.body.auction || auctionRes.body;

    const bid = await bidWithAuthorization(state.buyerToken, auction._id, 320, ROME);
    expect(bid.status).toBe(200);
    expect(Number(bid.body.currentBid ?? bid.body.auction?.currentBid)).toBe(320);

    const list = await request(app).get('/api/auctions?status=active');
    const listed = list.body.auctions.find((a) => String(a._id) === String(auction._id));
    expect(listed.currency).toBe('EUR');
    expect(Number(listed.currentBid)).toBe(320);
    // €320 = $347.83 for cross-currency ordering.
    expect(Number(listed.priceUsd)).toBe(round2(toUsdAmount(320, 'EUR')));

    const stored = await Auction.findById(auction._id).lean();
    expect(stored.currency).toBe('EUR');
  });

  test('loyalty credit is paid in EUR and never more than the points are worth', async () => {
    await LoyaltyProgram.create({ user: state.buyer.user._id, points: 7, tier: 'Silver', pointsHistory: [] });
    const res = await authed(request(app).post('/api/loyalty/redeem'), state.buyerToken).send({ amount: 7 });
    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('EUR');
    // $0.07 = €0.0644, truncated to €0.06.
    expect(res.body.credit).toBe(0.06);

    const fresh = await User.findById(state.buyer.user._id).lean();
    expect(fresh.balance.currency).toBe('EUR');
    expect(fresh.balance.available).toBe(0.06);
  });
});

describe('Italy release: fulfilment and EU consumer rights', () => {
  test('the seller hands the parcel to the carrier and the buyer confirms receipt', async () => {
    const { orderId, txn } = state.purchase;
    const order = await Order.findById(orderId).lean();
    expect(order).toBeTruthy();

    const ship = await authed(request(app).post(`/api/orders/${orderId}/ship`), state.sellerToken)
      .send({ shipmentIndex: 0 });
    if (ship.status !== 200) console.log('DBG ship', ship.status, JSON.stringify(ship.body));
    expect(ship.status).toBe(200);

    const deliver = await authed(request(app).post('/api/shipping/mock-deliver'), state.buyerToken)
      .send({ transactionId: String(txn._id) });
    expect(deliver.status).toBe(200);

    const confirm = await authed(
      request(app).post(`/api/orders/${txn._id}/confirm-received`), state.buyerToken,
    ).send({});
    expect(confirm.status).toBe(200);
  });

  test('an Italian buyer keeps the 14-day EU withdrawal window from delivery', async () => {
    const { txn } = state.purchase;

    // Six days after delivery: past the platform's 5-day policy, inside the EU
    // 14-day right of withdrawal that Italian consumer law grants.
    const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
    await Transaction.updateOne(
      { _id: txn._id },
      {
        $set: {
          status: 'delivered',
          'shipping.actualDelivery': sixDaysAgo,
          'buyerConfirmed.confirmedAt': sixDaysAgo,
        },
      },
    );

    expect(returnWindowFor('IT')).toBe(14 * 24 * 60 * 60 * 1000);

    const lifecycle = await authed(
      request(app).get(`/api/orders/${txn._id}/status`), state.buyerToken,
    );
    expect(lifecycle.status).toBe(200);
    expect(lifecycle.body.eligibility?.canReturn).toBe(true);
    const windowEnd = new Date(lifecycle.body.eligibility.returnWindowEnd).getTime();
    const daysShown = (windowEnd - sixDaysAgo.getTime()) / (24 * 60 * 60 * 1000);
    expect(Math.round(daysShown)).toBe(14);

    const eligible = await authed(request(app).get('/api/returns/eligible'), state.buyerToken);
    expect(eligible.status).toBe(200);
    const item = (eligible.body.eligible || []).find((e) => String(e.transactionId) === String(txn._id));
    expect(item?.returnWindowDays).toBe(14);

    const requestReturn = await requestOrderReturnWithEvidence(app, {
      token: state.buyerToken, transactionId: txn._id,
      reason: 'Non conforme alla descrizione', condition: 'Good',
    });
    if (requestReturn.status !== 200) console.log('DBG return', requestReturn.status, JSON.stringify(requestReturn.body));
    expect(requestReturn.status).toBe(200);
  });
});

describe('Italy release: seller and platform reporting', () => {
  test('seller analytics are EUR with USD reporting, balance names its unit', async () => {
    const balance = await authed(request(app).get('/api/payouts/balance'), state.sellerToken);
    expect(balance.status).toBe(200);
    expect(balance.body.currency).toBe('USD');
    expect(balance.body.accountCurrency).toBe('EUR');

    const sales = await authed(request(app).get('/api/analytics/sales'), state.sellerToken);
    expect(sales.status).toBe(200);
    const rows = sales.body.sales || sales.body;
    const eurSale = rows.find((r) => r.currency === 'EUR');
    expect(eurSale).toBeTruthy();
    expect(round2(eurSale.amount)).toBe(250);
    expect(round2(eurSale.amountUsd)).toBe(round2(250 / EUR_RATE));
  });

  test('the platform admin console requires an admin and serves the Italian market', async () => {
    expect((await authed(request(app).get('/api/admin/dashboard'), state.buyerToken)).status).toBe(403);
    expect((await authed(request(app).get('/api/admin/dashboard'), state.adminToken)).status).toBe(200);
  });
});

describe('Italy release: VAT readiness', () => {
  test('Italy has a 22% IVA rate configured on item + shipping', () => {
    const tax = calculateTax('IT', 'RM', 100, 10);
    expect(tax.taxType).toBe('vat');
    expect(tax.taxRate).toBe(0.22);
    expect(tax.taxAmount).toBe(24.2);
    expect(tax.currency).toBe('EUR');
  });

  test('checkout currently records zero tax — IVA collection is the open release blocker', () => {
    // Deliberately the CURRENT contract, not an endorsement: config/tax.js
    // declares Italy's 22% IVA but every checkout writes `tax: 0`. Collecting it
    // changes the authorized amount, refunds, receipts and VAT remittance, and
    // needs a finance decision (inclusive vs exclusive, OSS/IOSS), so the suite
    // makes the gap visible instead of quietly passing it.
    const { txn } = state.purchase;
    expect(txn.paymentBreakdown.tax).toBe(0);
    const ivaIfCollected = calculateTax(
      'IT', 'RM', txn.paymentBreakdown.subtotal, txn.paymentBreakdown.shippingCost,
    ).taxAmount;
    expect(ivaIfCollected).toBeGreaterThan(0);
    console.warn(`[IT release] IVA not collected on order ${txn._id}: expected EUR ${ivaIfCollected.toFixed(2)} at 22%`);
  });
});
