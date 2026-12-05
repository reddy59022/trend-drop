/**
 * R57 — one seller's return must not freeze the other sellers' money.
 *
 * A consolidated order holds one transaction per seller. When the buyer asks to
 * return seller A's item, seller B's sale has still been delivered and its
 * return window has still elapsed, so B must be paid on schedule. Only the
 * returned transaction is refunded/clawed back; the order becomes fully
 * completed once the remaining items complete, and becomes fully refunded only
 * when every item is back.
 */
const mongoose = require('mongoose');

const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const Order = require('../models/Order');
const Payout = require('../models/Payout');
const { autoProcessOrders } = require('../config/cron');
const { syncOrderFromTransaction } = require('../routes/orderLifecycle');
const { orderStates } = require('../config/orderLifecycle');

const DAY = 24 * 60 * 60 * 1000;
const OLD = new Date(Date.now() - 30 * DAY);

const mkUser = async (name, { pending = 0 } = {}) => User.create({
  name, email: `${name.replace(/\s/g, '')}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@test.com`,
  password: 'password123', emailVerified: true, country: 'US', currency: 'USD',
  authProvider: 'email', role: 'user',
  balance: { available: 0, pending, totalEarned: pending, totalPaidOut: 0, currency: 'USD' },
  stats: { totalSales: 5, totalPurchases: 0 },
  shippingAddress: {
    fullName: name, street1: '1 Split St', city: 'Austin', state: 'TX',
    postalCode: '78701', country: 'US', phone: '+15555550123',
  },
});

const mkListing = (seller, title, price = 100) => Listing.create({
  seller: seller._id, title, description: 'multi-seller settlement', price,
  category: 'Men', condition: 'Good', quantity: 3, available: true, sold: false,
  status: 'active', shipsFrom: 'US', currency: 'USD', weight: 1,
});

const mkTxn = ({ buyer, seller, listing, status, earnings, delivery, confirmedAt, promoDiscount = 0 }) => Transaction.create({
  buyer: buyer._id, seller: seller._id, listing: listing._id,
  itemPrice: 60, currency: 'USD', status, quantity: 1,
  shippingAddress: { country: 'US' },
  shipping: { actualDelivery: delivery || null, labelCost: 0 },
  buyerConfirmed: confirmedAt ? { received: true, confirmedAt } : undefined,
  paymentBreakdown: {
    subtotal: 60, originalSubtotal: 60, discountAmount: promoDiscount,
    promoDiscount, shippingCost: 0, buyerProtectionFee: 0, tax: 0,
    totalPaid: 60 - promoDiscount, platformFee: 4.8,
    sellerEarnings: earnings,
    sellerCredit: earnings,
  },
  payout: { status: 'pending' },
});

const mkOrder = async ({ buyer, sellers, listings, txns }) => Order.create({
  buyer: buyer._id, sellers: sellers.map((s) => s._id), currency: 'USD',
  items: txns.map((txn, i) => ({
    listing: listings[i]._id, transaction: txn._id, seller: sellers[i]._id,
    title: listings[i].title, price: 60, quantity: 1, currency: 'USD',
  })),
  shipments: txns.map((txn, i) => ({
    seller: sellers[i]._id, items: [txn._id], shippingCost: 0,
    currency: 'USD', status: 'delivered', deliveredAt: OLD,
  })),
  totals: { subtotal: 120, shipping: 0, protectionFees: 0, discounts: 0, total: 120 },
  payment: { paymentIntentId: `pi_${buyer._id}`, status: 'captured', currency: 'USD', totalHeld: 120 },
});

const fixture = async (name) => {
  const buyer = await mkUser(`${name} buyer`);
  const sellerA = await mkUser(`${name} seller A`, { pending: 55.2 });
  const sellerB = await mkUser(`${name} seller B`, { pending: 55.2 });
  // Mature accounts: the checkout would have held a brand-new seller's funds.
  await User.collection.updateMany(
    { _id: { $in: [sellerA._id, sellerB._id] } },
    { $set: { createdAt: new Date(Date.now() - 90 * DAY) } },
  );
  const listingA = await mkListing(sellerA, `${name} item A`);
  const listingB = await mkListing(sellerB, `${name} item B`);
  return { buyer, sellerA, sellerB, listingA, listingB };
};

