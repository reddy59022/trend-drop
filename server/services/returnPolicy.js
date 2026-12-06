/**
 * Return policy — the single source of truth for what can be returned, from
 * when, who pays the return label, and how much the buyer gets back.
 *
 * The Returns Center, the return-creation endpoint and the order-level
 * request-return gate all used to carry their own copy of these rules, and they
 * disagreed: the list measured the window from `createdAt` when no carrier
 * timestamp existed (so an order delivered yesterday but bought a week ago
 * disappeared from the picker), the order-level gate used a 5-day window while
 * the Returns Center used 3, and only some surfaces classified the reason
 * against the shipping costs. One module keeps them identical.
 */
const {
  timeWindows,
  returnEligibility,
  EU_EEA_WITHDRAWAL_COUNTRIES,
} = require('../config/orderLifecycle');

const DAY_MS = 24 * 60 * 60 * 1000;

// BUSINESS_RULES.md: "Return window: 3 days after delivery confirmation".
const PLATFORM_WINDOW_DAYS = 3;
// EU/EEA + UK statutory right of withdrawal (Directive 2011/83/EU): 14 days.
const EU_WITHDRAWAL_WINDOW_DAYS = 14;

/** Transaction statuses that mean the item physically arrived. */
const DELIVERED_TRANSACTION_STATUSES = ['delivered', 'buyer_confirmed', 'completed'];
/** Parcel statuses that prove delivery even when the transaction mirror lags. */
const DELIVERED_SHIPMENT_STATUSES = ['delivered', 'confirmed'];

/**
 * Reason → who carries the cost. Seller-fault reasons refund the buyer's whole
 * payment (item + outbound shipping + protection) and the seller funds the
 * return label; buyer-remorse reasons refund the item price only, with the
 * buyer paying return postage. An unknown reason is treated as seller-fault so
 * an ambiguous claim never shortchanges the buyer.
 */
const RETURN_REASONS = [
  { reason: 'Item not as described', responsibility: 'seller' },
  { reason: 'Defective', responsibility: 'seller' },
  { reason: 'Wrong item received', responsibility: 'seller' },
  { reason: 'Item damaged in shipping', responsibility: 'seller' },
  { reason: 'Late delivery', responsibility: 'seller' },
  { reason: 'Changed mind', responsibility: 'buyer' },
  { reason: 'Other', responsibility: 'seller' },
];

const reasonNames = RETURN_REASONS.map((entry) => entry.reason);

const responsibilityFor = (reason) => (
  RETURN_REASONS.find((entry) => entry.reason === reason)?.responsibility || 'seller'
);

const destinationCountry = ({ transaction, order } = {}) => String(
  transaction?.shippingAddress?.country
  || order?.shippingAddress?.country
  || '',
).toUpperCase();

/** Return window in days for the buyer's destination market. */
const returnWindowDaysFor = ({ transaction, order } = {}) => {
  const country = destinationCountry({ transaction, order });
  return EU_EEA_WITHDRAWAL_COUNTRIES.includes(country)
    ? EU_WITHDRAWAL_WINDOW_DAYS
    : PLATFORM_WINDOW_DAYS;
};

/**
 * A usable Date, or null.
 *
 * Carrier webhooks and mirrors have handed us unparseable strings before. A
 * truthiness check accepted them, and every window computed from the resulting
 * Invalid Date was NaN — which compares false against "now", so a corrupt
 * stamp made an item returnable forever instead of not returnable.
 */
