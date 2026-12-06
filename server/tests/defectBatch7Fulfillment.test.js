/**
 * Defect batch 7 — fulfillment, returns and shipping.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents (see each test's comment for the defect).
 */
const mongoose = require('mongoose');

jest.mock('../services/returnLabelService', () => ({
  generateReturnLabel: jest.fn(),
}));

const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Return = require('../models/Return');
const ReturnCaptureTicket = require('../models/ReturnCaptureTicket');
const { claimTransaction } = require('../utils/claims');
const { refundFor, deliveryFor, DAY_MS } = require('../services/returnPolicy');
const { consumeCaptureEvidence } = require('../services/returnEvidence');
const { syncOutboundTracking } = require('../services/outboundTrackingSync');
const { applyTransactionToShipment } = require('../services/orderShipmentSync');
const { sellerParcelAddress } = require('../services/shippingPurchase');
const { recordReturnTrackingEvent } = require('../services/returnShipmentSync');
const { approveReturn } = require('../services/returnApproval');
const { generateReturnLabel } = require('../services/returnLabelService');

const RUN = `b7f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
let seq = 0;

const mkUser = async (name) => {
  seq += 1;
  return User.create({
    name,
    email: `${name.toLowerCase()}_${RUN}_${seq}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    shippingAddress: {
      fullName: name, street1: '9 Origin St', city: 'Austin', state: 'TX',
      postalCode: '78702', country: 'US', phone: '+15555550123',
    },
  });
};

let seller;
let buyer;
let listing;

const mkTransaction = async (overrides = {}) => Transaction.create({
  listing: listing._id,
  buyer: buyer._id,
  seller: seller._id,
  itemPrice: 100,
  currency: 'USD',
  quantity: 1,
  paymentBreakdown: { subtotal: 100, totalPaid: 115, sellerEarnings: 92 },
  status: 'pending',
  ...overrides,
});

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
  seller = await mkUser('B7F Seller');
  buyer = await mkUser('B7F Buyer');
  listing = await Listing.create({
    title: `B7F listing ${RUN}`,
    description: 'For defect batch 7',
    price: 100,
    category: 'Men',
    condition: 'New with tags',
    images: ['https://example.com/b7f.jpg'],
    seller: seller._id,
    quantity: 5,
    currency: 'USD',
    status: 'active',
  });
});

afterAll(async () => {
  await Promise.all([
    Return.deleteMany({ listing: listing && listing._id }),
    ReturnCaptureTicket.deleteMany({ buyer: buyer && buyer._id }),
    Transaction.deleteMany({ listing: listing && listing._id }),
    Order.deleteMany({ 'shipments.seller': seller && seller._id }),
  ]);
  if (listing) await Listing.deleteOne({ _id: listing._id });
  await User.deleteMany({ _id: { $in: [seller, buyer].filter(Boolean).map((u) => u._id) } });
});