const balances = async (seller) => {
  const row = await User.findById(seller._id).lean();
  return {
    available: Math.round(row.balance.available * 100) / 100,
    pending: Math.round(row.balance.pending * 100) / 100,
    reserve: Math.round((row.balance.reserve || 0) * 100) / 100,
  };
};

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
});

afterAll(async () => {
  const buyers = await User.find({ name: /R57 buyer/ }).select('_id').lean();
  const buyerIds = buyers.map((b) => b._id);
  await Order.deleteMany({ buyer: { $in: buyerIds } });
  await Payout.deleteMany({ transaction: { $in: await Transaction.find({ buyer: { $in: buyerIds } }).distinct('_id') } });
  await Transaction.deleteMany({ buyer: { $in: buyerIds } });
  const sellers = await User.find({ name: /R57 .* seller/ }).select('_id').lean();
  await Listing.deleteMany({ seller: { $in: sellers.map((s) => s._id) } });
  await User.deleteMany({ _id: { $in: [...buyerIds, ...sellers.map((s) => s._id)] } });
});

describe('R57 — per-seller settlement in a combined order', () => {
  test('R57.1 the returned seller stays unpaid while the other seller is released', async () => {
    const { buyer, sellerA, sellerB, listingA, listingB } = await fixture('R57.1');
    const txnA = await mkTxn({
      buyer, seller: sellerA, listing: listingA,
      status: orderStates.RETURN_IN_TRANSIT, earnings: 55.2,
    });
    const txnB = await mkTxn({
      buyer, seller: sellerB, listing: listingB,
      status: 'buyer_confirmed', earnings: 55.2,
      delivery: OLD, confirmedAt: OLD,
    });
    const order = await mkOrder({
      buyer, sellers: [sellerA, sellerB], listings: [listingA, listingB],
      txns: [txnA, txnB],
    });
    const sellerABefore = await balances(sellerA);

    await autoProcessOrders();

    const afterB = await Transaction.findById(txnB._id).lean();
    expect(afterB.status).toBe('completed');
    // 10% rolling reserve, exactly like a single-seller release.
    expect(await balances(sellerB)).toEqual({ available: 49.68, pending: 0, reserve: 5.52 });
    const payout = await Payout.findOne({ transaction: txnB._id }).lean();
    expect(payout.status).toBe('completed');
    expect(payout.payoutAmount).toBe(55.2);

    const afterA = await Transaction.findById(txnA._id).lean();
    expect(afterA.status).toBe(orderStates.RETURN_IN_TRANSIT);
    expect(afterA.payout.status).toBe('pending');
    expect(await balances(sellerA)).toEqual(sellerABefore);
    expect(await Payout.findOne({ transaction: txnA._id }).lean()).toBeNull();

    const refreshedOrder = await Order.findById(order._id).lean();
    expect(refreshedOrder.status).not.toBe('completed');
    expect(refreshedOrder.items).toHaveLength(2);
  });

  test('R57.2 the other seller\'s payout ignores a coupon issued by the returned seller', async () => {
    const { buyer, sellerA, sellerB, listingA, listingB } = await fixture('R57.2');
    // A's item carries A's own $10 coupon; B's carries no discount.
    const txnA = await mkTxn({
      buyer, seller: sellerA, listing: listingA,
      status: orderStates.RETURN_IN_TRANSIT, earnings: 50.2, promoDiscount: 10,
    });
    const txnB = await mkTxn({
      buyer, seller: sellerB, listing: listingB,
      status: 'buyer_confirmed', earnings: 55.2,
      delivery: OLD, confirmedAt: OLD,
    });
    await mkOrder({
      buyer, sellers: [sellerA, sellerB], listings: [listingA, listingB],
      txns: [txnA, txnB],
    });

    await autoProcessOrders();

    // B is paid in full: someone else's discount is not a deduction from B.
    expect(await balances(sellerB)).toEqual({ available: 49.68, pending: 0, reserve: 5.52 });
    const afterB = await Transaction.findById(txnB._id).lean();
    expect(afterB.paymentBreakdown.promoDiscount).toBe(0);
    expect(afterB.paymentBreakdown.sellerEarnings).toBe(55.2);
    // A's discounted, returned sale is untouched by B's completion.
    expect(await balances(sellerA)).toEqual({ available: 0, pending: 55.2, reserve: 0 });
  });

  test('R57.3 once every remaining item completes the order completes', async () => {
    const { buyer, sellerA, sellerB, listingA, listingB } = await fixture('R57.3');
    const txnA = await mkTxn({
      buyer, seller: sellerA, listing: listingA,
      status: orderStates.REFUNDED, earnings: 55.2,
    });
    const txnB = await mkTxn({
      buyer, seller: sellerB, listing: listingB,
      status: 'buyer_confirmed', earnings: 55.2,
      delivery: OLD, confirmedAt: OLD,
    });
    const order = await mkOrder({
      buyer, sellers: [sellerA, sellerB], listings: [listingA, listingB],
      txns: [txnA, txnB],
    });
    // The refund path removes the returned item and cancels its shipment.
    await syncOrderFromTransaction(txnA, orderStates.REFUNDED, 60);

    await autoProcessOrders();

    expect((await Transaction.findById(txnB._id).lean()).status).toBe('completed');
    expect(await balances(sellerB)).toEqual({ available: 49.68, pending: 0, reserve: 5.52 });
    const refreshedOrder = await Order.findById(order._id).lean();
    expect(refreshedOrder.status).toBe('completed');
    expect(refreshedOrder.items).toHaveLength(1);
    expect(String(refreshedOrder.items[0].transaction)).toBe(String(txnB._id));
  });

  test('R57.4 a delivered item still inside its return window is not paid', async () => {
    const { buyer, sellerA, sellerB, listingA, listingB } = await fixture('R57.4');
    const txnA = await mkTxn({
      buyer, seller: sellerA, listing: listingA,
      status: orderStates.RETURN_IN_TRANSIT, earnings: 55.2,
    });
    const txnB = await mkTxn({
      buyer, seller: sellerB, listing: listingB,
      status: 'delivered', earnings: 55.2,
      delivery: new Date(Date.now() - DAY),
    });
    await mkOrder({
      buyer, sellers: [sellerA, sellerB], listings: [listingA, listingB],
      txns: [txnA, txnB],
    });

    await autoProcessOrders();

    expect((await Transaction.findById(txnB._id).lean()).status).toBe('delivered');
    expect(await balances(sellerB)).toEqual({ available: 0, pending: 55.2, reserve: 0 });
    expect(await Payout.findOne({ transaction: txnB._id }).lean()).toBeNull();
  });

  test('R57.5 if the other item is also in return, nobody is released', async () => {
    const { buyer, sellerA, sellerB, listingA, listingB } = await fixture('R57.5');
    const txnA = await mkTxn({
      buyer, seller: sellerA, listing: listingA,
      status: orderStates.RETURN_IN_TRANSIT, earnings: 55.2,
    });
    const txnB = await mkTxn({
      buyer, seller: sellerB, listing: listingB,
      status: 'return_requested', earnings: 55.2,
      delivery: OLD,
    });
    await mkOrder({
      buyer, sellers: [sellerA, sellerB], listings: [listingA, listingB],
      txns: [txnA, txnB],
    });

    await autoProcessOrders();

    expect((await Transaction.findById(txnB._id).lean()).status).toBe('return_requested');
    expect(await balances(sellerA)).toEqual({ available: 0, pending: 55.2, reserve: 0 });
    expect(await balances(sellerB)).toEqual({ available: 0, pending: 55.2, reserve: 0 });
  });
});
