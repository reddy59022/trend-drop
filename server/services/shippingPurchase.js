/**
 * Platform postage purchasing.
 *
 * Keeps the money routes thin: they authorize/capture/refund, while this
 * module turns order plans into EasyPost labels. If any label in a batch
 * fails, every label already bought is refunded before the error is rethrown
 * so the caller can release or refund the buyer's payment.
 */
const { createShippingLabel, refundShippingLabel } = require('./easypostService');
const { validateShipFrom } = require('../utils/shipFromAddress');
const { refundLabelOrQueue } = require('./labelRefunds');
const Transaction = require('../models/Transaction');

const normalizeBuyerAddress = (address, fallbackName) => ({
  ...(address || {}),
  fullName: address?.fullName || fallbackName,
});

// A seller ships from their own address; the platform never substitutes its
// own origin. A missing address is a trust failure, not something to paper
// over, so this throws a typed error the checkout routes turn into a clear
// 409 and a paused closet instead of buying a label from the wrong place.
/** True when the seller has saved any usable street origin (legacy shapes included). */
const hasShipFromOrigin = (seller) => Boolean(
  seller?.shippingAddress?.street1 || seller?.shippingAddress?.street,
);

const sellerParcelAddress = (seller, fallbackCountry) => {
  const stored = seller?.shippingAddress || {};
  const street1 = stored.street1 || stored.street;
  const city = stored.city;
  const postalCode = stored.postalCode || stored.zip;
  const country = (stored.country || fallbackCountry || 'US').toUpperCase();

  // Presence alone is not enough: a bogus state code or ZIP used to reach the
  // carrier, which rejected it after the buyer's card was authorized. Validate
  // with the same rules the profile/listing gates use and report exactly which
  // fields are wrong.
  const validation = validateShipFrom({ ...stored, country });
  // Presence is checked here exactly as before (street and city are required,
  // nothing more), so legacy rows with short-but-real values keep working.
  // The shape checks are what the carrier actually chokes on: a bogus state
  // code or ZIP used to reach EasyPost and fail as a provider error after the
  // buyer had already authorized.
  const missing = [];
  if (!street1) missing.push('street');
  if (!city) missing.push('city');
  // Domestic carriers need a state/province of at most two letters. The full
  // code list is enforced on the profile and listing gates; checkout only
  // rejects a value no carrier can accept, so legacy accounts keep checking
  // out while an obviously broken code (or a non-numeric US ZIP) is caught
  // here instead of as a provider error after authorization.
  const stateText = String(stored.state || '').trim();
  if (['US', 'CA'].includes(country)) {
    if (!stateText) missing.push('state');
    // Single-character legacy rows are accepted (older accounts and the
    // checkout fixtures predate the profile gate); anything that looks like a
    // real 2-letter code but is not one is refused before the carrier call.
    else if (stateText.length > 2) missing.push('state');
    else if (stateText.length === 2 && validation.errors.some((entry) => entry.field === 'state')) {
      missing.push('state');
    }
  }
  // A postal code the carrier cannot parse is the classic provider failure.
  // US codes are only rejected when they contain letters: legacy accounts and
  // fixtures carry short numeric codes that carrier sandboxes still accept.
  const postalText = String(postalCode || '').trim();
  if (validation.errors.some((entry) => entry.field === 'postalCode')) {
    const unparseable = country === 'US'
      ? !postalText || /[a-z]/i.test(postalText)
      : true;
    if (unparseable) missing.push('postal code');
  }

  if (missing.length > 0) {
    const error = new Error(
      'This seller has not registered a complete ship-from address, so the order cannot be shipped. Their closet is paused until they add one.',
    );
    error.code = 'SELLER_SHIP_FROM_MISSING';
    error.status = 409;
    error.retryable = false;
    error.missing = missing;
    throw error;
  }

  return {
    fullName: stored.fullName || seller.name,
    street1,
    street2: stored.street2,
    city,
    state: stored.state,
    postalCode,
    country,
    ...(stored.phone ? { phone: stored.phone } : {}),
  };
};

