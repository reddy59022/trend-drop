/**
 * Keep return parcels in step everywhere a buyer or seller can look.
 *
 * A return has three records that used to drift apart:
 *   - Return.trackingStatus / trackingHistory  (Returns Center)
 *   - Transaction.returnDetails + lifecycle     (order item status)
 *   - Order.shipments[].return*                 (consolidated order view)
 *
 * A carrier scan is authoritative. This service applies it forward-only to all
 * three, so the buyer and every seller read the same return parcel state from
 * the same Order document at all times, including orders with several parcels.
 */
const Order = require('../models/Order');
const Return = require('../models/Return');
const Transaction = require('../models/Transaction');
const { trackingStatuses, carriers } = require('../config/shipping');

const ORDERED_RETURN_STATUSES = trackingStatuses
  .filter((status) => status.sortOrder >= 0)
  .sort((a, b) => a.sortOrder - b.sortOrder);

const RETURN_STATUS_RANK = new Map(
  ORDERED_RETURN_STATUSES.map((status, index) => [status.code, index]),
);

// Return document lifecycle. `denied`/`disputed` are terminal side-branches and
// must never be overwritten by a late carrier scan.
const RETURN_DOC_RANK = {
  pending: 0,
  approved: 1,
  shipped: 2,
  in_transit: 3,
  out_for_delivery: 4,
  delivered: 5,
  received: 6,
  refunded: 7,
  completed: 7,
};
const RETURN_DOC_TERMINAL = new Set(['denied', 'disputed']);

// Transaction lifecycle states that represent the return parcel itself.
const RETURN_LIFECYCLE_RANK = {
  return_requested: 0,
  return_accepted: 1,
  return_in_transit: 2,
  return_delivered: 3,
};

const CARRIER_STATUS_TO_RETURN_DOC = {
  label_created: 'approved',
  picked_up: 'shipped',
  in_transit: 'in_transit',
  in_transit_local: 'in_transit',
  out_for_delivery: 'out_for_delivery',
  delivered: 'delivered',
};

const RETURN_DOC_TO_LIFECYCLE = {
  pending: 'return_requested',
  approved: 'return_accepted',
  shipped: 'return_in_transit',
  in_transit: 'return_in_transit',
  out_for_delivery: 'return_in_transit',
  delivered: 'return_delivered',
  received: 'return_delivered',
};

const eventTimeFor = (timestamp) => {
  if (!timestamp) return new Date();
  const parsed = new Date(timestamp);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
};

const trackingUrlFor = (carrierName, trackingNumber) => {
  if (!carrierName || !trackingNumber) return '';
  const carrier = carriers[carrierName];
  if (!carrier?.trackingUrl) return '';
  return `${carrier.trackingUrl}${encodeURIComponent(trackingNumber)}`;
};

const statusMeta = (code) => ORDERED_RETURN_STATUSES.find((status) => status.code === code) || null;

/** Latest carrier status a return has actually reached. */
const currentReturnTrackingCode = (returnRequest, transaction) => (
  returnRequest?.trackingStatus
  || transaction?.returnDetails?.trackingStatus
  || (returnRequest?.trackingNumber || transaction?.returnDetails?.trackingNumber ? 'picked_up' : 'label_created')
);

/**
 * Append every ordered milestone a carrier jump skipped, so a return timeline
 * never jumps straight from label created to delivered.
 */
const buildMilestoneEntries = ({ fromCode, toCode, timestamp, location, description }) => {
  const fromIndex = RETURN_STATUS_RANK.has(fromCode) ? RETURN_STATUS_RANK.get(fromCode) : -1;
  const toIndex = RETURN_STATUS_RANK.get(toCode);
  if (toIndex === undefined || toIndex <= fromIndex) return [];

  const eventTime = eventTimeFor(timestamp);
  const entries = [];
  for (let i = fromIndex + 1; i <= toIndex; i += 1) {
    const milestone = ORDERED_RETURN_STATUSES[i];
    const isEvent = i === toIndex;
    entries.push({
      status: milestone.code,
      label: milestone.label,
      description: (isEvent && description) || milestone.description || '',
      timestamp: isEvent ? eventTime : new Date(),
      location: (isEvent && location) || null,
    });
  }
  return entries;
};

