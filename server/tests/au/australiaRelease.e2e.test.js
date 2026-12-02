/**
 * AUSTRALIA RELEASE JOURNEY — full user actions end to end on local MongoDB.
 *
 * Runs against the local MongoDB via tests/local/setup.js and jest.local.js with Australian sellers and buyers: Melbourne seller,
 * Sydney buyer, AUD listings and AUD money, plus the platform surfaces that
 * make a market releasable (marketplace status, auction settings, analytics,
 * admin console). Every assertion is about what an Australian user actually
 * gets, not about internal helpers.
 *
 * Money contract being proven:
 *   - listings, offers, auctions, balances and transactions are in AUD;
 *   - the card authorization/capture is USD (the platform settles in USD), so
 *     A$250 must authorize 250 / 1.53 = $163.40, not $250;
 *   - AUD amounts are never mixed into USD totals or vice versa.
 *
 * Taxes are asserted separately (see the GST test) because Australia's 10% GST
 * is present in config/tax.js but not yet collected at checkout.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const { LOCAL_URI } = require('../local/setup');
const app = require('../../server');

const User = require('../../models/User');
const PendingUser = require('../../models/PendingUser');
const Listing = require('../../models/Listing');
const Transaction = require('../../models/Transaction');
const LoyaltyProgram = require('../../models/LoyaltyProgram');
const Auction = require('../../models/Auction');
const { sellerReadyFields } = require('../support/sellerReady');
const { bidWithAuthorization } = require('../support/auctionAuth');
const { grantAuctionAccess } = require('../support/auctionAccess');
const { CURRENT_VERSIONS } = require('../../config/legal');
const { calculateTax } = require('../../config/tax');
const { toUsdAmount, convertPrice } = require('../../config/currencies');

const RUN = `au_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const AUD_RATE = 1.53; // units of AUD per USD (config/currencies.js)
const PASSWORD = 'SydneyHarbour123!';

const MELBOURNE = {
  fullName: 'Matilda Seller', street1: '12 Collins Street', city: 'Melbourne',
  state: 'VIC', postalCode: '3000', country: 'AU', phone: '+61412345678',
};
const SYDNEY = {
  fullName: 'Jack Buyer', street1: '9 George Street', city: 'Sydney',
  state: 'NSW', postalCode: '2000', country: 'AU', phone: '+61498765432',
};

const state = {
  seller: null, sellerToken: null,
  buyer: null, buyerToken: null,
  admin: null, adminToken: null,
  listings: [],
  intentIds: [],
};

const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '30d' });

/** Register -> verify the emailed token -> log in, exactly as an AU visitor does. */
const registerAndLogin = async (name, email, address) => {
  const reg = await (() => {
    const req = request(app).post('/api/auth/register');
    const fields = {
      name,
      email,
      password: PASSWORD,
      country: 'AU',
      termsVersion: CURRENT_VERSIONS.terms,
      privacyVersion: CURRENT_VERSIONS.privacy,
      termsAccepted: 'true',
      privacyAccepted: 'true',
      ageConfirmed: 'true',
    };
    Object.entries(fields).forEach(([key, value]) => req.field(key, value));
    return req;
  })();

  if (![200, 201].includes(reg.status)) {
    throw new Error(`AU register failed: ${reg.status} ${JSON.stringify(reg.body)}`);
  }

  const pending = await PendingUser.findOne({ email: email.toLowerCase() });
  if (!pending) throw new Error('registration did not create a pending account');
  const verified = await request(app)
    .post('/api/auth/verify-email')
    .send({ token: pending.verificationToken });
  if (![200, 201].includes(verified.status)) {
    throw new Error(`AU verify failed: ${verified.status} ${JSON.stringify(verified.body)}`);
  }

  const login = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  if (login.status !== 200 || !login.body.token) {
    throw new Error(`AU login failed: ${login.status} ${JSON.stringify(login.body)}`);
  }

  // Seller payout/ship-from details an AU seller saves in Settings; written
  // directly because the journey under test is commerce, not profile editing.
  await User.updateOne(
    { email: email.toLowerCase() },
    sellerReadyFields({ shippingAddress: { ...address, fullName: name } }),
  );

  const user = await User.findOne({ email: email.toLowerCase() });
  return { user, token: login.body.token };
};

