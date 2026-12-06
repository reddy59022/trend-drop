/**
 * Postage refund durability.
 *
 * `refundLabelOrQueue` makes two immediate attempts (transient provider/network
 * blips) and, when both fail, persists the shipment id in `LabelRefund`. Cron
 * drains that queue with exponential backoff until EasyPost refunds the label
 * or definitively rejects it (e.g. the label was already scanned).
 *
 * This closes the orphan-postage hole: labels bought before a Transaction row
 * exists have no ledger row to carry `labelRefundPending`, so an in-memory
 * retry that failed used to lose the platform's money silently.
 */
const LabelRefund = require('../models/LabelRefund');
const Transaction = require('../models/Transaction');
const { refundShippingLabel } = require('./easypostService');

const errorText = (error) => String(error?.code || error?.message || error || '').slice(0, 500);

const enqueueLabelRefund = async ({
  shipmentId,
  transactionId = null,
  reason = '',
  error = null,
} = {}) => {
  if (!shipmentId) return null;
  try {
    return await LabelRefund.findOneAndUpdate(
      { shipmentId },
      {
        $setOnInsert: {
          shipmentId,
          transaction: transactionId || null,
          reason,
          status: 'pending',
          nextAttemptAt: new Date(),
        },
        $set: { lastError: errorText(error) },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  } catch (queueError) {
    // Concurrent compensation for the same shipment hits the unique index.
    // The other writer already queued it, so return that row instead of
    // masking the original refund failure with an E11000.
    if (queueError?.code === 11000) return LabelRefund.findOne({ shipmentId });
    throw queueError;
  }
};

/**
 * Refund a purchased label now, or durably queue it for the retry cron.
 * Returns true only when the provider accepted/confirmed the refund.
 */
const refundLabelOrQueue = async (shipmentId, {
  transactionId = null,
  reason = '',
  attempts = 2,
} = {}) => {
  if (!shipmentId) return false;
  let lastError = null;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    try {
      const result = await refundShippingLabel(shipmentId);
      if (result?.refunded !== false) {
        await LabelRefund.updateOne(
          { shipmentId },
          { $set: { status: 'refunded', refundedAt: new Date(), lastError: '' } },
        );
        return true;
      }
      lastError = new Error(result?.status || 'refund rejected');
    } catch (error) {
      lastError = error;
    }
  }
  await enqueueLabelRefund({ shipmentId, transactionId, reason, error: lastError });
  return false;
};

/**
 * Drain queued refunds. A provider error leaves the task pending with backoff;
 * a definitive rejection stops retrying because the carrier has consumed the
 * label. Returns counters for the cron log.
 */
const retryQueuedLabelRefunds = async (limit = 50) => {
  const tasks = await LabelRefund.find({
    status: 'pending',
    nextAttemptAt: { $lte: new Date() },
  }).sort({ nextAttemptAt: 1 }).limit(limit);

  const summary = { checked: tasks.length, recovered: 0, failed: 0, rejected: 0 };
  const now = new Date();
  const CLAIM_MS = 5 * 60 * 1000;
  for (const candidate of tasks) {
    // CLAIM THE ROW BEFORE CALLING THE CARRIER. Two overlapping drains both
    // read the same pending task and both asked the provider for the same
    // refund; the loser's "already refunded" answer was then written over the
    // winner's success as a rejection. The claim also moves nextAttemptAt past
    // the lease, so a crashed drain's row becomes eligible again.
    // eslint-disable-next-line no-await-in-loop
    const task = await LabelRefund.findOneAndUpdate(
      { _id: candidate._id, status: 'pending', nextAttemptAt: { $lte: new Date() } },
      { $set: { nextAttemptAt: new Date(now.getTime() + CLAIM_MS) } },
      { new: true },
    ).catch((claimError) => {
      console.error('Label refund queue claim failed:', claimError.message);
      return null;
    });
    if (!task) continue;
    // Each row is advanced with an ATOMIC update. The old task.save() threw
    // VersionError for one stale document and aborted the whole drain, so
    // every later queued refund waited (or never ran).
    const attempts = (Number(task.attempts) || 0) + 1;
    const changes = { attempts, lastAttemptAt: new Date() };
    let status = task.status;
    try {
      const result = await refundShippingLabel(task.shipmentId);
      if (result?.refunded !== false) {
        status = 'refunded';
        changes.status = 'refunded';
        changes.refundedAt = new Date();
        changes.lastError = '';
        summary.recovered += 1;
      } else {
        status = 'rejected';
        changes.status = 'rejected';
        changes.lastError = String(result?.status || 'refund rejected');
        summary.rejected += 1;
      }
    } catch (error) {
      status = 'pending';
      summary.failed += 1;
      changes.lastError = errorText(error);
      const backoffHours = Math.min(24, 2 ** Math.min(attempts, 4));
      changes.nextAttemptAt = new Date(Date.now() + backoffHours * 60 * 60 * 1000);
    }

    try {
      await LabelRefund.updateOne({ _id: task._id }, { $set: changes });
    } catch (updateError) {
      // One unwritable row must not stop the rest of the queue.
      console.error('Label refund queue update failed:', updateError.message);
      continue;
    }

    if (task.transaction) {
      // Keep the ledger row's operator-visible flags in sync when the label
      // belongs to a transaction. Best effort: the queue row is authoritative.
      try {
        await Transaction.updateOne(
          { _id: task.transaction },
          {
            $set: {
              'shipping.labelRefunded': status === 'refunded',
              'shipping.labelRefundPending': status === 'pending',
              'shipping.labelRefundStatus': status === 'rejected'
                ? `rejected:${changes.lastError}`
                : status,
            },
          },
        );
      } catch (syncError) {
        console.error('Label refund ledger sync failed:', syncError.message);
      }
    }
  }
  return summary;
};

module.exports = {
  enqueueLabelRefund,
  refundLabelOrQueue,
  retryQueuedLabelRefunds,
};