const nextReturnDocStatus = (current, trackingCode) => {
  if (RETURN_DOC_TERMINAL.has(current)) return null;
  const candidate = CARRIER_STATUS_TO_RETURN_DOC[trackingCode];
  if (!candidate) return null;
  const currentRank = RETURN_DOC_RANK[current] ?? -1;
  const nextRank = RETURN_DOC_RANK[candidate] ?? -1;
  return nextRank > currentRank ? candidate : null;
};

const nextLifecycleStatus = (current, returnStatus, transaction) => {
  if (RETURN_LIFECYCLE_RANK[current] === undefined) return null;
  const target = RETURN_DOC_TO_LIFECYCLE[returnStatus]
    || (returnStatus === 'refunded' ? 'return_delivered' : null);
  if (!target) return null;
  const currentRank = RETURN_LIFECYCLE_RANK[current];
  const targetRank = RETURN_LIFECYCLE_RANK[target];
  if (targetRank === undefined || targetRank <= currentRank) return null;
  // Never reopen a settled return.
  if (transaction?.payout?.status === 'refunded') return null;
  return target;
};

/** Snapshot shared by the Return doc, the transaction and the order parcel. */
const returnSnapshot = ({ returnRequest, transaction, returnStatus }) => {
  const trackingCode = currentReturnTrackingCode(returnRequest, transaction);
  const trackingNumber = returnRequest?.trackingNumber
    || returnRequest?.returnTrackingNumber
    || transaction?.returnDetails?.trackingNumber
    || '';
  const carrier = returnRequest?.labelCarrier || transaction?.shipping?.carrier || '';
  const history = returnRequest?.trackingHistory?.length
    ? returnRequest.trackingHistory
    : (transaction?.returnDetails?.trackingHistory || []);

  let status = returnStatus || returnRequest?.status || '';
  if (!RETURN_DOC_RANK[status] && !RETURN_DOC_TERMINAL.has(status)) {
    status = CARRIER_STATUS_TO_RETURN_DOC[trackingCode] || '';
  }

  return {
    status,
    trackingStatus: trackingCode,
    trackingNumber,
    carrier,
    trackingUrl: trackingUrlFor(carrier, trackingNumber),
    requestedAt: returnRequest?.createdAt || transaction?.returnDetails?.requestedAt || null,
    shippedAt: returnRequest?.createdAt && ['shipped', 'in_transit', 'out_for_delivery', 'delivered', 'received', 'refunded', 'completed'].includes(status)
      ? (transaction?.returnDetails?.buyerShippedAt || transaction?.returnDetails?.shippedAt || returnRequest?.updatedAt || null)
      : (transaction?.returnDetails?.buyerShippedAt || null),
    deliveredAt: returnRequest?.deliveredAt || transaction?.returnDetails?.deliveredAt || null,
    history: (history || []).slice(-50),
  };
};

const applySnapshotToShipment = (shipment, snapshot) => {
  if (!snapshot || shipment.status === 'cancelled') return false;
  let touched = false;

  const currentRank = RETURN_DOC_RANK[shipment.returnStatus] ?? -1;
  const nextRank = RETURN_DOC_RANK[snapshot.status] ?? -1;
  if (snapshot.status && nextRank >= currentRank && shipment.returnStatus !== snapshot.status) {
    shipment.returnStatus = snapshot.status;
    touched = true;
  }

  const assign = (field, value) => {
    if (!value) return;
    if (String(shipment[field] || '') !== String(value)) {
      shipment[field] = value;
      touched = true;
    }
  };

  assign('returnTrackingStatus', snapshot.trackingStatus);
  assign('returnTrackingNumber', snapshot.trackingNumber);
  assign('returnCarrier', snapshot.carrier);
  assign('returnTrackingUrl', snapshot.trackingUrl);
  if (snapshot.requestedAt) assign('returnRequestedAt', snapshot.requestedAt);
  if (snapshot.shippedAt) assign('returnShippedAt', snapshot.shippedAt);
  if (snapshot.deliveredAt) assign('returnDeliveredAt', snapshot.deliveredAt);

  const incoming = snapshot.history || [];
  if (incoming.length && incoming.length !== (shipment.returnTrackingHistory || []).length) {
    shipment.returnTrackingHistory = incoming;
    touched = true;
  }
  return touched;
};