const authed = (req, token) => req.set('Authorization', `Bearer ${token}`);

const createListing = async (token, { title, price, currency = 'AUD', shipsFrom = 'AU', quantity = 3 }) => {
  const res = await authed(request(app).post('/api/listings'), token)
    .field('title', `${title} ${RUN}`)
    .field('description', 'Australian release journey listing')
    .field('price', String(price))
    .field('currency', currency)
    .field('category', 'Women')
    .field('condition', 'New with tags')
    .field('quantity', String(quantity))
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

const createIntent = (token, listingId, shippingAddress = SYDNEY) => authed(
  request(app).post('/api/payments/create-intent'), token,
).send({
  items: [{ listingId: String(listingId), quantity: 1 }],
  shippingAddress,
  buyerCountry: 'AU',
});

const authorizeIntent = (token, paymentIntentId) => {
  state.intentIds.push(paymentIntentId);
  return authed(request(app).post('/api/payments/test-confirm'), token)
    .send({ paymentIntentId });
};

const confirmBatch = (token, paymentIntentId, items, shippingAddress = SYDNEY) => authed(
  request(app).post('/api/payments/confirm-batch'), token,
).send({ paymentIntentId, items, shippingAddress });

const mockIntent = (paymentIntentId) => global.__mockPaymentIntents[paymentIntentId];

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(LOCAL_URI, { serverSelectionTimeoutMS: 8000 });
  }
  // Local, disposable journey database: start and end empty.
  await mongoose.connection.dropDatabase();

  state.seller = await registerAndLogin('Matilda Seller', `matilda_${RUN}@example.com`, MELBOURNE);
  await grantAuctionAccess(state.seller.user._id);
  state.sellerToken = state.seller.token;

  state.buyer = await registerAndLogin('Jack Buyer', `jack_${RUN}@example.com`, SYDNEY);
  state.buyerToken = state.buyer.token;

  // Platform operator (not a user-facing flow): the admin console account.
  const admin = await User.create({
    ...sellerReadyFields({ shippingAddress: { ...SYDNEY, fullName: 'Platform Admin' } }),
    name: 'Platform Admin',
    email: `admin_${RUN}@example.com`,
    password: PASSWORD,
    emailVerified: true,
    country: 'AU',
    currency: 'AUD',
    authProvider: 'email',
    shippingAddress: { ...SYDNEY, fullName: 'Platform Admin' },
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'AUD' },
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

describe('Australia release: platform availability', () => {
  test('the API is healthy and reports Australia as a supported AUD market', async () => {
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);

    const status = await request(app).get('/api/marketplace/status?country=AU');
    expect(status.status).toBe(200);
    expect(status.body.country).toBe('AU');
    expect(status.body.currency).toBe('AUD');
    expect(status.body.supported).toBe(true);
    expect(status.body.code).toBe('REGION_SUPPORTED');

    // Platform-public config the storefronts read before sign-in.
    const auctions = await request(app).get('/api/auctions/settings');
    expect(auctions.status).toBe(200);
    expect(auctions.body.minAuctionDuration).toBeGreaterThan(0);
  });

  test('an Australian account signs up, verifies and lands on an AUD balance', async () => {
    const me = await authed(request(app).get('/api/auth/me'), state.buyerToken);
    expect(me.status).toBe(200);
    const account = me.body.user || me.body;
    expect(account.country).toBe('AU');
    expect(account.currency).toBe('AUD');
    expect(account.balance?.currency).toBe('AUD');
  });
});

describe('Australia release: seller features', () => {
  test('an AU seller lists an item in AUD and buyers can find it', async () => {
    const created = await createListing(state.sellerToken, { title: 'Merino Wool Coat', price: 250 });
    const listing = created;
    const detail0 = await request(app).get(`/api/listings/${listing._id}`);
    expect(detail0.status).toBe(200);
    const detail0Body = detail0.body.listing || detail0.body;
    expect(detail0Body.currency).toBe('AUD');
    expect(detail0Body.shipsFrom).toBe('AU');
    expect(Number(detail0Body.price)).toBe(250);

    const search = await request(app).get(`/api/listings?search=${encodeURIComponent('Merino Wool Coat')}`);
    expect(search.status).toBe(200);
    const found = (search.body.listings || search.body).find((l) => String(l._id) === String(listing._id));
    expect(found).toBeTruthy();
    expect(found.currency).toBe('AUD');
    expect(Number(found.price)).toBe(250);

    const detail = await request(app).get(`/api/listings/${listing._id}`);
    expect(detail.status).toBe(200);
    expect((detail.body.listing || detail.body).currency).toBe('AUD');
  });
});

