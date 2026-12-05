const crypto = require('crypto');
const Order = require('../models/Order');
const { toUsdAmount } = require('../config/currencies');

const round2 = (value) => Math.round(((Number(value) || 0) + Number.EPSILON) * 100) / 100;

/**
 * The consolidated Order for one captured transaction purchase.
 *
 * Every purchase path must produce this document, because the order is what the
 * buyer and seller act on afterwards: `POST /api/orders/:id/ship`, the tracking
 * mirror, confirm-receipt and returns all read the Order, not the transaction.
 * Guest checkout used to create a transaction and no order at all, so the seller
 * could take the money and had nothing to ship from.
 *
 * `currency` (order, items, parcels, totals) stays in the MARKET currency the
 * buyer paid in. `payment` describes the CARD CHARGE, which the platform always
 * captures in USD (`routes/payments.js` does the same), so its amount and its
 * currency come from the same world instead of labelling a euro amount "USD".
 */
const buildOrderForTransaction = ({
  transaction,
  listing,
  buyerId,
  buyerName = '',
  buyerCountry = 'US',
  shippingAddress = {},
}) => {
  const currency = transaction?.currency || listing?.currency || 'USD';
  const breakdown = transaction?.paymentBreakdown || {};
  const totalPaid = Number(breakdown.totalPaid ?? transaction?.itemPrice ?? 0);

  return {
    buyer: buyerId,
    sellers: [listing.seller],
    currency,
    items: [{
      listing: listing._id,
      transaction: transaction._id,
      seller: listing.seller,
      title: listing.title || '',
      price: transaction?.itemPrice || 0,
      quantity: 1,
      currency,
      image: (listing.images && listing.images[0]) || '',
      condition: listing.condition || '',
      size: listing.size || '',
      brand: listing.brand || '',
    }],
    shipments: [{
      seller: listing.seller,
      items: [transaction._id],
      shippingCost: breakdown.shippingCost || 0,
      currency,
      labelStatus: 'created',
      status: 'pending',
    }],
    totals: {
      subtotal: breakdown.subtotal || transaction?.itemPrice || 0,
      shipping: breakdown.shippingCost || 0,
      protectionFees: breakdown.buyerProtectionFee || 0,
      discounts: 0,
      total: totalPaid,
    },
    payment: {
      paymentIntentId: breakdown.paymentIntentId || '',
      status: 'captured',
      // USD card charge — never the market currency.
      currency: 'USD',
      totalHeld: round2(toUsdAmount(totalPaid, currency)),
    },
    shippingAddress: {
      fullName: shippingAddress.fullName || buyerName,
      street1: shippingAddress.street1 || shippingAddress.street || '',
      street2: shippingAddress.street2 || '',
      city: shippingAddress.city || '',
      state: shippingAddress.state || '',
      postalCode: shippingAddress.postalCode || '',
      country: shippingAddress.country || buyerCountry || 'US',
      phone: shippingAddress.phone || '',
    },
  };
};

// `orderNumber` is a random 6-digit value with a unique index, so a collision is
// a matter of volume, not of correctness. Swallowing the duplicate-key error
// dropped the whole order for a paid sale (the seller then had money and
// nothing to ship from). A duplicate number is retried with a fresh one; any
// other failure keeps the old best-effort behaviour.
const generateOrderNumber = () => `TD-${crypto.randomInt(100000, 1000000)}`;

const isDuplicateOrderNumber = (error) => Boolean(error)
  && error.code === 11000
  && ((error.keyPattern && error.keyPattern.orderNumber) || /orderNumber/.test(String(error.message || '')));

const MAX_ORDER_NUMBER_ATTEMPTS = 3;

/**
 * Persist the order. A grouping failure must never unwind a captured sale, so
 * it is logged and returned as `null` — the caller keeps the transaction.
 */
const createOrderForTransaction = async (params) => {
  for (let attempt = 0; attempt < MAX_ORDER_NUMBER_ATTEMPTS; attempt += 1) {
    try {
      const payload = buildOrderForTransaction(params);
      // The first attempt lets the model mint its own number; a retry pins a
      // fresh one so the same collision cannot repeat.
      if (attempt > 0) payload.orderNumber = generateOrderNumber();
      return await Order.create(payload);
    } catch (error) {
      if (isDuplicateOrderNumber(error) && attempt < MAX_ORDER_NUMBER_ATTEMPTS - 1) continue;
      console.error('Order creation failed (transaction still committed):', error.message);
      return null;
    }
  }
  return null;
};

module.exports = { buildOrderForTransaction, createOrderForTransaction, generateOrderNumber };
