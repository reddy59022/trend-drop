/**
 * Canonical outbound shipment state transitions.
 *
 * Shared by the carrier webhook and the sandbox-only state driver. Keeping the
 * transition rules here prevents test tooling from inventing states the
 * production lifecycle does not understand.
 */
const { trackingStatuses } = require('../config/shipping');
const { syncOrderShipmentsFromTransaction } = require('./orderShipmentSync');

const STATUS_BY_CODE = new Map(trackingStatuses.map((status) => [status.code, status]));
const ORDERED_STATUSES = trackingStatuses
  .filter((status) => status.sortOrder >= 0)
  .sort((a, b) => a.sortOrder - b.sortOrder);

const canonicalLifecycleState = (status) => {
  if (status === 'picked_up') return 'shipped';
  if (status === 'in_transit_local') return 'in_transit';
  return status;
};

// Once one of these is reached, an outbound carrier event must not move the
// order backwards. `buyer_confirmed`/`completed` are post-delivery states and
// are deliberately included: a late replay of a delivery scan must not undo a
// receipt confirmation.
const TERMINAL_LIFECYCLE_STATES = new Set([
  'delivered', 'buyer_confirmed', 'completed', 'returned', 'refunded',
  'cancelled', 'cancelled_by_buyer', 'cancelled_by_seller', 'auto_cancelled',
  'return_requested', 'return_accepted', 'return_rejected', 'return_in_transit',
  'return_delivered', 'disputed', 'dispute_resolved',
  'chargeback_open', 'chargeback_won', 'chargeback_lost',
]);

const eventTimeFor = (timestamp) => {
  const now = new Date();
  if (!timestamp) return now;
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) return now;
  // A carrier clock (or a caller-supplied sandbox timestamp) running ahead of
  // ours must never stamp a delivery in the future: escrow release is measured
  // from `actualDelivery`, so a future stamp froze the seller's money.
  return parsed.getTime() > now.getTime() ? now : parsed;
};

const applyOutboundTrackingEvent = async (transaction, {
  status,
  trackingNumber,
  timestamp,
  location,
  description,
} = {}) => {
  if (!transaction) {
    const error = new Error('Transaction is required');
    error.statusCode = 400;
    throw error;
  }
  const meta = STATUS_BY_CODE.get(status);
  if (!meta) {
    const error = new Error(`Invalid tracking status: ${status}`);
    error.statusCode = 400;
    throw error;
  }

  const eventTime = eventTimeFor(timestamp);
  const currentTracking = transaction.status === 'shipped' ? 'picked_up' : transaction.status;
  const currentIndex = ORDERED_STATUSES.findIndex((item) => item.code === currentTracking);
  const eventIndex = ORDERED_STATUSES.findIndex((item) => item.code === status);
  const terminal = ['returned', 'delivered'].includes(status);
  const alreadyTerminal = TERMINAL_LIFECYCLE_STATES.has(transaction.status);

  const advances = status !== 'exception'
    && status !== 'label_created'
    && !alreadyTerminal
    && (
      terminal
        ? status === 'returned' || transaction.status !== 'delivered'
        : (currentIndex === -1 || eventIndex > currentIndex)
    );
  // Keep the audit trail for real progress, exceptions and the initial label
  // event. A stale out-of-order scan after a terminal state is acknowledged
  // but not appended, so the visible timeline cannot run backwards.
  const recordEvent = advances || status === 'exception' || status === 'label_created';

  transaction.shipping = transaction.shipping || {};
  transaction.shipping.trackingHistory = transaction.shipping.trackingHistory || [];
  const duplicate = recordEvent && transaction.shipping.trackingHistory.some((entry) => (
    entry.status === status
    && (
      new Date(entry.timestamp).getTime() === eventTime.getTime()
      // Exceptions never advance the order, so the scan itself is the only
      // identity they have. A carrier clock running ahead is clamped to "now",
      // which differs on every replay, so a redelivered exception webhook
      // appended a second copy of the same event to the buyer's timeline.
      || (status === 'exception'
        && (entry.description || '') === (description || meta.description || ''))
    )
  ));
  if (recordEvent && !duplicate) {
    transaction.shipping.trackingHistory.push({
      status,
      label: meta.label,
      description: description || meta.description || '',
      timestamp: eventTime,
      location: location || null,
    });
    transaction.shipping.trackingHistory = transaction.shipping.trackingHistory.slice(-50);
  }

  if (advances) {
    transaction.status = canonicalLifecycleState(status);
  }
  // Date the delivery even when this scan does not advance the order (it was
  // already marked delivered by an admin close or a reconciliation). Escrow
  // release and the return window are measured from actualDelivery, so a
  // delivered order without one froze both clocks.
  let stampedDelivery = false;
  if (status === 'delivered' && !transaction.shipping.actualDelivery) {
    transaction.shipping.actualDelivery = eventTime;
    stampedDelivery = true;
  }
  const previousTrackingNumber = transaction.shipping.trackingNumber;
  // Only the FIRST tracking number is authoritative. Letting an event rewrite
  // it re-pointed a paid order at a different parcel (and defeated the
  // duplicate scan above), which a sandbox/webhook caller could do at will.
  if (trackingNumber && !previousTrackingNumber) {
    transaction.shipping.trackingNumber = trackingNumber;
  }

  if (recordEvent || stampedDelivery || (trackingNumber && trackingNumber !== previousTrackingNumber)) {
    await transaction.save();
  }
  // The carrier event is authoritative for the transaction. Mirror it onto the
  // consolidated Order so the buyer and every seller see the same per-parcel
  // status, including when one order has several tracking numbers.
  try {
    await syncOrderShipmentsFromTransaction(transaction);
  } catch (syncError) {
    // Tracking must remain durable even if the order mirror is temporarily
    // unavailable; the daily reconciliation job will retry it.
    console.error(`Order shipment sync failed for transaction ${transaction._id}:`, syncError.message);
  }
  return {
    advanced: advances,
    status,
    lifecycleStatus: transaction.status,
    transactionId: String(transaction._id),
  };
};

module.exports = {
  applyOutboundTrackingEvent,
  canonicalLifecycleState,
  ORDERED_STATUSES,
  TERMINAL_LIFECYCLE_STATES,
};