const parseTimestamp = (value) => {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const shipmentForTransaction = (order, transaction) => {
  if (!order || !transaction?._id) return null;
  const transactionId = String(transaction._id);
  return (order.shipments || []).find((shipment) => (
    (shipment.items || []).some((item) => String(item?._id || item) === transactionId)
  )) || null;
}

/**
 * When the buyer actually received the item, plus which record proves it.
 *
 * `createdAt` is deliberately NOT a fallback: using the purchase date as the
 * delivery date is what made a delivered order vanish from the return picker a
 * few days after checkout. A missing delivery timestamp is reported as missing
 * and the caller decides (a delivered status still counts, timed from the last
 * status write).
 */
const deliveryFor = ({ transaction, shipment } = {}) => {
  const carrier = parseTimestamp(transaction?.shipping?.actualDelivery);
  if (carrier) return { at: carrier, basis: 'carrier' };

  const confirmed = parseTimestamp(transaction?.buyerConfirmed?.confirmedAt);
  if (confirmed) return { at: confirmed, basis: 'buyer_confirmation' };

  const parcelDelivered = parseTimestamp(shipment?.deliveredAt);
  if (parcelDelivered) return { at: parcelDelivered, basis: 'parcel' };

  if (DELIVERED_TRANSACTION_STATUSES.includes(transaction?.status)) {
    const statusAt = parseTimestamp(transaction?.updatedAt);
    if (statusAt) return { at: statusAt, basis: 'status' };
  }
  if (DELIVERED_SHIPMENT_STATUSES.includes(shipment?.status)) {
    // The parcel says delivered but carries no timestamp; the order's last
    // write is the best available evidence. NEVER fall back to `Date.now()`:
    // that re-dated an item delivered weeks ago as delivered today and reopened
    // the return window (and the escrow clock). With no evidence at all the
    // delivery date is genuinely unknown and the caller must treat it as such.
    const parcelAt = parseTimestamp(transaction?.updatedAt);
    if (parcelAt) return { at: parcelAt, basis: 'parcel' };
    return { at: null, basis: 'none' };
  }
  return { at: null, basis: 'none' };
};

const isDelivered = ({ transaction, shipment } = {}) => (
  DELIVERED_TRANSACTION_STATUSES.includes(transaction?.status)
  || DELIVERED_SHIPMENT_STATUSES.includes(shipment?.status)
  // A carrier delivery scan (or the buyer's own confirmation) proves the item
  // arrived even while the lifecycle mirror still says "shipped". Those writes
  // land first, and refusing the item in that gap hid a delivered purchase from
  // the return picker and from the request gate alike.
  || Boolean(parseTimestamp(transaction?.shipping?.actualDelivery))
  || Boolean(parseTimestamp(transaction?.buyerConfirmed?.confirmedAt))
);

/**
 * Evaluate one order item (or a legacy transaction with no Order).
 *
 * Returns a stable shape the UI can render and the POST endpoint re-checks:
 *   { eligible, code, reason, deliveredAt, deliveryBasis, windowDays,
 *     windowEnds, daysRemaining, deliveryStatus }
 */
const evaluateReturnItem = ({
  transaction,
  listing,
  shipment,
  order,
  existingReturn,
  now = new Date(),
} = {}) => {
  const windowDays = returnWindowDaysFor({ transaction, order });
  const delivery = deliveryFor({ transaction, shipment });
  const base = {
    windowDays,
    deliveredAt: delivery.at,
    deliveryBasis: delivery.basis,
    deliveryStatus: shipment?.status || transaction?.status || '',
    windowEnds: null,
    daysRemaining: 0,
  };

  const deny = (code, reason) => ({ ...base, eligible: false, code, reason });
  const allow = () => ({
    ...base,
    eligible: true,
    code: 'eligible',
    reason: '',
    windowEnds: new Date(delivery.at.getTime() + windowDays * DAY_MS),
    daysRemaining: Math.max(0, Math.ceil(
      (delivery.at.getTime() + windowDays * DAY_MS - now.getTime()) / DAY_MS,
    )),
  });

  if (!isDelivered({ transaction, shipment })) {
    return deny('not_delivered', 'Delivery has not been confirmed yet');
  }
  if (!delivery.at) {
    return deny('not_delivered', 'Delivery date is not recorded yet');
  }

  if (existingReturn) {
    if (existingReturn.status === 'denied') {
      return deny('return_denied', 'This return was denied — you can open a dispute instead');
    }
    return deny('already_requested', 'Return already requested');
  }

  const conditionRule = returnEligibility.conditions[listing?.condition];
  if (conditionRule && conditionRule.returnable === false) {
    return deny('non_returnable_condition', conditionRule.reason);
  }

  const windowEnds = new Date(delivery.at.getTime() + windowDays * DAY_MS);
  if (windowEnds.getTime() < now.getTime()) {
    return deny('window_closed', `Return window closed (${windowDays} days after delivery)`);
  }

  return allow();
};

/** Deadline for a return (the delivery date plus the item's market window). */
const returnDeadline = ({ transaction, order, shipment, deliveredAt } = {}) => {
  // The parcel's own delivery scan is delivery evidence too. Reading only the
  // transaction made every order whose proof lives on the shipment fall back to
  // "now", so the stored deadline was later than the window the picker showed.
  const anchor = deliveredAt
    ? parseTimestamp(deliveredAt)
    : deliveryFor({
      transaction,
      shipment: shipment || shipmentForTransaction(order, transaction),
    }).at;
  // No delivery evidence means no deadline. Handing back `now + window`
  // invented a fresh return window on every read, even for an item that never
  // arrived.
  if (!anchor) return null;
  return new Date(anchor.getTime() + returnWindowDaysFor({ transaction, order }) * DAY_MS);
};

/**
 * Who pays the return label and how much the buyer gets back.
 *
 * seller-fault: seller funds the return label (and the outbound postage the
 *               platform already paid); buyer is refunded the full totalPaid.
 * buyer-remorse: buyer funds the label, which is withheld from the item refund.
 */
const refundFor = ({ responsibility, totalPaid = 0, itemPrice = 0, labelCost = 0 }) => {
  const round = (value) => Math.round(Number(value || 0) * 100) / 100;
  // Never refund more than the buyer actually paid. A promo code or a waived
  // shipping cost leaves totalPaid BELOW the item's list price, and refunding
  // the list price turned a buyer-remorse return into a small profit at the
  // platform's expense. A totalPaid of 0 means the buyer paid nothing (a fully
  // discounted order), not "unknown": falling back to itemPrice paid them out.
  const paid = round(totalPaid);
  if (responsibility === 'buyer') {
    const itemShare = paid > 0 ? Math.min(round(itemPrice), paid) : 0;
    return {
      responsibility,
      refundAmount: round(Math.max(0, itemShare - round(labelCost))),
      paysReturnLabel: 'buyer',
      labelDeductedFromRefund: true,
    };
  }
  return {
    responsibility,
    refundAmount: paid,
    paysReturnLabel: 'seller',
    labelDeductedFromRefund: false,
  };
};

/** The platform's return-ship allowance, exposed so callers do not re-declare it. */
const RETURN_SHIP_WINDOW_MS = timeWindows.RETURN_SHIP_WINDOW;

module.exports = {
  DAY_MS,
  PLATFORM_WINDOW_DAYS,
  EU_WITHDRAWAL_WINDOW_DAYS,
  RETURN_REASONS,
  reasonNames,
  responsibilityFor,
  returnWindowDaysFor,
  destinationCountry,
  deliveryFor,
  isDelivered,
  shipmentForTransaction,
  evaluateReturnItem,
  returnDeadline,
  refundFor,
  RETURN_SHIP_WINDOW_MS,
};
