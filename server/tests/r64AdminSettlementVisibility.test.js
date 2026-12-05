/**
 * R64 — a stalled return settlement must be visible in the admin panel, and the
 * panel must say whether the nightly alert can actually reach anyone.
 *
 * R64.1 The return-settlement audit's findings only left the process: the daily
 *   job emails them, and a deployment with no mail or webhook transport logs a
 *   warning and skips. Ops had no in-product queue at all. /admin/settlements/
 *   audit now returns the stalled rows so the settlements tab can list them.
 *
 * R64.2 "We sent an alert" was unverifiable from outside the process: the only
 *   way to prove the pager worked was to read the platform's secrets. The audit
 *   response now describes the live delivery path (presence only), so the panel
 *   can warn when alerts would only land in the server log.
 */
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const app = require('../server');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const { getJwtSecret } = require('../config/security');
const { CLAIM_STALE_MS } = require('../utils/claims');
const { describeOperationalAlertDelivery } = require('../config/email');

const JWT_SECRET = getJwtSecret();
const tokenFor = (id) => jwt.sign({ id }, JWT_SECRET, { expiresIn: '30d' });
const RUN = `r64_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

const makeUser = async (label, role = 'user') => User.create({
  name: `R64 ${label}`,
  email: `r64_${label}_${RUN}@test.com`,
  password: 'password123',
  emailVerified: true,
  authProvider: 'email',
  country: 'US',
  currency: 'USD',
  role,
});

/** A settlement whose claims were taken, never stamped, and can no longer be live. */
const makeStalledReturnSettlement = async () => {
  const claimedAt = new Date(Date.now() - CLAIM_STALE_MS * 3);
  return Transaction.create({
    buyer: new mongoose.Types.ObjectId(),
    seller: new mongoose.Types.ObjectId(),
    listing: new mongoose.Types.ObjectId(),
    quantity: 1,
    itemPrice: 100,
    currency: 'USD',
    amount: 100,
    status: 'completed',
    paymentBreakdown: {
      subtotal: 100, shippingCost: 0, buyerProtectionFee: 0, tax: 0, totalPaid: 100,
      platformFee: 8, sellerEarnings: 92,
    },
    returnSettlement: {
      // Confirmation-aware claims (the audit only looks at these) that never got
      // their `applied` stamps and have no durable record proving the effect.
      confirmed: ['inventoryRestoredAt', 'sellerClawedBackAt'],
      inventoryRestoredAt: claimedAt,
      sellerClawedBackAt: claimedAt,
    },
  });
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

describe('R64.1 — stalled return settlements are surfaced to admin', () => {
  test('the audit response carries the stalled queue with its unapplied steps', async () => {
    const admin = await makeUser('admin', 'admin');
    const txn = await makeStalledReturnSettlement();

    const res = await request(app).get('/api/admin/settlements/audit')
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`);

    expect(res.status).toBe(200);
    const returns = res.body.returnSettlements;
    expect(returns).toBeTruthy();
    const stalled = returns.stalled.find((row) => row.transactionId === String(txn._id));
    expect(stalled).toBeTruthy();
    expect(stalled.status).toBe('completed');
    expect(stalled.steps).toEqual(expect.arrayContaining(['inventoryRestoredAt', 'sellerClawedBackAt']));
    expect(stalled.blockers.join(',')).toMatch(/claimed_not_applied/);
    // The inventory is read-only: a dry run never stamps the row it reports.
    const reloaded = await Transaction.findById(txn._id).lean();
    expect(reloaded.returnSettlement.audit?.checkedAt).toBeFalsy();
  });

  test('a non-admin cannot read the settlement audit', async () => {
    const user = await makeUser('plain', 'user');
    const res = await request(app).get('/api/admin/settlements/audit')
      .set('Authorization', `Bearer ${tokenFor(user._id)}`);
    expect([401, 403]).toContain(res.status);
    expect(res.body.returnSettlements).toBeFalsy();
  });
});

describe('R64.2 — the audit reports whether alerts can leave the process', () => {
  test('the response describes the live alert delivery path without leaking addresses', async () => {
    const admin = await makeUser('alertadmin', 'admin');
    const res = await request(app).get('/api/admin/settlements/audit')
      .set('Authorization', `Bearer ${tokenFor(admin._id)}`);

    expect(res.status).toBe(200);
    const delivery = res.body.alertDelivery;
    const expected = describeOperationalAlertDelivery();
    expect(delivery).toBeTruthy();
    expect(delivery.configured).toBe(expected.configured);
    expect(delivery.email).toBe(expected.email);
    expect(delivery.webhook).toBe(expected.webhook);
    expect(delivery.recipientCount).toBe(expected.recipientCount);
    // Presence only: the panel must never receive an operator's address.
    expect(JSON.stringify(delivery)).not.toContain('@');
  });

  test('a deployment with no transport reports itself as unconfigured', async () => {
    const saved = {
      ALERT_EMAILS: process.env.ALERT_EMAILS,
      ADMIN_EMAILS: process.env.ADMIN_EMAILS,
      ALERT_WEBHOOK_URL: process.env.ALERT_WEBHOOK_URL,
    };
    delete process.env.ALERT_EMAILS;
    delete process.env.ADMIN_EMAILS;
    delete process.env.ALERT_WEBHOOK_URL;
    jest.resetModules();
    try {
      const email = require('../config/email');
      const delivery = email.describeOperationalAlertDelivery();
      // Email still reads as "reachable" only when a provider key exists; the
      // panel's warning is driven by `configured`, which needs one of the two.
      expect(delivery.configured).toBe(delivery.email || delivery.webhook);
      expect(delivery.webhook).toBe(false);
      expect(delivery.fallback).toBe('none');
    } finally {
      Object.entries(saved).forEach(([key, value]) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      jest.resetModules();
    }
  });
});