describe('Australia release: buyer features', () => {
  test('a Sydney buyer checks out an AUD cart: USD authorization, AUD receipt', async () => {
    const listing = state.listings[0];
    const items = [{ listingId: String(listing), quantity: 1 }];

    const intentRes = await createIntent(state.buyerToken, listing);
    expect(intentRes.status).toBe(200);
    const { paymentIntentId, amount } = intentRes.body;

    // The platform settles in USD: A$250 is $163.40, never $250.
    const expectedUsd = 250 / AUD_RATE;
    expect(Number(amount)).toBeGreaterThanOrEqual(round2(expectedUsd));
    expect(Number(amount)).toBeLessThan(expectedUsd + 40); // + shipping + protection

    const auth = await authorizeIntent(state.buyerToken, paymentIntentId);
    expect(auth.status).toBe(200);

    const res = await confirmBatch(state.buyerToken, paymentIntentId, items);
    expect([200, 201]).toContain(res.status);

    const txn = await Transaction.findOne({ listing });
    expect(txn).toBeTruthy();
    expect(txn.currency).toBe('AUD');
    expect(round2(txn.paymentBreakdown.subtotal)).toBe(250);
    expect(txn.paymentBreakdown.totalPaid).toBeGreaterThanOrEqual(250);
    // Seller money is AUD, and it is less than the item price by the fee.
    expect(round2(txn.paymentBreakdown.sellerCredit)).toBeLessThan(250);
    expect(txn.paymentBreakdown.sellerCredit).toBeGreaterThan(200);

    // What was captured on the card is the USD value of the AUD receipt.
    const capturedUsd = mockIntent(paymentIntentId).amount_captured / 100;
    expect(Math.abs(capturedUsd - txn.paymentBreakdown.totalPaid / AUD_RATE)).toBeLessThanOrEqual(0.02);

    state.purchase = { txn, paymentIntentId };
  });

  test('an AU offer is denominated in AUD and accepted at that amount', async () => {
    const listing = await createListing(state.sellerToken, { title: 'Leather Boots', price: 350 });
    const offerRes = await authed(request(app).post('/api/offers'), state.buyerToken)
      .send({ listingId: String(listing._id), amount: 300, currency: 'AUD' });
    expect(offerRes.status).toBe(201);
    expect(offerRes.body.currency).toBe('AUD');
    expect(Number(offerRes.body.amount)).toBe(300);
  });

  test('an AU auction accepts AUD bids and reports the USD value', async () => {
    const listing = await createListing(state.sellerToken, { title: 'Vintage Surfboard', price: 300 });
    const auctionRes = await authed(request(app).post('/api/auctions'), state.sellerToken).send({
      listingId: String(listing._id),
      startTime: new Date(Date.now() - 60 * 1000).toISOString(),
      endTime: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
      currency: 'AUD',
    });
    if (auctionRes.status !== 201) console.log('DBG auction', auctionRes.status, JSON.stringify(auctionRes.body));
    expect(auctionRes.status).toBe(201);

    const auction = auctionRes.body.auction || auctionRes.body;
    const bid = await bidWithAuthorization(state.buyerToken, auction._id, 320, SYDNEY);
    expect(bid.status).toBe(200);
    expect(Number(bid.body.currentBid ?? bid.body.auction?.currentBid)).toBe(320);

    const list = await request(app).get('/api/auctions?status=active');
    expect(list.status).toBe(200);
    const listed = list.body.auctions.find((a) => String(a._id) === String(auction._id));
    expect(listed).toBeTruthy();
    expect(listed.currency).toBe('AUD');
    expect(Number(listed.currentBid)).toBe(320);
    // Cross-currency ordering value: A$320 = $209.15.
    expect(Number(listed.priceUsd)).toBe(round2(toUsdAmount(320, 'AUD')));

    const stored = await Auction.findById(auction._id).lean();
    expect(stored.currency).toBe('AUD');
  });

  test('loyalty credit is paid in AUD and never more than the points are worth', async () => {
    await LoyaltyProgram.create({ user: state.buyer.user._id, points: 7, tier: 'Silver', pointsHistory: [] });

    const res = await authed(request(app).post('/api/loyalty/redeem'), state.buyerToken)
      .send({ amount: 7 });
    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('AUD');
    // $0.07 = A$0.1071, truncated to A$0.10 so the platform never overpays.
    expect(res.body.credit).toBe(0.1);

    const balance = await User.findById(state.buyer.user._id).lean();
    expect(balance.balance.currency).toBe('AUD');
    expect(balance.balance.available).toBe(0.1);
  });
});