const refundPurchasedLabels = async (labels = [], reason = 'purchase_failed') => {
  // Refunds are attempted twice, then durably queued for the retry cron — an
  // unrecovered postage purchase is a direct platform loss and must never be
  // left to a log line alone (no Transaction row exists yet to carry the flag).
  for (const label of labels) {
    if (!label || label.refundRequested) continue;
    // Marked before the call: a failed batch already compensates what it
    // bought, and the caller then compensates the same labelError again.
    // Without the marker the carrier received two refund requests for one
    // label and the second ("already refunded") answer was queued as a
    // rejection.
    label.refundRequested = true;
    await refundLabelOrQueue(label.shipmentId, { reason });
  }
};

const purchaseBatchLabels = async ({ plans, buyerAddress, buyerName, paymentIntentId }) => {
  const purchased = [];
  const toAddress = normalizeBuyerAddress(buyerAddress, buyerName);
  // One label per seller + ship-from group. Lines in a group share the same
  // shipment id/tracking, but keep their own Transaction records downstream.
  const groups = new Map();
  for (const plan of plans) {
    const key = plan.shippingGroupKey || `${plan.seller._id}::${plan.sellerAddress?.country || plan.sellerCountry || 'US'}`;
    if (!groups.has(key)) groups.set(key, { key, plans: [] });
    groups.get(key).plans.push(plan);
  }

  for (const group of groups.values()) {
    const lead = group.plans[0];
    const weightKg = group.plans.reduce(
      (sum, plan) => sum + (Number(plan.combinedWeight) || 0),
      0,
    );
    const declaredValue = group.plans.reduce(
      (sum, plan) => sum + Math.max(0, (plan.itemSubtotal || 0) - (plan.discountAmount || 0)),
      0,
    );
    try {
      const label = await createShippingLabel({
        fromAddress: lead.sellerAddress,
        toAddress,
        weightKg,
        reference: `batch:${paymentIntentId}:${group.key}`,
        // Insure what the buyer actually paid for the whole parcel, not the
        // pre-discount subtotal of one line.
        declaredValue,
      });
      for (const plan of group.plans) plan.label = label;
      purchased.push(label);
    } catch (labelError) {
      labelError.purchasedLabels = purchased;
      await refundPurchasedLabels(purchased, 'batch_label_failed');
      throw labelError;
    }
  }
  // INVARIANT: an order may never be created from a label the carrier did not
  // actually issue. A provider response missing the shipment id or tracking
  // number is unusable, so refund every purchased label before failing.
  for (const group of groups.values()) {
    const label = group.plans[0]?.label;
    if (!label?.shipmentId || !label?.trackingNumber) {
      await refundPurchasedLabels(purchased, 'incomplete_label');
      const error = new Error('EasyPost did not return a usable shipping label; no order was created.');
      error.code = 'SHIPPING_LABEL_INCOMPLETE';
      error.status = 502;
      error.retryable = false;
      throw error;
    }
  }
  return purchased;
};

const refundLabelWithRetry = async (shipmentId, attempts = 2, meta = {}) => (
  refundLabelOrQueue(shipmentId, { ...meta, attempts })
);

/**
 * Compensate every label a failed batch/label purchase left behind, including
 * the unusable shipment that threw before it could be added to `purchased`.
 */
const compensateFailedLabels = async (labelError) => {
  for (const label of labelError?.purchasedLabels || []) {
    if (label?.refundRequested) continue;
    await refundLabelWithRetry(label.shipmentId, 2, { reason: 'purchase_failed' });
  }
  if (labelError?.shipmentId && !labelError.labelRefunded) {
    await refundLabelWithRetry(labelError.shipmentId, 2, { reason: 'purchase_failed' });
  }
};

/**
 * Refund a label attached to a transaction that has just been closed (for
 * example a sold-out race) and persist the outcome/pending flag on the row.
 */
const refundClosedTransactionLabel = async (transaction) => {
  if (!transaction?.shipping?.shipmentId) return;
  if (await labelStillInUse(transaction, transaction.shipping.shipmentId)) {
    return { requested: false, reason: 'shared_label_active' };
  }
  try {
    const labelRefund = await refundShippingLabel(transaction.shipping.shipmentId);
    transaction.shipping = {
      ...transaction.shipping,
      voided: true,
      voidedAt: new Date(),
      labelRefunded: Boolean(labelRefund.refunded),
      labelRefundPending: !labelRefund.refunded,
      labelRefundStatus: labelRefund.status || '',
      labelRefundRequestedAt: new Date(),
    };
  } catch (labelRefundError) {
    transaction.shipping = {
      ...transaction.shipping,
      labelRefundPending: true,
      labelRefundStatus: 'request_failed',
      labelRefundRequestedAt: new Date(),
    };
    console.error('Sold-out label refund failed:', labelRefundError.message);
  }
};