describe('Defect batch 7 — fulfillment', () => {
  test('B7F.1 a caller-supplied $or filter is not silently dropped by the claim', async () => {
    // Defect: claimTransaction spread extraFilter and then wrote its own `$or`,
    // so an `$or` in extraFilter disappeared and the claim was granted even
    // though the transaction did not satisfy the caller's filter.
    const txn = await mkTransaction({ status: 'pending' });

    const claimed = await claimTransaction({
      _id: txn._id,
      flag: 'completionProcessing',
      claimedAt: 'completionClaimedAt',
      extraFilter: { $or: [{ status: 'completed' }, { status: 'buyer_confirmed' }] },
    });

    expect(claimed).toBeNull();
    const untouched = await Transaction.findById(txn._id).select('completionProcessing').lean();
    expect(untouched.completionProcessing).not.toBe(true);
  });

  test('B7F.2 extraFilter cannot retarget the claim at a different transaction', async () => {
    // Defect: `{ _id, ...extraFilter }` let extraFilter._id override the row the
    // caller asked to claim, so one order could be claimed while another was
    // reported as the claimed one.
    const target = await mkTransaction({ status: 'pending' });
    const other = await mkTransaction({ status: 'pending' });

    await expect(claimTransaction({
      _id: target._id,
      flag: 'completionProcessing',
      claimedAt: 'completionClaimedAt',
      extraFilter: { _id: other._id },
    })).rejects.toThrow(/extraFilter/);

    const otherDoc = await Transaction.findById(other._id).select('completionProcessing').lean();
    expect(otherDoc.completionProcessing).not.toBe(true);
  });

  test('B7F.3 a return never refunds more than the buyer actually paid', async () => {
    // Defect: when totalPaid was 0 (a fully discounted order) refundFor fell
    // back to the listing price, turning the return into a payout.
    const buyerFault = refundFor({
      responsibility: 'buyer', totalPaid: 0, itemPrice: 50, labelCost: 5,
    });
    expect(buyerFault.refundAmount).toBe(0);

    const sellerFault = refundFor({ responsibility: 'seller', totalPaid: 0, itemPrice: 50 });
    expect(sellerFault.refundAmount).toBe(0);
  });

  test('B7F.4 a delivered parcel with no timestamp does not restart the return window', async () => {
    // Defect: deliveryFor used Date.now() for a delivered parcel whose
    // deliveredAt was missing, so an item delivered a month ago looked
    // delivered today and the 3-day window reopened.
    const delivery = deliveryFor({
      transaction: { status: 'shipped' },
      shipment: { status: 'delivered', deliveredAt: null },
    });

    // No timestamp evidence at all: the date is unknown, and "now" would have
    // handed the buyer a fresh 3-day window on an item delivered long ago.
    expect(delivery.at).toBeNull();
    expect(delivery.basis).toBe('none');

    const lastWrite = new Date(Date.now() - 30 * DAY_MS);
    const documented = deliveryFor({
      transaction: { status: 'shipped', updatedAt: lastWrite },
      shipment: { status: 'delivered', deliveredAt: null },
    });
    expect(documented.at.getTime()).toBeLessThan(Date.now() - 29 * DAY_MS);
  });

  test('B7F.5 return evidence rejects oversized and non-image uploads', async () => {
    // Defect: consumeCaptureEvidence accepted any Buffer as a live photo, so a
    // 20 MB payload or a text file was hashed and stored as evidence.
    const ticket = await ReturnCaptureTicket.create({
      buyer: buyer._id,
      transaction: new mongoose.Types.ObjectId(),
      nonce: `nonce_${RUN}`,
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 1000),
    });
    const captures = [{ capturedAt: new Date() }];

    await expect(consumeCaptureEvidence({
      ticketId: String(ticket._id),
      buyerId: buyer._id,
      transactionId: ticket.transaction,
      files: [{ buffer: Buffer.alloc(6 * 1024 * 1024), mimetype: 'image/jpeg' }],
      captures,
    })).rejects.toMatchObject({ status: 400 });

    const imageTicket = await ReturnCaptureTicket.create({
      buyer: buyer._id,
      transaction: new mongoose.Types.ObjectId(),
      nonce: `nonce2_${RUN}`,
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 1000),
    });
    await expect(consumeCaptureEvidence({
      ticketId: String(imageTicket._id),
      buyerId: buyer._id,
      transactionId: imageTicket.transaction,
      files: [{ buffer: Buffer.from('not an image'), mimetype: 'text/plain' }],
      captures,
    })).rejects.toMatchObject({ status: 400 });
  });

  test('B7F.6 the tracker poll honours autoTracking.nextCheck instead of re-polling every run', async () => {
    // Defect: the poll query sorted by lastChecked but never filtered on
    // nextCheck, so the same head of the queue was re-polled on every run and
    // the backlog behind the limit starved.
    const now = new Date();
    const due = await mkTransaction({
      status: 'shipped',
      shipping: {
        trackerId: `trk_due_${RUN}`,
        trackingNumber: `1Z${RUN}`,
        labelCreatedDate: new Date(now.getTime() - 2 * DAY_MS),
      },
      autoTracking: { lastChecked: new Date(now.getTime() - 60 * 1000), nextCheck: new Date(now.getTime() - 1000) },
    });
    const notDue = await mkTransaction({
      status: 'shipped',
      shipping: {
        trackerId: `trk_wait_${RUN}`,
        trackingNumber: `1Y${RUN}`,
        labelCreatedDate: new Date(now.getTime() - 2 * DAY_MS),
      },
      autoTracking: { lastChecked: new Date(now.getTime() - 500), nextCheck: new Date(now.getTime() + DAY_MS) },
    });

    const summary = await syncOutboundTracking({ now, limit: 100 });

    expect(summary.scanned).toBe(1);
    const skipped = await Transaction.findById(notDue._id).select('autoTracking').lean();
    expect(skipped.autoTracking.attempts || 0).toBe(0);
    expect(String(due._id)).toBeTruthy();
  });

  test('B7F.7 a delivered transaction without a timestamp does not fabricate a delivery date', async () => {
    // Defect: timestampFor returned `new Date()` when neither actualDelivery nor
    // tracking history existed, so the order parcel's deliveredAt was stamped
    // with the reconciliation time and the return/escrow clocks restarted.
    const shipment = { status: 'shipped', items: [], trackingNumber: '', carrier: '', trackingUrl: '', shippedAt: null, deliveredAt: null };
    const transaction = {
      _id: new mongoose.Types.ObjectId(),
      status: 'delivered',
      shipping: {},
    };

    applyTransactionToShipment(shipment, transaction);

    expect(shipment.status).toBe('delivered');
    expect(shipment.deliveredAt).toBeNull();
  });

  test('B7F.8 an invalid seller ship-from address is refused before the carrier call', async () => {
    // Defect: sellerParcelAddress checked only that fields were present, so a
    // bogus state code or ZIP reached EasyPost and the purchase failed with a
    // provider 502 after the buyer's card was authorized.
    expect(() => sellerParcelAddress({
      name: 'Bad Address Seller',
      shippingAddress: {
        fullName: 'Bad Address Seller',
        street1: '9 Nowhere St',
        city: 'Austin',
        state: 'ZZ',
        postalCode: 'abc',
        country: 'US',
      },
    })).toThrow(/ship-from address/i);

    try {
      sellerParcelAddress({
        name: 'Bad Address Seller',
        shippingAddress: {
          fullName: 'Bad Address Seller', street1: '9 Nowhere St', city: 'Austin',
          state: 'ZZ', postalCode: 'abc', country: 'US',
        },
      });
    } catch (error) {
      expect(error.status).toBe(409);
      expect(error.code).toBe('SELLER_SHIP_FROM_MISSING');
      expect(error.missing).toEqual(expect.arrayContaining(['state', 'postal code']));
    }
  });

  test('B7F.9 a return carrier event cannot rewrite the return tracking number', async () => {
    // Defect: recordReturnTrackingEvent assigned trackingNumber unconditionally,
    // so a late or hostile webhook re-pointed an in-flight return at another
    // parcel (the outbound path already only trusts the first number).
    const txn = await mkTransaction({
      status: 'return_accepted',
      returnDetails: { trackingNumber: `RTKA_${RUN}`, trackingStatus: 'label_created' },
    });
    const returnRequest = await Return.create({
      transaction: txn._id,
      buyer: buyer._id,
      seller: seller._id,
      listing: listing._id,
      reason: 'Defective',
      status: 'approved',
      trackingNumber: `RTKA_${RUN}`,
      returnTrackingNumber: `RTKA_${RUN}`,
      trackingStatus: 'label_created',
    });

    await recordReturnTrackingEvent({
      returnRequest,
      transaction: txn,
      status: 'in_transit',
      trackingNumber: `RTKB_${RUN}`,
    });

    const reloaded = await Return.findById(returnRequest._id).select('trackingNumber returnTrackingNumber').lean();
    expect(reloaded.trackingNumber).toBe(`RTKA_${RUN}`);
    expect(reloaded.returnTrackingNumber).toBe(`RTKA_${RUN}`);
  });

  test('B7F.10 an order-mirror write failure does not fail an approved, paid-for return', async () => {
    // Defect: txn.save() ran outside any catch after the label was bought and
    // the return marked approved, so a transient write error returned 500, the
    // seller had paid postage and the retry was refused as "not pending".
    generateReturnLabel.mockResolvedValue({
      trackingNumber: `RTKC_${RUN}`,
      labelUrl: 'https://example.com/label.pdf',
      trackerId: `trk_${RUN}`,
      label: 'UPS Ground',
      cost: 7,
    });
    const txn = await mkTransaction({ status: 'return_requested' });
    const returnRequest = await Return.create({
      transaction: txn._id,
      buyer: buyer._id,
      seller: seller._id,
      listing: listing._id,
      reason: 'Defective',
      status: 'pending',
      returnShippingResponsibility: 'buyer',
    });

    const saveSpy = jest.spyOn(Transaction.prototype, 'save').mockRejectedValueOnce(new Error('write unavailable'));
    try {
      await expect(approveReturn({
        returnId: returnRequest._id,
        sellerId: seller._id,
      })).resolves.toBeTruthy();
    } finally {
      saveSpy.mockRestore();
    }

    const reloaded = await Return.findById(returnRequest._id).select('status returnTrackingNumber').lean();
    expect(reloaded.status).toBe('approved');
    expect(reloaded.returnTrackingNumber).toBe(`RTKC_${RUN}`);
  });
});
