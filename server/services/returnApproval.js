/**
 * Return approval — the one place a return buys its prepaid label, charges the
 * responsible party and hands the parcel to the buyer.
 *
 * Two routes approve a return: the Returns Center (`PUT /api/returns/:id/approve`)
 * and the per-transaction endpoint older clients still call
 * (`POST /api/orders/:txn/accept-return`). Keeping the label purchase, the
 * postage recovery and the buyer notification here means a seller can never
 * "accept" a return that has no postage, whichever screen they used.
 */
const Return = require('../models/Return');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const { orderStates, isValidTransition } = require('../config/orderLifecycle');
const { isValidObjectId } = require('../utils/validators');
const { formatMoney } = require('../utils/money');
const { chargeSellerPostage } = require('../utils/balances');
const { refundLabelOrQueue } = require('../services/labelRefunds');
const { syncReturnShipment } = require('../services/returnShipmentSync');
const { generateReturnLabel } = require('../services/returnLabelService');
const { runReturnStep } = require('../utils/returnSettlement');

/** An error the caller can turn into a response without guessing. */
const approvalError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

const approveReturn = async ({ returnId, sellerId } = {}) => {
  if (!isValidObjectId(returnId)) {
    throw approvalError(400, 'Invalid return ID');
  }
  let returnRequest = await Return.findById(returnId);
  if (!returnRequest) throw approvalError(404, 'Return not found');
  if (returnRequest.seller.toString() !== String(sellerId)) {
    throw approvalError(403, 'Not authorized');
  }

  // Atomic approval claim: two seller clicks must never buy two EasyPost
  // labels. The claim moves pending → approved before postage is bought; a
  // label failure or a later save failure reverts it to pending.
  const claimed = await Return.findOneAndUpdate(
    { _id: returnRequest._id, seller: sellerId, status: 'pending' },
    { $set: { status: 'approved' } },
    { new: true },
  );
  if (!claimed) throw approvalError(400, 'Return is not in pending status');
  returnRequest = claimed;

  // The purchase has to exist before any postage is bought: a label bought for a
  // transaction that is gone can never be charged back or settled, so the
  // platform simply pays for it.
  const txn = await Transaction.findById(returnRequest.transaction);
  if (!txn) {
    await Return.updateOne(
      { _id: returnRequest._id, status: 'approved' },
      { $set: { status: 'pending' } },
    ).catch(() => {});
    throw approvalError(409, 'The purchase behind this return no longer exists. Please contact support.', {
      code: 'RETURN_TRANSACTION_MISSING',
    });
  }
  const responsibility = returnRequest.returnShippingResponsibility || 'seller';

  // ENTERPRISE STANDARD: a return is approved only after the prepaid return
  // label exists. Approving without postage leaves the buyer unable to ship.
  let label;
  try {
    label = await generateReturnLabel(returnRequest);
  } catch (labelErr) {
    await Return.updateOne(
      { _id: returnRequest._id, status: 'approved' },
      { $set: { status: 'pending' } },
    ).catch(() => {});
    console.error('Return label generation failed:', labelErr.code || labelErr.message, labelErr.message);
    throw approvalError(502, 'Return label could not be created. The return is still pending; please retry.', {
      code: labelErr.code || 'SHIPPING_LABEL_FAILED',
      retryable: labelErr.retryable !== false,
    });
  }

  let labelSaved = false;
  try {
    returnRequest.status = 'approved';
    returnRequest.returnLabel = label.labelUrl || '';
    returnRequest.returnTrackingNumber = label.trackingNumber || '';
    returnRequest.trackerId = label.trackerId || '';
    returnRequest.labelCarrier = label.label || '';
    returnRequest.labelCost = label.cost || 0;
    returnRequest.labelGeneratedAt = new Date();
    // Buyer-funded postage belongs to the SAME write as the label. Recording it
    // in a second save could fail after the platform had already paid for the
    // label: the buyer was then refunded in full and the postage was never
    // recovered from anyone.
    if (responsibility === 'buyer' && Number(label.cost) > 0) {
      returnRequest.postageChargedToBuyer = Math.round(Number(label.cost) * 100) / 100;
    }
    await returnRequest.save();
    labelSaved = true;
  } catch (saveErr) {
    // The label was bought but its record never persisted: refund it (or queue
    // the refund) instead of leaving paid postage attached to nothing.
    if (label.shipmentId) {
      await refundLabelOrQueue(label.shipmentId, { reason: 'orphaned_return_label' });
    }
    await Return.updateOne(
      { _id: returnRequest._id, status: 'approved', returnTrackingNumber: { $in: ['', null] } },
      { $set: { status: 'pending' } },
    ).catch(() => {});
    throw saveErr;
  }

  let postageCharged = 0;

  if (txn && responsibility !== 'buyer') {
    // Free-shipping labels were already funded by the seller at checkout, so
    // only the platform-funded portion of the outbound label is recoverable.
    const outboundPostage = Math.max(0,
      (Number(txn.shipping?.labelCost) || 0) - (Number(txn.paymentBreakdown?.sellerPostageSubsidy) || 0));
    postageCharged = Math.round(((Number(label.cost) || 0) + outboundPostage) * 100) / 100;
    if (postageCharged > 0) {
      try {
        // Charge under the SAME settlement claim the receive path uses. Charging
        // before the claim meant that a failed mirror write left the seller
        // charged while `postageChargedToSeller` stayed 0, so the settlement
        // charged the label a second time when the parcel came back. Claiming
        // first also keeps a retried approval from charging twice.
        await runReturnStep(txn, 'postageChargedAt', async () => {
          await chargeSellerPostage(returnRequest.seller, postageCharged);
          // Mirror only, and non-fatal: a failed mirror must not release the
          // claim (the money already moved) and must not 500 the approval.
          await Return.updateOne(
            { _id: returnRequest._id },
            { $set: { postageChargedToSeller: postageCharged } },
          ).catch((mirrorErr) => console.error('Return postage mirror failed:', mirrorErr.message));
        });
        returnRequest.postageChargedToSeller = postageCharged;
      } catch (chargeErr) {
        // The claim was released, so the settlement will recover the postage.
        postageCharged = 0;
        console.error('Return postage charge failed:', chargeErr.message);
      }
    }
  }

  if (txn && isValidTransition(txn.status, orderStates.RETURN_ACCEPTED)) {
    txn.status = orderStates.RETURN_ACCEPTED;
    txn.returnDetails = {
      ...txn.returnDetails,
      returnId: returnRequest._id,
      approvedAt: new Date(),
      trackingNumber: label.trackingNumber || txn.returnDetails?.trackingNumber,
      trackerId: label.trackerId || txn.returnDetails?.trackerId,
    };
    try {
      await txn.save();
    } catch (mirrorErr) {
      // The label is already bought and the Return is already approved. Turning
      // a transient mirror-write failure into a 500 left the seller charged for
      // postage, the buyer un-notified and the retry refused as "not pending".
      // The tracking sync below (and the reconciliation cron) repair the mirror.
      console.error('Return approval transaction mirror failed:', mirrorErr.message);
    }
  }
  if (txn) {
    // The approved return parcel must be visible on the order to both parties
    // before the buyer hands it to a carrier. Non-fatal: the label is bought and
    // the return is already 'approved', so throwing here returned a 500 and left
    // a return whose retry is refused as "not pending" — the buyer was never
    // told to ship and the seller could never settle it.
    try {
      await syncReturnShipment({ returnRequest, transaction: txn, returnStatus: 'approved' });
    } catch (syncErr) {
      console.error('Return shipment mirror failed:', syncErr.message);
    }
  }

  try {
    const buyer = await User.findById(returnRequest.buyer);
    if (buyer) {
      const paidByBuyer = Number(returnRequest.postageChargedToBuyer) > 0
        ? ` Return postage of ${formatMoney(returnRequest.postageChargedToBuyer.toFixed(2), txn?.currency || 'USD')} is deducted from your refund.`
        : '';
      const labelMsg = returnRequest.returnTrackingNumber
        ? ` Your prepaid return label is ready in the Returns Center — tracking number ${returnRequest.returnTrackingNumber}.${paidByBuyer}`
        : '';
      buyer.notifications.unshift({
        type: 'sale',
        from: sellerId,
        listing: returnRequest.listing,
        message: `Your return request has been approved.${labelMsg} Please ship the item back.`,
      });
      await buyer.save();
    }
  } catch (notifyErr) {
    console.error('Notify buyer approve:', notifyErr.message);
  }

  return { returnRequest, transaction: txn, labelSaved, postageCharged };
};

module.exports = { approveReturn };