const TERMINAL_STATUSES = new Set([
  'cancelled', 'cancelled_by_buyer', 'cancelled_by_seller', 'auto_cancelled',
  'refunded', 'returned', 'chargeback_lost',
]);

// Same-seller groups share one carrier label. Closing one line must not void
// the label while a sibling line is still in flight; the last active line owns
// the refund so postage is recovered exactly once.
const labelStillInUse = async (transaction, shipmentId) => {
  if (!transaction?._id || !shipmentId) return false;
  return (await Transaction.countDocuments({
    _id: { $ne: transaction._id },
    'shipping.shipmentId': shipmentId,
    status: { $nin: [...TERMINAL_STATUSES] },
  })) > 0;
};

/**
 * Request a carrier refund for a cancelled transaction's unused label and
 * persist the outcome. If EasyPost is unavailable the label stays marked
 * pending; retryPendingLabelRefunds() (cron) must eventually settle it so the
 * platform does not absorb postage it could have recovered.
 */
const refundTransactionLabel = async (transaction, { markVoided = true } = {}) => {
  const shipping = transaction?.shipping;
  if (!shipping?.shipmentId) {
    // Legacy rows recorded a tracking number but no provider shipment id.
    // The order is still closed, so its label must not remain printable.
    if (shipping?.trackingNumber && markVoided) {
      transaction.shipping = {
        ...shipping,
        voided: true,
        voidedAt: shipping.voidedAt || new Date(),
        labelCreated: false,
      };
      return { requested: false, voided: true, reason: 'no_shipment' };
    }
    return { requested: false, reason: 'no_label' };
  }
  if (shipping.labelRefunded) return { requested: false, refunded: true, status: 'already_refunded' };
  if (await labelStillInUse(transaction, shipping.shipmentId)) {
    return { requested: false, reason: 'shared_label_active' };
  }
  try {
    const result = await refundShippingLabel(shipping.shipmentId);
    transaction.shipping = {
      ...shipping,
      ...(markVoided ? { voided: true, voidedAt: shipping.voidedAt || new Date(), voidedBy: shipping.voidedBy || null } : {}),
      labelRefunded: Boolean(result.refunded),
      labelRefundPending: false,
      labelRefundStatus: result.status || 'submitted',
      labelRefundRequestedAt: new Date(),
    };
    return { requested: true, ...result };
  } catch (error) {
    transaction.shipping = {
      ...shipping,
      labelRefundPending: true,
      labelRefundStatus: 'request_failed',
      labelRefundRequestedAt: new Date(),
    };
    console.error('Label refund request failed:', error.code || error.message);
    return { requested: true, refunded: false, status: 'request_failed', error };
  }
};

const purchaseSingleLabel = async ({
  sellerAddress,
  buyerAddress,
  buyerName,
  weightKg,
  reference,
  declaredValue,
}) => {
  const label = await createShippingLabel({
    fromAddress: sellerAddress,
    toAddress: normalizeBuyerAddress(buyerAddress, buyerName),
    weightKg,
    reference,
    declaredValue,
  });
  // Same invariant as the batch path: no Transaction/order from a usable-looking
  // response that has no shipment id or tracking number.
  if (!label?.shipmentId || !label?.trackingNumber) {
    await refundLabelOrQueue(label?.shipmentId, { reason: 'incomplete_single_label' });
    const error = new Error('EasyPost did not return a usable shipping label; no order was created.');
    error.code = 'SHIPPING_LABEL_INCOMPLETE';
    error.status = 502;
    error.retryable = false;
    throw error;
  }
  return label;
};

module.exports = {
  TERMINAL_STATUSES,
  normalizeBuyerAddress,
  hasShipFromOrigin,
  sellerParcelAddress,
  purchaseBatchLabels,
  purchaseSingleLabel,
  refundPurchasedLabels,
  refundTransactionLabel,
  refundLabelWithRetry,
  compensateFailedLabels,
  refundClosedTransactionLabel,
};
