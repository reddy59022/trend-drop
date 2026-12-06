/**
 * Defect batch 12 — discount caps, promo attribution, cancelled captures,
 * escrow state writes and subscription activation.
 *
 * Every test below fails against the code as it stood before its fix.
 */
jest.mock('../services/easypostService', () => {
  const actual = jest.requireActual('../services/easypostService');
  let labels = 0;
  return {
    ...actual,
    createShippingLabel: jest.fn(async () => {
      labels += 1;
      return {
        trackingNumber: `EZB12${String(labels).padStart(4, '0')}`,
        carrier: 'USPS',
        carrierCode: 'USPS',
        service: 'Ground Advantage',
        trackingUrl: 'https://easypost.test/track',
        labelUrl: 'https://easypost.test/label.pdf',
        labelPdfUrl: 'https://easypost.test/label.pdf',
        cost: 4,
        provider: 'easypost',
        shipmentId: `shp_b12_${labels}_${Date.now()}`,
        rateId: 'rate_b12',
        trackerId: 'trk_b12',
        estimatedDelivery: new Date(Date.now() + 5 * 86400000),
        status: 'label_created',
        statusHistory: [],
      };
    }),
    refundShippingLabel: jest.fn(async () => ({ refunded: true, status: 'submitted' })),
  };
});

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../server');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Cart = require('../models/Cart');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const Promo = require('../models/Promo');
const Subscription = require('../models/Subscription');
const SubscriptionPayment = require('../models/SubscriptionPayment');
const { sellerReadyFields } = require('./support/sellerReady');

const SECRET = process.env.JWT_SECRET || 'fallback_secret_change_me';
const RUN = `b12_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const ADDR = {
  fullName: 'B12 Buyer', street1: '12 Batch Way', city: 'Austin', state: 'TX',
  postalCode: '78701', country: 'US', phone: '555-0012',
};

jest.setTimeout(30000);

const userIds = [];
const listingIds = [];
const mockIntents = [];

const mkUser = async (name, extra = {}) => {
  const user = await User.create({
    ...sellerReadyFields({ shippingAddress: { ...ADDR, fullName: name } }),
    name,
    email: `${name.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}_${RUN}@test.com`,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
    balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: 'USD' },
    ...extra,
  });
  userIds.push(user._id);
  return user;
};

const tokenFor = (user) => jwt.sign({ id: user._id }, SECRET, { expiresIn: '30d' });

const mkListing = async (seller, price = 60, extra = {}) => {
  const listing = await Listing.create({
    seller: seller._id,
    title: `B12 item ${Math.random().toString(36).slice(2, 8)}`,
    description: 'Defect batch 12 payments',
    price,
    category: 'Men',
    condition: 'New with tags',
    quantity: 5,
    available: true,
    sold: false,
    status: 'active',
    shipsFrom: 'US',
    currency: 'USD',
    weight: 0.5,
    ...extra,
  });
  listingIds.push(listing._id);
  return listing;
};

const mkPromo = async (seller, overrides = {}) => Promo.create({
  code: `B12${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
  seller: seller._id,
  discountType: 'percentage',
  discountValue: 20,
  minPurchaseAmount: 0,
  maxDiscountAmount: 0,
  usageLimit: 0,
  isActive: true,
  applicableCategories: [],
  ...overrides,
});

const createIntent = (buyer, body) => request(app)
  .post('/api/payments/create-intent')
  .set('Authorization', `Bearer ${tokenFor(buyer)}`)
  .send(body);

const confirmIntent = async (buyer, paymentIntentId) => {
  mockIntents.push(paymentIntentId);
  return request(app)
    .post('/api/payments/test-confirm')
    .set('Authorization', `Bearer ${tokenFor(buyer)}`)
    .send({ paymentIntentId });
};

const addToCart = (buyer, listingId, quantity = 1) => request(app)
  .post('/api/cart/items')
  .set('Authorization', `Bearer ${tokenFor(buyer)}`)
  .send({ listingId: String(listingId), quantity });

