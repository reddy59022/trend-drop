/**
 * MONEY PATH AUDIT (TDD round 28)
 *
 * After TDD R26 closed the `cart/checkout` amount-parity hole, every route that
 * commits money was re-audited. The audit has two halves:
 *
 *   PART 1 — a SELF-MAINTAINING structural guard. Any route file that resolves
 *   a CLIENT-SUPPLIED payment intent (findPaymentIntent / retrievePaymentIntent)
 *   takes money on the strength of that intent, so it must prove the intent is
 *   worth what is being charged (verifyIntentAmount). This test reads the route
 *   directory at runtime: a brand-new money path that forgets the check fails
 *   here instead of shipping. It also asserts the audited set is non-empty, so
 *   the guard can never pass vacuously by scanning nothing.
 *
 *   PART 2 — the behavioural hole the audit found. POST /api/loyalty/earn used
 *   to mint points from a CLIENT-SUPPLIED purchaseAmount with no proof of
 *   purchase, and POST /api/loyalty/redeem converted points to a discount.
 *   /earn is closed now; purchase points are awarded only by order settlement.
 *   /redeem may convert only a balance that was actually earned, into account
 *   credit at a fixed rebate rate.
 */

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../server');
const User = require('../models/User');
const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../config/security');

const JWT_SECRET = getJwtSecret();
const US = { fullName: 'T', street1: '1 St', city: 'NYC', state: 'NY', postalCode: '10001', country: 'US' };
const ROUTES_DIR = path.join(__dirname, '..', 'routes');

const makeUser = async (name, email) => {
  const user = await User.create({
    name, email, password: 'password123', country: 'US', currency: 'USD',
    emailVerified: true, authProvider: 'email',
    shippingAddress: { ...US },
  });
  const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '30d' });
  return { user, token };
};

const earn = (token, body) => request(app)
  .post('/api/loyalty/earn')
  .set('Authorization', `Bearer ${token}`)
  .send(body);

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('MONEY PATH AUDIT — structural guard over client-supplied payment intents', () => {
  // "Consuming" an intent = taking a sale on the strength of it. In this
  // codebase that is either binding it to the order (verifyIntentBinding, the
  // auth-only flow: cart / buy-now) or capturing it (confirm-batch / offers).
  // Whatever the mechanism, the amount must then be proved against the order —
  // binding WITHOUT amount parity is exactly the TDD R26 hole.
  const CONSUMES_INTENT = /verifyIntentBinding\s*\(|capturePaymentIntent\s*\(/;
  const RESOLVES_INTENT = /findPaymentIntent\s*\(|retrievePaymentIntent\s*\(/;
  const VERIFIES_AMOUNT = /verifyIntentAmount\s*\(/;
  const stripComments = (source) => source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  const scanRoutes = () => fs.readdirSync(ROUTES_DIR)
    .filter((f) => f.endsWith('.js'))
    .map((file) => ({ file, code: stripComments(fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8')) }));

  test('every route that consumes a client-supplied intent also verifies its amount', () => {
    const audited = [];
    const offenders = [];
    for (const { file, code } of scanRoutes()) {
      if (!CONSUMES_INTENT.test(code)) continue;
      audited.push(file);
      if (!VERIFIES_AMOUNT.test(code)) offenders.push(file);
    }

    try {
      fs.writeFileSync('/tmp/money-path-audit.json',
        JSON.stringify({ consumesIntent: audited, offenders, generatedAt: new Date().toISOString() }, null, 2));
    } catch (err) { /* artifact is best-effort only */ }

    expect(audited.length).toBeGreaterThanOrEqual(3); // anti-vacuity: cart, transactions, payments
    expect(offenders).toEqual([]);
  });

  test('intent readers that never consume it are a reviewed, documented allowlist', () => {
    // These routes resolve a payment intent only to read its STATUS, and the id
    // always comes from our own ledger (txn.payout.transactionId /
    // paymentBreakdown.paymentIntentId) — never from the request body. The
    // money they move is a stored/partial ledger amount, so an amount-parity
    // check would be wrong here. Pinned so that a NEW route cannot join this
    // set without a deliberate review.
    //
    // auctions.js is the one reviewed exception to "the id comes from our
    // ledger": a bid carries the bidder's own authorization id, but the route
    // only accepts it when a stored AuctionBidAuthorization for this auction
    // and bidder matches that id AND the bid amount, and it then proves the
    // intent worth with verifyIntentAmount before recording the bid. It never
    // captures — the winner is charged by the settlement path.
    const REVIEWED_STATUS_ONLY = [
      'admin.js', 'auctions.js', 'escrow.js', 'orderLifecycle.js', 'returns.js',
    ];

    const statusOnly = scanRoutes()
      .filter(({ code }) => RESOLVES_INTENT.test(code) && !CONSUMES_INTENT.test(code))
      .map(({ file }) => file)
      .sort();

    expect(statusOnly).toEqual(REVIEWED_STATUS_ONLY);
  });

  test('the amount check is never satisfied by a hard-coded zero expectation', () => {
    const files = fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.js'));
    const offenders = [];
    for (const file of files) {
      const source = fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8');
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      // verifyIntentAmount(x, 0) would disable the gate for any real intent.
      if (/verifyIntentAmount\([^)]*,\s*0\s*\)/.test(code)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});

describe('MONEY PATH AUDIT — loyalty points are server-awarded only', () => {
  test('a client-declared purchase cannot mint points', async () => {
    const u = await makeUser('AuditLoy1', `auditloy1_${Date.now()}@test.com`);

    const first = await earn(u.token, { reason: 'purchase', purchaseAmount: 10000 });
    expect(first.status).toBe(410);

    const after = await request(app).get('/api/loyalty').set('Authorization', `Bearer ${u.token}`);
    expect(after.body.points).toBe(0);
  });

  test('fixed-value reasons cannot be farmed, either', async () => {
    const u = await makeUser('AuditLoy2', `auditloy2_${Date.now()}@test.com`);

    for (const reason of ['referral', 'signup', 'review', 'anniversary']) {
      const res = await earn(u.token, { reason });
      expect(res.status).toBe(410);
    }

    const after = await request(app).get('/api/loyalty').set('Authorization', `Bearer ${u.token}`);
    expect(after.body.points).toBe(0);
  });

  test('redeeming cannot convert unearned points into value', async () => {
    const u = await makeUser('AuditLoy3', `auditloy3_${Date.now()}@test.com`);

    const res = await request(app)
      .post('/api/loyalty/redeem')
      .set('Authorization', `Bearer ${u.token}`)
      .send({ amount: 100 });
    expect(res.status).toBe(400);

    const after = await request(app).get('/api/loyalty').set('Authorization', `Bearer ${u.token}`);
    expect(after.body.points).toBe(0);
    const fresh = await User.findById(u.user._id).lean();
    expect(fresh.balance.available).toBe(0);
  });
});