/** Mirror the current return snapshot onto every order parcel holding the transaction. */
async function mirrorReturnToOrders(transaction, snapshot) {
  if (!transaction?._id) return 0;
  const orders = await Order.find({ 'shipments.items': transaction._id });
  let changed = 0;
  for (const order of orders) {
    let touched = false;
    for (const shipment of order.shipments || []) {
      const owns = (shipment.items || []).some((id) => String(id) === String(transaction._id));
      if (owns) touched = applySnapshotToShipment(shipment, snapshot) || touched;
    }
    if (touched) {
      await order.save();
      changed += 1;
    }
  }
  return changed;
}

/**
 * Apply one carrier (or lifecycle) return status to the Return, the transaction
 * and the order parcel. Forward-only and idempotent; a late webhook or lagging
 * tracker can never move a delivered return backwards.
 */
async function recordReturnTrackingEvent({
  returnRequest = null,
  transaction = null,
  status,
  trackingNumber,
  timestamp,
  location,
  description,
} = {}) {
  const meta = statusMeta(status);
  if (!meta) {
    const error = new Error(`Invalid return tracking status: ${status}`);
    error.statusCode = 400;
    throw error;
  }

  const txn = transaction || (returnRequest
    ? await Transaction.findById(returnRequest.transaction)
    : null);
  if (!txn) {
    const error = new Error('Transaction is required for return tracking');
    error.statusCode = 400;
    throw error;
  }
  if (returnRequest?.status === 'denied') {
    const error = new Error('Cannot update tracking for denied return');
    error.statusCode = 400;
    throw error;
  }
  // No label exists before approval, so a carrier scan on a pending claim can
  // only be fabricated (webhook/sandbox driver). It used to move the claim to
  // 'shipped' with no parcel behind it, which then let the seller "receive" it.
  if (returnRequest?.status === 'pending') {
    const error = new Error('This return has not been approved, so it has no parcel to track');
    error.statusCode = 400;
    throw error;
  }

  const previousCode = currentReturnTrackingCode(returnRequest, txn);
  const previousReturnStatus = returnRequest?.status || '';
  const entries = buildMilestoneEntries({
    fromCode: previousCode,
    toCode: status,
    timestamp,
    location,
    description,
  });
  const advanced = entries.length > 0;

  if (returnRequest) {
    returnRequest.trackingHistory = returnRequest.trackingHistory || [];
    if (entries.length) returnRequest.trackingHistory.push(...entries);
    if (advanced || !returnRequest.trackingStatus) returnRequest.trackingStatus = status;
    // Only the FIRST tracking number is authoritative. A late (or hostile)
    // carrier event used to re-point an in-flight return at another parcel;
    // the outbound path already trusts only the first number.
    if (trackingNumber && !returnRequest.trackingNumber) returnRequest.trackingNumber = trackingNumber;
    if (!returnRequest.returnTrackingNumber && trackingNumber) {
      returnRequest.returnTrackingNumber = trackingNumber;
    }

    const nextStatus = nextReturnDocStatus(returnRequest.status, status);
    if (nextStatus) returnRequest.status = nextStatus;
    // A delivery scan must not reopen a return the seller already settled
    // (received/refunded). The parcel facts are still mirrored below.
    if (status === 'delivered' && advanced && !['received', 'refunded', 'completed'].includes(returnRequest.status)) {
      returnRequest.status = 'delivered';
    }
    if (status === 'delivered' && advanced) {
      returnRequest.deliveredAt = returnRequest.deliveredAt || eventTimeFor(timestamp);
    }
  }

  txn.returnDetails = txn.returnDetails || {};
  txn.returnDetails.trackingHistory = txn.returnDetails.trackingHistory || [];
  if (entries.length) txn.returnDetails.trackingHistory.push(...entries);
  if (advanced || !txn.returnDetails.trackingStatus) txn.returnDetails.trackingStatus = status;
  if (trackingNumber && !txn.returnDetails.trackingNumber) txn.returnDetails.trackingNumber = trackingNumber;
  if (status === 'delivered' && advanced) {
    txn.returnDetails.deliveredAt = txn.returnDetails.deliveredAt || eventTimeFor(timestamp);
  }

  // Advance the transaction lifecycle only for a parcel that has actually been
  // handed to the carrier. A label-created event is mirror-only.
  if (advanced && RETURN_STATUS_RANK.get(status) >= RETURN_STATUS_RANK.get('picked_up')) {
    const returnStatus = status === 'delivered' ? 'delivered' : 'shipped';
    const nextLifecycle = nextLifecycleStatus(txn.status, returnStatus, txn);
    if (nextLifecycle) txn.status = nextLifecycle;
  }

  const snapshot = returnSnapshot({
    returnRequest,
    transaction: txn,
    returnStatus: returnRequest?.status || nextReturnDocStatus(previousReturnStatus, status) || undefined,
  });

  if (returnRequest) await returnRequest.save();
  await txn.save();
  await mirrorReturnToOrders(txn, snapshot);

  return {
    advanced,
    status,
    returnStatus: snapshot.status,
    lifecycleStatus: txn.status,
    trackingStatus: snapshot.trackingStatus,
    returnId: returnRequest?._id ? String(returnRequest._id) : null,
    transactionId: String(txn._id),
  };
}