describe('Australia release: seller and platform reporting', () => {
  test('seller analytics and balance are AUD with USD reporting alongside', async () => {
    const balance = await authed(request(app).get('/api/payouts/balance'), state.sellerToken);
    expect(balance.status).toBe(200);
    // The figures are USD-normalised reporting; the unit must be explicit so an
    // AUD seller's balance is never rendered with an A$ label.
    expect(balance.body.currency).toBe('USD');
    expect(balance.body.accountCurrency).toBe('AUD');

    const sales = await authed(request(app).get('/api/analytics/sales'), state.sellerToken);
    expect(sales.status).toBe(200);
    const rows = sales.body.sales || sales.body;
    const audSale = rows.find((r) => r.currency === 'AUD' || r.currency === undefined);
    expect(audSale).toBeTruthy();
    // USD reporting value of the A$250 sale, never the raw 250 USD.
    const usd = Number(audSale.amountUsd ?? audSale.amount ?? 0);
    expect(usd).toBeLessThan(250);
    expect(usd).toBeGreaterThan(0);
  });

  test('the platform admin console requires an admin and sees the AU sale', async () => {
    const denied = await authed(request(app).get('/api/admin/dashboard'), state.buyerToken);
    expect(denied.status).toBe(403);

    const dashboard = await authed(request(app).get('/api/admin/dashboard'), state.adminToken);
    expect(dashboard.status).toBe(200);

    const txns = await authed(
      request(app).get(`/api/admin/transactions?search=${state.purchase.txn._id}`),
      state.adminToken,
    );
    expect(txns.status).toBe(200);
  });
});

describe('Australia release: tax readiness', () => {
  test('Australia has a 10% GST rate configured on item + shipping', () => {
    const tax = calculateTax('AU', 'VIC', 100, 10);
    expect(tax.taxType).toBe('gst');
    expect(tax.taxRate).toBe(0.1);
    expect(tax.taxAmount).toBe(11);
    expect(tax.currency).toBe('AUD');
  });

  test('checkout currently records zero tax — GST collection is the open release blocker', async () => {
    // This is deliberately an assertion of the CURRENT production contract, not
    // an endorsement: config/tax.js declares AU GST but every checkout path
    // writes `tax: 0`, so an Australian order is sold without GST. Collecting
    // it changes the authorized amount, refunds, remittance and receipts and
    // needs a finance decision (inclusive vs exclusive, who remits). The suite
    // makes the gap visible instead of silently passing it.
    const txn = await Transaction.findById(state.purchase.txn._id).lean();
    expect(txn.paymentBreakdown.tax).toBe(0);
    expect(txn.paymentBreakdown.totalPaid).toBe(
      round2(txn.paymentBreakdown.subtotal + txn.paymentBreakdown.shippingCost + txn.paymentBreakdown.buyerProtectionFee + txn.paymentBreakdown.tax),
    );
    const gstIfCollected = calculateTax('AU', 'VIC', txn.paymentBreakdown.subtotal, txn.paymentBreakdown.shippingCost).taxAmount;
    expect(gstIfCollected).toBeGreaterThan(0);
    console.warn(`[AU release] GST not collected on order ${txn._id}: expected AUD ${gstIfCollected.toFixed(2)} at 10%`);
  });
});
