/**
 * R63 — the return-settlement audit runs on a schedule and pages someone.
 *
 * Detecting a claimed-but-never-applied return step is only worth anything if
 * it happens without a human remembering a script. The audit cannot repair the
 * step (re-running a claimed step is what applies it twice), so the scheduled
 * job's whole product is an operational alert. These tests pin that:
 *   - a stall pages once, and the row being stamped is the de-duplication;
 *   - an undelivered alert hands the row back so the next run tries again;
 *   - a clean run stays quiet;
 *   - the job is actually registered on a daily schedule.
 */
const mongoose = require('mongoose');

jest.mock('../config/email', () => {
  const actual = jest.requireActual('../config/email');
  return {
    ...actual,
    sendOperationalAlert: jest.fn(),
    getOperationalAlertRecipientKey: jest.fn(() => 'r63-recipient-key'),
  };
});

jest.mock('node-cron', () => ({ schedule: jest.fn() }));

const email = require('../config/email');
const cron = require('node-cron');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const { claimReturnStep } = require('../utils/returnSettlement');
const { auditReturnSettlements, initCronJobs } = require('../config/cron');

const tag = () => `${Date.now()}${Math.floor(Math.random() * 100000)}`;
const HOUR = 60 * 60 * 1000;

const mkUser = (name) => User.create({
  name, email: `${name.replace(/\s/g, '')}_${tag()}@test.com`, password: 'password123',
  emailVerified: true, country: 'US', currency: 'USD', authProvider: 'email',
  balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
});

let buyer;
let seller;

const mkTxn = async () => {
  const listing = await Listing.create({
    seller: seller._id, title: `R63 listing ${tag()}`, description: 'r63',
    price: 100, currency: 'USD', category: 'Men', condition: 'Good',
    quantity: 1, quantitySold: 1, available: false, sold: true,
    shipsFrom: 'US', status: 'sold',
  });
  return Transaction.create({
    buyer: buyer._id, seller: seller._id, listing: listing._id,
    itemPrice: 100, currency: 'USD', status: 'return_delivered', quantity: 1,
    paymentBreakdown: {
      subtotal: 100, shippingCost: 0, buyerProtectionFee: 5, tax: 0,
      totalPaid: 105, platformFee: 8, sellerEarnings: 92,
    },
    payout: { status: 'pending' },
  });
};

// A step claimed an hour ago with no applied stamp: the worker died between the
// claim and the action.
const stall = async () => {
  const txn = await mkTxn();
  await claimReturnStep(txn._id, 'inventoryRestoredAt');
  await Transaction.updateOne(
    { _id: txn._id },
    { $set: { 'returnSettlement.inventoryRestoredAt': new Date(Date.now() - HOUR) } },
  );
  return txn;
};

const callsMentioning = (transactionId) => email.sendOperationalAlert.mock.calls
  .filter(([arg]) => String(arg?.text || '').includes(String(transactionId)));

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  buyer = await mkUser('R63 Buyer');
  seller = await mkUser('R63 Seller');
});

beforeEach(() => {
  jest.clearAllMocks();
  email.sendOperationalAlert.mockResolvedValue({ emailSent: true, messageId: 'r63' });
});

afterAll(async () => {
  const ids = [buyer?._id, seller?._id].filter(Boolean);
  await Transaction.deleteMany({ seller: { $in: ids } });
  await Listing.deleteMany({ seller: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
});

describe('R63 — the daily job pages operations about unapplied return steps', () => {
  test('R63.1 a stalled settlement pages once and is stamped as reported', async () => {
    const txn = await stall();

    const report = await auditReturnSettlements();
    expect(report.stalled.some((row) => row.transactionId === String(txn._id))).toBe(true);

    const calls = callsMentioning(txn._id);
    expect(calls).toHaveLength(1);
    expect(calls[0][0].subject).toMatch(/return settlement/i);
    expect(calls[0][0].text).toContain('inventoryRestoredAt');
    expect(calls[0][0].text).toMatch(/never applied/i);

    const stored = await Transaction.findById(txn._id).lean();
    expect(stored.returnSettlement.audit.verdict).toBe('stalled');
    expect(stored.returnSettlement.audit.checkedAt).toBeTruthy();

    // The stamp is the de-duplication: the same stall must not page every night.
    email.sendOperationalAlert.mockClear();
    await auditReturnSettlements();
    expect(callsMentioning(txn._id)).toHaveLength(0);
  });

  test('R63.2 a settlement still inside the window stays queued for the next run', async () => {
    const txn = await mkTxn();
    await claimReturnStep(txn._id, 'inventoryRestoredAt'); // fresh claim

    await auditReturnSettlements();
    expect(callsMentioning(txn._id)).toHaveLength(0);

    // Not paging yet, but the row must NOT be stamped as reviewed: a settlement
    // that is mid-flight tonight is a stall tomorrow, and the nightly job only
    // looks at rows it has not concluded.
    const queued = await Transaction.findById(txn._id).lean();
    expect(queued.returnSettlement.audit.checkedAt).toBeNull();

    await Transaction.updateOne(
      { _id: txn._id },
      { $set: { 'returnSettlement.inventoryRestoredAt': new Date(Date.now() - HOUR) } },
    );
    await auditReturnSettlements();
    expect(callsMentioning(txn._id)).toHaveLength(1);
    expect((await Transaction.findById(txn._id).lean()).returnSettlement.audit.verdict).toBe('stalled');
  });

  test('R63.3 an undelivered alert is re-queued instead of silently reviewed', async () => {
    const txn = await stall();
    email.sendOperationalAlert.mockRejectedValueOnce(new Error('mail provider down'));

    // The job must not throw: a cron tick that rejects would stop the schedule.
    await expect(auditReturnSettlements()).resolves.toBeTruthy();
    expect(callsMentioning(txn._id)).toHaveLength(1);

    // Handed back, so the loss is not marked reviewed when nobody was told.
    const afterFailure = await Transaction.findById(txn._id).lean();
    expect(afterFailure.returnSettlement.audit.checkedAt).toBeNull();

    await auditReturnSettlements();
    const retried = callsMentioning(txn._id);
    expect(retried.length).toBeGreaterThanOrEqual(2);
    expect((await Transaction.findById(txn._id).lean()).returnSettlement.audit.checkedAt).toBeTruthy();
  });

  test('R63.4 the job is registered on a daily schedule', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      initCronJobs();
    } finally {
      process.env.NODE_ENV = previous;
    }
    expect(cron.schedule).toHaveBeenCalledWith('45 3 * * *', expect.any(Function));
  });
});