const versionError = () => {
  const error = new Error('No matching document found for id "x" version 3 modified');
  error.name = 'VersionError';
  return error;
};

const mockIntent = (metadata, { status = 'requires_capture', amount = 0 } = {}) => {
  const id = `pi_b12_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  global.__mockPaymentIntents = global.__mockPaymentIntents || {};
  global.__mockPaymentIntents[id] = {
    id, status, amount, currency: 'usd', client_secret: 'cs_test_mock', metadata,
  };
  mockIntents.push(id);
  return id;
};

beforeAll(async () => {
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/trenddrop_test');
  }
});

afterEach(async () => {
  jest.restoreAllMocks();
  global.__mockRefunds = {};
});

afterAll(async () => {
  for (const id of mockIntents) {
    if (global.__mockPaymentIntents) delete global.__mockPaymentIntents[id];
  }
  await Transaction.deleteMany({ $or: [{ buyer: { $in: userIds } }, { seller: { $in: userIds } }] });
  await Payout.deleteMany({ seller: { $in: userIds } });
  await SubscriptionPayment.deleteMany({ user: { $in: userIds } });
  await Subscription.deleteMany({ seller: { $in: userIds } });
  await Promo.deleteMany({ seller: { $in: userIds } });
  await Cart.deleteMany({ user: { $in: userIds } });
  await Listing.deleteMany({ _id: { $in: listingIds } });
  await User.deleteMany({ _id: { $in: userIds } });
});

describe('Defect batch 12 — create-intent discount caps and eligibility', () => {
  test('B12.1 a percentage promo is capped by its maxDiscountAmount', async () => {
    // Defect: the authorization path applied the raw percentage. A "20% off,
    // max $20" campaign on a $500 sale authorized $100 off — the buyer paid
    // $80 less than the seller agreed to fund. /api/promos/validate caps it,
    // so the quoted discount and the authorized discount disagreed too.
    const seller = await mkUser('B12 Cap Seller');
    const buyer = await mkUser('B12 Cap Buyer');
    const listing = await mkListing(seller, 500);
    const promo = await mkPromo(seller, {
      discountType: 'percentage', discountValue: 20, maxDiscountAmount: 20,
    });

    const base = await createIntent(buyer, {
      items: [{ listingId: String(listing._id), quantity: 1 }],
      shippingAddress: ADDR,
      buyerCountry: 'US',
    });
    expect(base.status).toBe(200);
    mockIntents.push(base.body.paymentIntentId);

    const discounted = await createIntent(buyer, {
      items: [{ listingId: String(listing._id), quantity: 1 }],
      shippingAddress: ADDR,
      buyerCountry: 'US',
      promoCode: promo.code,
    });

    expect(discounted.status).toBe(200);
    mockIntents.push(discounted.body.paymentIntentId);
    expect(discounted.body.promoDiscount).toBe(20);
    expect(Math.round(discounted.body.amount * 100)).toBe(Math.round(base.body.amount * 100) - 2000);
  });

  test('B12.1b a fixed promo is capped by its maxDiscountAmount', async () => {
    // Defect: the cap only ever appeared on /api/promos/validate. A "$50 off,
    // max $10" code authorized the full $50 off the buyer's card.
    const seller = await mkUser('B12 Fixed Cap Seller');
    const buyer = await mkUser('B12 Fixed Cap Buyer');
    const listing = await mkListing(seller, 200);
    const promo = await mkPromo(seller, {
      discountType: 'fixed', discountValue: 50, maxDiscountAmount: 10,
    });

    const res = await createIntent(buyer, {
      items: [{ listingId: String(listing._id), quantity: 1 }],
      shippingAddress: ADDR,
      buyerCountry: 'US',
      promoCode: promo.code,
    });

    expect(res.status).toBe(200);
    mockIntents.push(res.body.paymentIntentId);
    expect(res.body.promoDiscount).toBe(10);
  });

  test('B12.2 a category-restricted promo does not apply to other categories', async () => {
    // Defect: create-intent summed every line the promo's seller owned and
    // never looked at `applicableCategories`. A "Women only" code discounted a
    // cart of men's items, while /api/promos/validate (the screen the buyer
    // sees) refused the same code.
    const seller = await mkUser('B12 Category Seller');
    const buyer = await mkUser('B12 Category Buyer');
    const listing = await mkListing(seller, 200, { category: 'Men' });
    const promo = await mkPromo(seller, {
      discountType: 'fixed', discountValue: 20, applicableCategories: ['Women'],
    });

    const res = await createIntent(buyer, {
      items: [{ listingId: String(listing._id), quantity: 1 }],
      shippingAddress: ADDR,
      buyerCountry: 'US',
      promoCode: promo.code,
    });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/does not apply/i);
    expect(res.body.paymentIntentId).toBeUndefined();
  });
});

describe('Defect batch 12 — payment lifecycle', () => {
  test('B12.3 cancelling an already-captured authorization refunds it', async () => {
    // Defect: /cancel-payment released the intent whatever its state. A
    // captured (succeeded) charge was reported as "No charge was made." and no
    // refund was ever issued, so a failed checkout that had already captured
    // left the buyer's money with the platform silently.
    const buyer = await mkUser('B12 Captured Buyer');
    const paymentIntentId = mockIntent({ buyerId: String(buyer._id) }, { status: 'succeeded', amount: 6000 });

    const res = await request(app)
      .post('/api/payments/cancel-payment')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ paymentIntentId });

    expect(res.status).toBe(200);
    expect(res.body.refunded).toBe(true);
    expect(global.__mockRefunds[paymentIntentId]).toBeTruthy();
    expect(global.__mockPaymentIntents[paymentIntentId].status).toBe('refunded');
  });

  test('B12.4 a shipping quote refuses more units than the listing has', async () => {
    // Defect: the quote endpoint accepted any quantity. The cart page then
    // quoted postage and 2% insurance for units that cannot be bought, and the
    // buyer only learned the bag was short at checkout.
    const seller = await mkUser('B12 Quote Seller');
    const buyer = await mkUser('B12 Quote Buyer');
    const listing = await mkListing(seller, 50, { quantity: 2 });

    const res = await request(app)
      .post('/api/payments/shipping-quote')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ items: [{ listingId: String(listing._id), quantity: 5 }], shippingAddress: ADDR });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/only 2 left/i);
  });
});

describe('Defect batch 12 — cart promo attribution and revalidation', () => {
  test('B12.5 the promo is stamped only on the line it discounted', async () => {
    // Defect: cart checkout wrote `promoId`/`promoCode` on EVERY line of the
    // cart. In a two-seller bag, the seller who issued no discount got a
    // receipt claiming their sale was promoted, and the promo's own reporting
    // (and /promos/:id/use "already counted") saw sales it never discounted.
    const sellerA = await mkUser('B12 Promo Seller');
    const sellerB = await mkUser('B12 Plain Seller');
    const buyer = await mkUser('B12 Promo Buyer');
    const listingA = await mkListing(sellerA, 60);
    const listingB = await mkListing(sellerB, 60);
    const promo = await mkPromo(sellerA, { discountType: 'fixed', discountValue: 6 });

    await addToCart(buyer, listingA._id);
    await addToCart(buyer, listingB._id);

    const intent = await createIntent(buyer, {
      items: [
        { listingId: String(listingA._id), quantity: 1 },
        { listingId: String(listingB._id), quantity: 1 },
      ],
      shippingAddress: ADDR,
      buyerCountry: 'US',
      promoCode: promo.code,
    });
    expect(intent.status).toBe(200);
    await confirmIntent(buyer, intent.body.paymentIntentId);

    const res = await request(app)
      .post('/api/cart/checkout')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ paymentIntentId: intent.body.paymentIntentId, shippingAddress: ADDR });

    expect(res.status).toBe(200);
    const discounted = await Transaction.findOne({ buyer: buyer._id, seller: sellerA._id }).lean();
    const plain = await Transaction.findOne({ buyer: buyer._id, seller: sellerB._id }).lean();
    expect(String(discounted.promoId)).toBe(String(promo._id));
    expect(plain.promoId).toBeNull();
    expect(plain.paymentBreakdown.promoCode).toBe('');
    expect(plain.paymentBreakdown.promoDiscount).toBe(0);
  });

  test('B12.6 a promo the final cart no longer qualifies for is refused', async () => {
    // Defect: the checkout claim checked only isActive/expiry/usageCount. The
    // minimum-spend, category and seller conditions were trusted from the
    // intent's metadata, so a $60 bag completed with a $30 discount from a
    // promo whose minimum was $1000 — the seller funded a discount that never
    // applied.
    const seller = await mkUser('B12 Revalidate Seller');
    const buyer = await mkUser('B12 Revalidate Buyer');
    const listing = await mkListing(seller, 60);
    const promo = await mkPromo(seller, { discountType: 'fixed', discountValue: 5, minPurchaseAmount: 1000 });

    await addToCart(buyer, listing._id);
    const paymentIntentId = mockIntent({
      buyerId: String(buyer._id),
      itemIds: String(listing._id),
      promoDiscount: '5',
      appliedPromoId: String(promo._id),
    });

    const res = await request(app)
      .post('/api/cart/checkout')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ paymentIntentId, shippingAddress: ADDR });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/promo/i);
    expect(await Transaction.countDocuments({ buyer: buyer._id })).toBe(0);
    const after = await Promo.findById(promo._id).lean();
    expect(after.usageCount).toBe(0);
  });
});

describe('Defect batch 12 — escrow state transitions', () => {
  const mkEscrowTxn = async (buyer, seller, listing, extra = {}) => Transaction.create({
    listing: listing._id,
    buyer: buyer._id,
    seller: seller._id,
    quantity: 1,
    itemPrice: 900,
    currency: 'USD',
    status: 'paid',
    paymentBreakdown: { subtotal: 900, totalPaid: 900, sellerEarnings: 828, paymentIntentId: `pi_b12_escrow_${Date.now()}` },
    payout: { status: 'pending' },
    ...extra,
  });

  test('B12.7 initiating escrow is atomic and survives a concurrent transaction edit', async () => {
    // Defect: the route read the transaction and called save(). A concurrent
    // status update (shipment sync, dispute, payout) bumped the version, so
    // the buyer's escrow request died with a VersionError 500.
    const seller = await mkUser('B12 Escrow Init Seller');
    const buyer = await mkUser('B12 Escrow Init Buyer');
    const listing = await mkListing(seller, 900);
    const txn = await mkEscrowTxn(buyer, seller, listing);
    jest.spyOn(Transaction.prototype, 'save').mockRejectedValueOnce(versionError());

    const res = await request(app)
      .post('/api/escrow/initiate')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ transactionId: String(txn._id), amount: 900 });

    expect(res.status).toBe(200);
    const after = await Transaction.findById(txn._id).lean();
    expect(after.escrow.status).toBe('active');
    expect(after.escrow.amount).toBe(900);
  });

  test('B12.8 the escrow notification cannot fail the initiation', async () => {
    // Defect: the seller reminder used notifications.unshift() + save(), so a
    // version bump elsewhere on the account turned a successful escrow into a
    // 500 — the buyer retried and saw "Escrow already active".
    const seller = await mkUser('B12 Escrow Notify Seller');
    const buyer = await mkUser('B12 Escrow Notify Buyer');
    const listing = await mkListing(seller, 900);
    const txn = await mkEscrowTxn(buyer, seller, listing);
    jest.spyOn(User.prototype, 'save').mockRejectedValueOnce(versionError());

    const res = await request(app)
      .post('/api/escrow/initiate')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ transactionId: String(txn._id), amount: 900 });

    expect(res.status).toBe(200);
    const after = await User.findById(seller._id).lean();
    expect(after.notifications.some((n) => /escrow initiated/i.test(n.message || ''))).toBe(true);
  });

  test('B12.9 filing an escrow dispute is atomic and survives a concurrent edit', async () => {
    // Defect: /dispute wrote the whole document back with save(). Besides the
    // 500 on a version bump, a dispute that raced a release could overwrite a
    // settled `released` escrow and re-open a hold the seller had already
    // been paid for.
    const seller = await mkUser('B12 Dispute Seller');
    const buyer = await mkUser('B12 Dispute Buyer');
    const listing = await mkListing(seller, 900);
    const txn = await mkEscrowTxn(buyer, seller, listing, {
      escrow: { status: 'active', amount: 900, releaseConditions: { buyerConfirmed: false, sellerConfirmed: false } },
    });
    jest.spyOn(Transaction.prototype, 'save').mockRejectedValueOnce(versionError());

    const res = await request(app)
      .post('/api/escrow/dispute')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ transactionId: String(txn._id), reason: 'the item arrived damaged' });

    expect(res.status).toBe(200);
    const after = await Transaction.findById(txn._id).lean();
    expect(after.escrow.status).toBe('disputed');
    expect(after.escrow.dispute.reason).toBe('the item arrived damaged');
  });

  test('B12.10 the dispute notification cannot fail the dispute', async () => {
    // Defect: same unshift + save() on the seller, turning a recorded dispute
    // into a 500 with the status already flipped in memory.
    const seller = await mkUser('B12 Dispute Notify Seller');
    const buyer = await mkUser('B12 Dispute Notify Buyer');
    const listing = await mkListing(seller, 900);
    const txn = await mkEscrowTxn(buyer, seller, listing, {
      escrow: { status: 'active', amount: 900, releaseConditions: { buyerConfirmed: false, sellerConfirmed: false } },
    });
    jest.spyOn(User.prototype, 'save').mockRejectedValueOnce(versionError());

    const res = await request(app)
      .post('/api/escrow/dispute')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ transactionId: String(txn._id), reason: 'not as described' });

    expect(res.status).toBe(200);
    const after = await User.findById(seller._id).lean();
    expect(after.notifications.some((n) => /escrow disputed/i.test(n.message || ''))).toBe(true);
  });

  test('B12.11 the seller notification carries the validated dispute reason', async () => {
    // Defect: the notification interpolated the RAW request value while the
    // stored dispute used the trimmed, length-checked text: a padded or
    // non-string reason produced a garbled message the seller cannot act on.
    const seller = await mkUser('B12 Dispute Reason Seller');
    const buyer = await mkUser('B12 Dispute Reason Buyer');
    const listing = await mkListing(seller, 900);
    const txn = await mkEscrowTxn(buyer, seller, listing, {
      escrow: { status: 'active', amount: 900, releaseConditions: { buyerConfirmed: false, sellerConfirmed: false } },
    });

    const res = await request(app)
      .post('/api/escrow/dispute')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ transactionId: String(txn._id), reason: '   the seam is torn   ' });

    expect(res.status).toBe(200);
    const after = await User.findById(seller._id).lean();
    const note = after.notifications.find((n) => /escrow disputed/i.test(n.message || ''));
    expect(note.message).toContain('the seam is torn');
    expect(note.message).not.toMatch(/\s{2,}the seam is torn/);
  });

  test('B12.12 escrow initiation refuses an amount the buyer already had refunded', async () => {
    // Defect: initiate compared the client amount with `totalPaid` only. A
    // transaction whose money was already returned (refunded status) still
    // passed the eligibility check when its document status lagged behind a
    // refund, holding a phantom escrow the release path would later pay out.
    const seller = await mkUser('B12 Escrow Refund Seller');
    const buyer = await mkUser('B12 Escrow Refund Buyer');
    const listing = await mkListing(seller, 900);
    const txn = await mkEscrowTxn(buyer, seller, listing, {
      status: 'paid',
      payout: { status: 'refunded' },
      cancellation: { reason: 'refunded before dispatch', refundAmount: 900 },
    });

    const res = await request(app)
      .post('/api/escrow/initiate')
      .set('Authorization', `Bearer ${tokenFor(buyer)}`)
      .send({ transactionId: String(txn._id), amount: 900 });

    expect(res.status).toBe(400);
    const after = await Transaction.findById(txn._id).lean();
    expect(after.escrow?.status || 'inactive').toBe('inactive');
  });
});

describe('Defect batch 12 — subscription lifecycle', () => {
  test('B12.13 cancelling survives a concurrent subscription edit', async () => {
    // Defect: /cancel read the row and saved it. A concurrent plan read that
    // closed an expired period (or a second tab) bumped the version, so the
    // seller's cancellation answered 500 and never took effect.
    const seller = await mkUser('B12 Cancel Seller');
    await Subscription.create({
      seller: seller._id,
      tier: 'pro',
      status: 'active',
      billingCycle: 'monthly',
      price: 29.99,
      paymentIntentId: `pi_b12_sub_${Date.now()}`,
      endDate: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
    });
    jest.spyOn(Subscription.prototype, 'save').mockRejectedValueOnce(versionError());

    const res = await request(app)
      .post('/api/subscriptions/cancel')
      .set('Authorization', `Bearer ${tokenFor(seller)}`);

    expect(res.status).toBe(200);
    const after = await Subscription.findOne({ seller: seller._id, status: 'active' }).lean();
    expect(after.cancelAtPeriodEnd).toBe(true);
  });

  test('B12.14 an expired period is closed without a 500 on read', async () => {
    // Defect: reading the subscription saved the expired row to close it, so
    // any concurrent write made GET /api/subscriptions answer 500 and the
    // whole account page fail to load.
    const seller = await mkUser('B12 Expired Seller');
    await Subscription.create({
      seller: seller._id,
      tier: 'pro',
      status: 'active',
      billingCycle: 'monthly',
      price: 29.99,
      paymentIntentId: `pi_b12_expired_${Date.now()}`,
      endDate: new Date(Date.now() - 60 * 1000),
    });
    jest.spyOn(Subscription.prototype, 'save').mockRejectedValueOnce(versionError());

    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${tokenFor(seller)}`);

    expect(res.status).toBe(200);
    expect(res.body.tier).toBe('free');
    const closed = await Subscription.findOne({ seller: seller._id, status: 'expired' }).lean();
    expect(closed).toBeTruthy();
  });

  test('B12.15 a failed payment link cannot report a paid activation as failed', async () => {
    // Defect: after the card was captured and the plan activated, the route
    // saved the payment record to link it. A version conflict there threw, the
    // catch deleted the record and answered 500 — the seller was charged, had
    // the plan, but saw "Failed to activate subscription" (and the payment was
    // no longer traceable).
    const seller = await mkUser('B12 Confirm Seller');
    const paymentIntentId = mockIntent({
      type: 'subscription',
      sellerId: String(seller._id),
      tier: 'pro',
      billingCycle: 'monthly',
      amount: '29.99',
    }, { amount: 2999 });
    const originalSave = SubscriptionPayment.prototype.save;
    jest.spyOn(SubscriptionPayment.prototype, 'save').mockImplementation(function failLink(...args) {
      if (this.subscription) return Promise.reject(versionError());
      return originalSave.apply(this, args);
    });

    const res = await request(app)
      .post('/api/subscriptions/confirm')
      .set('Authorization', `Bearer ${tokenFor(seller)}`)
      .send({ paymentIntentId });

    expect(res.status).toBe(200);
    expect(res.body.subscription.tier).toBe('pro');
    const record = await SubscriptionPayment.findOne({ paymentIntentId }).lean();
    expect(record).toBeTruthy();
    expect(String(record.subscription)).toBe(String(res.body.subscription._id));
  });
});