/**
 * Mirror the return state that is already stored (approval, buyer shipment,
 * seller confirmation) without inventing a new carrier scan.
 */
async function syncReturnShipment({ returnRequest = null, transaction = null, returnStatus = null } = {}) {
  const txn = transaction || (returnRequest
    ? await Transaction.findById(returnRequest.transaction)
    : null);
  if (!txn) return 0;

  const snapshot = returnSnapshot({ returnRequest, transaction: txn, returnStatus });

  if (returnRequest) {
    const nextLifecycle = returnStatus ? nextLifecycleStatus(txn.status, returnStatus, txn) : null;
    if (nextLifecycle) {
      txn.status = nextLifecycle;
      await txn.save();
    }
  }

  return mirrorReturnToOrders(txn, snapshot);
}

/**
 * Reconcile every return parcel that is still in flight, plus settled ones
 * whose last order mirror may have failed. Covers returns that were approved
 * before this mirror existed.
 */
async function syncActiveReturnShipments({ limit = 2000 } = {}) {
  const returnRequests = await Return.find({
    status: { $nin: ['denied', 'completed', 'disputed'] },
  }).limit(limit).select('transaction status trackingStatus trackingHistory trackingNumber returnTrackingNumber labelCarrier deliveredAt createdAt updatedAt');

  const summary = { scanned: returnRequests.length, updated: 0, failed: 0 };
  if (!returnRequests.length) return summary;

  const transactions = await Transaction.find({
    _id: { $in: returnRequests.map((request) => request.transaction) },
  }).select('status returnDetails shipping payout');
  const transactionsById = new Map(transactions.map((txn) => [String(txn._id), txn]));

  for (const returnRequest of returnRequests) {
    try {
      const txn = transactionsById.get(String(returnRequest.transaction));
      if (!txn) continue;
      // Pass the stored return status: a parcel that moved while the item record
      // lagged is exactly what this job exists to repair, and without it the
      // order parcel was mirrored but the transaction lifecycle stayed at
      // "return accepted" forever.
      summary.updated += await syncReturnShipment({
        returnRequest,
        transaction: txn,
        returnStatus: returnRequest.status,
      });
    } catch (error) {
      summary.failed += 1;
      console.error(`[RETURN SYNC] return ${returnRequest._id} failed:`, error.message);
    }
  }
  return summary;
}

module.exports = {
  recordReturnTrackingEvent,
  syncReturnShipment,
  syncActiveReturnShipments,
  ORDERED_RETURN_STATUSES,
  RETURN_DOC_RANK,
};
