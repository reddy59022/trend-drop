/**
 * Keep consolidated Order shipments in step with the carrier tracking that was
 * applied to their underlying transactions.
 *
 * One Order can contain several seller parcels, each with its own tracking
 * number. A carrier event advances one transaction, so only the shipments that
 * contain that transaction may move. Shipment state is forward-only: a late
 * webhook or a lagging tracker can never move a delivered parcel backwards.
 */
const Order = require('../models/Order');
const Transaction = require('../models/Transaction');

const SHIPMENT_RANK = {
  pending: 0,
  ready: 1,
  shipped: 2,
  in_transit: 3,
  out_for_delivery: 4,
  delivered: 5,
  confirmed: 6,
};

// Transaction lifecycle → Order shipment state. Buyer-confirmed/completed
// orders are represented as a confirmed parcel; cancellation/refund is owned by
// syncOrderFromTransaction and intentionally ignored here.
const shipmentStatusFor = (transactionStatus) => {
  switch (transactionStatus) {
    case 'shipped': return 'shipped';
    case 'in_transit': return 'in_transit';
    case 'out_for_delivery': return 'out_for_delivery';
    case 'delivered': return 'delivered';
    case 'buyer_confirmed':
    case 'completed': return 'confirmed';
    default: return null;
  }
};

const timestampFor = (transaction) => {
  const usable = (value) => {
    if (!value) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  };
  const actual = usable(transaction.shipping?.actualDelivery);
  if (actual) return actual;
  const history = transaction.shipping?.trackingHistory || [];
  const latest = history[history.length - 1];
  // Never invent "now": a delivered transaction with no carrier timestamp used
  // to have its parcel stamped with the reconciliation time, which restarted
  // the return window and the escrow clock. Unknown stays unknown.
  return usable(latest?.timestamp);
};

/** Copy one transaction's shipping state onto one seller parcel. */
const applyTransactionToShipment = (shipment, transaction, options = {}) => {
  if (shipment.status === 'cancelled') return false;
  const nextStatus = shipmentStatusFor(transaction.status);
  if (!nextStatus) return false;

  let touched = false;
  const currentRank = SHIPMENT_RANK[shipment.status] ?? 0;
  const nextRank = SHIPMENT_RANK[nextStatus] ?? 0;
  if (nextRank > currentRank) {
    shipment.status = nextStatus;
    touched = true;
  }
  // Date the delivery even when the parcel is ALREADY ranked delivered. A
  // parcel mirrored before the carrier timestamp reached the transaction kept
  // deliveredAt null forever, and the return window and the escrow clock are
  // both measured from that stamp.
  if ((nextStatus === 'delivered' || nextStatus === 'confirmed') && !shipment.deliveredAt) {
    let deliveredStamp = timestampFor(transaction);
    // A reconciled parcel whose carrier data predates this mirror has no
    // carrier timestamp; use when the transaction actually reached delivered
    // instead of inventing the reconciliation time (which restarted the
    // return window). Live webhooks pass no fallback.
    if (!deliveredStamp && options.fallbackDeliveredAt) {
      const parsed = new Date(options.fallbackDeliveredAt);
      if (!Number.isNaN(parsed.getTime())) deliveredStamp = parsed;
    }
    if (deliveredStamp) {
      shipment.deliveredAt = deliveredStamp;
      touched = true;
    }
  }

  // Tracking details belong to this seller's parcel, even when another
  // seller's parcel on the same order has a different label.
  const trackingNumber = transaction.shipping?.trackingNumber || '';
  const carrier = transaction.shipping?.carrier || '';
  const trackingUrl = transaction.shipping?.trackingUrl || '';
  if (trackingNumber && shipment.trackingNumber !== trackingNumber) {
    shipment.trackingNumber = trackingNumber;
    touched = true;
  }
  if (carrier && shipment.carrier !== carrier) {
    shipment.carrier = carrier;
    touched = true;
  }
  if (trackingUrl && shipment.trackingUrl !== trackingUrl) {
    shipment.trackingUrl = trackingUrl;
    touched = true;
  }
  if (!shipment.shippedAt && SHIPMENT_RANK[nextStatus] >= SHIPMENT_RANK.shipped) {
    const shippedStamp = timestampFor(transaction)
      || (transaction.shipping?.labelCreatedDate ? new Date(transaction.shipping.labelCreatedDate) : null);
    if (shippedStamp && !Number.isNaN(shippedStamp.getTime())) {
      shipment.shippedAt = shippedStamp;
      touched = true;
    }
  }
  return touched;
};

const persist = async (order, touched) => {
  if (!touched) return 0;
  await order.save();
  return 1;
};

/**
 * Apply one transaction's current shipping state to every Order shipment that
 * references it. Returns the number of order documents changed.
 */
async function syncOrderShipmentsFromTransaction(transaction) {
  if (!transaction?._id) return 0;
  const transactionId = String(transaction._id);
  const orders = await Order.find({
    $or: [
      { 'items.transaction': transaction._id },
      { 'shipments.items': transaction._id },
    ],
  });

  let changed = 0;
  for (const order of orders) {
    let touched = false;
    for (const shipment of order.shipments || []) {
      const ownsTransaction = (shipment.items || []).some((id) => String(id) === transactionId);
      if (ownsTransaction) touched = applyTransactionToShipment(shipment, transaction) || touched;
    }
    changed += await persist(order, touched);
  }
  return changed;
}

/**
 * Recompute every parcel on one Order from the transactions already linked to
 * its shipments. Used by the reconciliation pass for orders whose tracking
 * event happened before this mirror existed, or while a write was unavailable.
 */
async function syncOrderShipmentsForOrder(order, transactionsById) {
  let touched = false;
  for (const shipment of order.shipments || []) {
    for (const id of shipment.items || []) {
      const transaction = transactionsById.get(String(id));
      if (transaction) {
        touched = applyTransactionToShipment(shipment, transaction, {
          fallbackDeliveredAt: transaction.updatedAt,
        }) || touched;
      }
    }
  }
  return persist(order, touched);
}

/**
 * Reconcile every non-terminal Order that has at least one tracked parcel.
 * This covers shipments whose latest carrier event is already reflected on the
 * transaction (for example a delivered parcel), which the active-transaction
 * poll no longer revisits.
 */
async function syncOrderShipmentsBatch({ limit = 5000 } = {}) {
  const orders = await Order.find({
    status: { $nin: ['cancelled', 'refunded', 'completed'] },
    shipments: {
      $elemMatch: {
        status: { $nin: ['delivered', 'confirmed', 'cancelled'] },
        trackingNumber: { $nin: ['', null] },
      },
    },
  }).limit(limit);

  const summary = { scanned: orders.length, updated: 0, failed: 0 };
  if (!orders.length) return summary;

  const transactionIds = [];
  for (const order of orders) {
    for (const shipment of order.shipments || []) {
      for (const id of shipment.items || []) transactionIds.push(id);
    }
  }
  const transactions = await Transaction.find({ _id: { $in: transactionIds } })
    // updatedAt is the delivered timestamp fallback for parcels whose carrier
    // data predates this mirror; selecting it out made the reconciliation
    // unable to date a delivered parcel.
    .select('status shipping updatedAt');
  const transactionsById = new Map(transactions.map((txn) => [String(txn._id), txn]));

  for (const order of orders) {
    try {
      summary.updated += await syncOrderShipmentsForOrder(order, transactionsById);
    } catch (error) {
      summary.failed += 1;
      console.error(`[TRACKING SYNC] order ${order._id} shipment sync failed:`, error.message);
    }
  }
  return summary;
}

module.exports = {
  syncOrderShipmentsFromTransaction,
  syncOrderShipmentsForOrder,
  syncOrderShipmentsBatch,
  applyTransactionToShipment,
  shipmentStatusFor,
  SHIPMENT_RANK,
};
