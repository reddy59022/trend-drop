const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const upload = require('../middleware/upload');
const { validateUploadedImages } = require('../middleware/upload');
const Return = require('../models/Return');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Order = require('../models/Order');
const {
  RETURN_REASONS,
  reasonNames,
  responsibilityFor,
  evaluateReturnItem,
  refundFor,
  returnDeadline,
  shipmentForTransaction,
  PLATFORM_WINDOW_DAYS,
} = require('../services/returnPolicy');
const { orderStates, isValidTransition } = require('../config/orderLifecycle');
const { isValidObjectId } = require('../utils/validators');
const { formatMoney } = require('../utils/money');
const { reverseBoostFeeOwed, markPayoutRefunded, syncOrderFromTransaction } = require('./orderLifecycle');
const { handleBuyerIssue } = require('../utils/sellerProbation');
const { clawbackSellerEarnings, sellerSaleTotal, chargeSellerPostage } = require('../utils/balances');
const { restoreTransactionCredit, splitCreditRefund } = require('../utils/accountCredit');
const { allocateAcrossVendors } = require('../services/vendorPayouts');
const { refundLabelOrQueue } = require('../services/labelRefunds');
const restoreListingInventory = require('../utils/restoreListingInventory');
const { applyProviderRefundResult, recordProviderSettlement } = require('../utils/providerRefund');

// Eligibility, delivery evidence and the window live in services/returnPolicy
// so the list, the POST and the order-level request gate cannot disagree.
// Purchases that were cancelled or already unwound never belong in the picker.
// Only a delivered purchase can be returned; the picker hides the rest, and the
// request must refuse them with the same buyer-readable reason instead of the
// state machine's generic wording.
const RETURN_ELIGIBLE_STATUSES = ['delivered', 'completed', 'buyer_confirmed'];
const SKIP_RETURN_STATUSES = [
  'pending', 'cancelled', 'cancelled_by_buyer', 'cancelled_by_seller',
  'auto_cancelled', 'refunded', 'chargeback_lost',
];
// A return started through the legacy order endpoints has no Return document;
// it must still stop the item being offered a second time.
const RETURN_IN_PROGRESS_STATUSES = [
  'return_requested', 'return_accepted', 'return_in_transit', 'return_delivered',
];

// Reuse the listing image pipeline (Cloudinary in prod, deterministic mock in test).
const { uploadListingImages } = (() => {
  const mod = require('./listings');
  return { uploadListingImages: mod.uploadListingImages || (async (files) => (files || []).map((f) => `test://return-image/${Date.now()}-${f.originalname}`)) };
})();

// POST /api/returns - Create a return request (buyer only).
// Accepts BOTH JSON (images = array of URLs) and multipart/form-data with
// image files (field name: images). ENTERPRISE STANDARD: 1-5 photos required
// so support/seller can review the item condition BEFORE approval.
router.post('/', auth, (req, res, next) => {
  const ct = req.headers['content-type'] || '';
  if (ct.includes('multipart/form-data')) {
    upload.array('images', 5)(req, res, (err) => {
      if (err) return res.status(400).json({ message: `Image upload failed: ${err.message}` });
      return validateUploadedImages(req, res, next);
    });
  } else {
    next();
  }
}, async (req, res) => {
  try {
    let { transactionId, reason, description, images } = req.body;
    // Multipart: files land in req.files; merge with any JSON-string images.
    if (req.files && req.files.length) {
      const uploadedUrls = await uploadListingImages(req.files);
      images = uploadedUrls;
    } else if (typeof images === 'string' && images.trim().startsWith('[')) {
      try { images = JSON.parse(images); } catch { images = []; }
    }
    if (!transactionId || !isValidObjectId(transactionId)) {
      return res.status(400).json({ message: 'Invalid transactionId' });
    }
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) return res.status(404).json({ message: 'Transaction not found' });
    if (transaction.buyer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (!reason || !reasonNames.includes(reason)) {
      return res.status(400).json({ message: 'Please choose a reason for the return' });
    }
    const existing = await Return.findOne({ transaction: transactionId });
    if (existing) return res.status(400).json({ message: 'Return already exists for this transaction' });
    if (!RETURN_ELIGIBLE_STATUSES.includes(transaction.status)) {
      return res.status(400).json({ message: 'Transaction must be completed before returning' });
    }
    if (!isValidTransition(transaction.status, orderStates.RETURN_REQUESTED)) {
      return res.status(400).json({ message: 'Cannot request return from current order status' });
    }

    // Same policy the picker used: delivery evidence (carrier scan, buyer
    // confirmation or the order's parcel), the destination market's window and
    // the item's condition. The client is never trusted to pre-screen.
    const listing = await Listing.findById(transaction.listing);
    const order = await Order.findOne({ 'items.transaction': transaction._id }).lean();
    const shipment = shipmentForTransaction(order, transaction);
    const verdict = evaluateReturnItem({ transaction, listing, shipment, order });
    if (!verdict.eligible) {
      return res.status(400).json({
        message: verdict.reason || 'This item cannot be returned',
        code: verdict.code,
      });
    }

    // ============================================================
    // BUSINESS RULES: "Return shipping cost responsibility varies by
    // reason (buyer/seller)".
    //   seller → seller-fault reasons: the buyer is refunded the FULL
    //            totalPaid (item + outbound shipping + protection).
    //   buyer  → buyer-remorse reasons ("Changed mind"): the buyer is
    //            refunded the item price ONLY; outbound shipping and
    //            protection stay with the buyer, who also pays return
    //            shipping. Unknown reasons default to 'seller' so we
    //            never shortchange a buyer on an ambiguous claim.
    // ============================================================
    const returnShippingResponsibility = responsibilityFor(reason);
    const totalPaid = transaction.paymentBreakdown?.totalPaid || 0;
    const itemPrice = transaction.itemPrice || transaction.paymentBreakdown?.subtotal || 0;
    // Preview only: a buyer-funded return label is withheld from the refund
    // once the parcel is back, so no label cost is known at request time.
    const refundAmount = refundFor({
      responsibility: returnShippingResponsibility, totalPaid, itemPrice,
    }).refundAmount;
    // ENTERPRISE STANDARD: buyer must attach 1-5 photos so support/seller can
    // review the item condition BEFORE approval. Fewer than 1 or more than 5
    // is rejected outright.
    const rawImgs = Array.isArray(images) ? images.filter((u) => typeof u === 'string' && u.trim()) : [];
    if (rawImgs.length < 1 || rawImgs.length > 5) {
      return res.status(400).json({ message: 'Please attach 1 to 5 photos of the item with your return request' });
    }
    const imgs = rawImgs.slice(0, 5);
    const returnRequest = await Return.create({
      transaction: transactionId, buyer: req.user._id, seller: transaction.seller,
      listing: transaction.listing, order: order?._id || null,
      reason, description: description || '', refundAmount,
      returnShippingResponsibility,
      // The deadline the item's own market is entitled to, recorded once so a
      // later policy change cannot shorten an open return retroactively.
      returnWindow: verdict.windowEnds,
      images: imgs,
    });
    // Sync to Transaction lifecycle
    transaction.status = orderStates.RETURN_REQUESTED;
    transaction.returnDetails = {
      ...transaction.returnDetails, reason, description: description || '',
      requestedAt: new Date(), returnId: returnRequest._id,
    };
    await transaction.save();
    // A return created through the Returns Center is the same buyer issue as
    // an in-order return request; the probation service dedupes per order.
    await handleBuyerIssue({
      sellerId: transaction.seller,
      issueType: 'return_requested',
      orderId: transaction._id,
      buyerId: req.user._id,
      detail: reason,
    });
    try {
      const seller = await User.findById(transaction.seller);
      if (seller) {
        seller.notifications.push({ type: 'sale', from: req.user._id, listing: transaction.listing, message: `Return requested: ${reason}`, read: false });
        await seller.save();
      }
    } catch (e) { console.error('Notify seller return request:', e.message); }
    res.status(201).json(returnRequest);
  } catch (error) {
    console.error('Create return error:', error);
    res.status(500).json({ message: 'Failed to create return request' });
  }
});

// GET /api/returns/eligible — every purchased item the buyer may return.
//
// Enterprise standard: the picker is item-based, not transaction-based. One
// consolidated checkout can hold several sellers' parcels, so each delivered
// item is offered on its own (with its seller, delivery evidence and the
// destination market's window) and every item that cannot be returned says
// exactly why instead of silently disappearing from the list.
router.get('/eligible', auth, async (req, res) => {
  try {
    const buyerId = req.user._id;
    const [orders, transactions, existingReturns] = await Promise.all([
      Order.find({ buyer: buyerId }).sort({ createdAt: -1 }).lean(),
      Transaction.find({ buyer: buyerId }).sort({ createdAt: -1 }).lean(),
      Return.find({ buyer: buyerId }).select('transaction status').lean(),
    ]);

    const transactionsById = new Map(transactions.map((t) => [String(t._id), t]));
    const returnsByTransaction = new Map(existingReturns.map((r) => [String(r.transaction), r]));
    const listingIds = [...new Set(transactions.map((t) => String(t.listing || '')).filter(Boolean))];
    const sellerIds = [...new Set(transactions.map((t) => String(t.seller || '')).filter(Boolean))];
    const [listings, sellers] = await Promise.all([
      Listing.find({ _id: { $in: listingIds } }).select('title images price currency condition').lean(),
      User.find({ _id: { $in: sellerIds } }).select('name').lean(),
    ]);
    const listingsById = new Map(listings.map((l) => [String(l._id), l]));
    const sellersById = new Map(sellers.map((s) => [String(s._id), s]));

    const eligible = [];
    const ineligible = [];
    const seen = new Set();

    const addItem = ({ transaction, order, shipment }) => {
      const txn = transaction;
      if (!txn || seen.has(String(txn._id))) return;
      seen.add(String(txn._id));
      if (SKIP_RETURN_STATUSES.includes(txn.status)) return;

      const listing = listingsById.get(String(txn.listing)) || null;
      const seller = sellersById.get(String(txn.seller)) || null;
      let existingReturn = returnsByTransaction.get(String(txn._id)) || null;
      // A return opened through the legacy order endpoints has no Return
      // document; it still must stop a second request for the same item.
      if (!existingReturn && RETURN_IN_PROGRESS_STATUSES.includes(txn.status)) {
        existingReturn = { status: 'pending' };
      }
      const verdict = evaluateReturnItem({
        transaction: txn, listing, shipment, order, existingReturn,
      });
      const row = {
        transactionId: txn._id,
        orderId: order?._id || null,
        orderNumber: order?.orderNumber || null,
        listingId: txn.listing || null,
        title: listing?.title || 'Item',
        image: listing?.images?.[0] || null,
        price: txn.itemPrice ?? listing?.price ?? 0,
        totalPaid: txn.paymentBreakdown?.totalPaid || 0,
        currency: txn.currency || listing?.currency || 'USD',
        quantity: txn.quantity || 1,
        sellerId: txn.seller || null,
        seller: seller?.name || '',
        status: txn.status,
        deliveryStatus: verdict.deliveryStatus,
        deliveryBasis: verdict.deliveryBasis,
        deliveredAt: verdict.deliveredAt,
        returnWindowDays: verdict.windowDays,
        returnWindowEnds: verdict.windowEnds,
        daysRemaining: verdict.daysRemaining,
        code: verdict.code,
        reason: verdict.reason,
      };
      if (verdict.eligible) eligible.push(row);
      else ineligible.push(row);
    };

    // Every item of every consolidated order, so a two-seller basket is two
    // independent return candidates even when only one parcel has landed.
    for (const order of orders) {
      for (const item of order.items || []) {
        const txn = transactionsById.get(String(item.transaction));
        if (!txn) continue;
        addItem({ transaction: txn, order, shipment: shipmentForTransaction(order, txn) });
      }
    }
    // Legacy purchases without an Order document still deserve the picker.
    for (const txn of transactions) addItem({ transaction: txn, order: null, shipment: null });

    const byDelivery = (a, b) => new Date(b.deliveredAt || 0).getTime() - new Date(a.deliveredAt || 0).getTime();
    eligible.sort(byDelivery);
    ineligible.sort(byDelivery);

    res.json({
      eligible,
      ineligible,
      returnWindowDays: PLATFORM_WINDOW_DAYS,
      reasons: RETURN_REASONS,
    });
  } catch (error) {
    console.error('Get eligible returns error:', error);
    res.status(500).json({ message: 'Failed to fetch eligible returns' });
  }
});

// GET /api/returns - Get returns for current user (buyer or seller)
// PRIVACY: the generated return label URL is visible ONLY to the buyer.
// The return tracking number is visible to BOTH buyer and seller so the
// seller can track the inbound shipment.
router.get('/', auth, async (req, res) => {
  try {
    const returns = await Return.find({ $or: [{ buyer: req.user._id }, { seller: req.user._id }] })
      .populate('listing', 'title images price').populate('buyer', 'name avatar')
      .populate('seller', 'name avatar').sort({ createdAt: -1 });
    const isBuyerOf = (r) => String(r.buyer?._id || r.buyer) === String(req.user._id);
    res.json(returns.map((r) => {
      const obj = r.toObject ? r.toObject() : r;
      if (!isBuyerOf(obj)) {
        // Seller view: hide the label URL, keep the tracking number.
        obj.returnLabel = undefined;
      }
      return obj;
    }));
  } catch (error) {
    console.error('Get returns error:', error);
    res.status(500).json({ message: 'Failed to fetch returns' });
  }
});

// GET /api/returns/:id - Get single return details
// PRIVACY: the return label URL is visible ONLY to the buyer; the tracking
// number is visible to both buyer and seller.
router.get('/:id', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid return ID' });
    }
    const returnRequest = await Return.findById(req.params.id)
      .populate('listing', 'title images price').populate('buyer', 'name avatar').populate('seller', 'name avatar');
    if (!returnRequest) return res.status(404).json({ message: 'Return not found' });
    const userId = req.user._id.toString();
    if (returnRequest.buyer._id.toString() !== userId && returnRequest.seller._id.toString() !== userId) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    const obj = returnRequest.toObject ? returnRequest.toObject() : returnRequest;
    if (returnRequest.buyer._id.toString() !== userId) {
      obj.returnLabel = undefined; // seller must not see the buyer's label URL
    }
    res.json(obj);
  } catch (error) {
    console.error('Get return error:', error);
    res.status(500).json({ message: 'Failed to fetch return' });
  }
});

// PUT /api/returns/:id/approve - Seller approves return request
router.put('/:id/approve', auth, async (req, res) => {
  let returnRequest;
  let generatedLabel = null;
  let labelSaved = false;
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid return ID' });
    }
    returnRequest = await Return.findById(req.params.id);
    if (!returnRequest) return res.status(404).json({ message: 'Return not found' });
    if (returnRequest.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    // Atomic approval claim: two seller clicks must never buy two EasyPost
    // labels. The claim moves pending → approved before postage is bought; a
    // label failure or a later save failure reverts it to pending.
    const claimedForLabel = await Return.findOneAndUpdate(
      { _id: returnRequest._id, seller: req.user._id, status: 'pending' },
      { $set: { status: 'approved' } },
      { new: true },
    );
    if (!claimedForLabel) {
      return res.status(400).json({ message: 'Return is not in pending status' });
    }
    returnRequest = claimedForLabel;
    // ENTERPRISE STANDARD: a return is approved only after TrendDrop has
    // purchased the EasyPost return label. Approving without postage leaves
    // the buyer unable to ship and the platform without a shipment record.
    let label;
    try {
      const { generateReturnLabel } = require('../services/returnLabelService');
      label = await generateReturnLabel(returnRequest);
      generatedLabel = label;
    } catch (labelErr) {
      await Return.updateOne(
        { _id: returnRequest._id, status: 'approved' },
        { $set: { status: 'pending' } },
      ).catch(() => {});
      console.error('Return label generation failed:', labelErr.code || labelErr.message, labelErr.message);
      return res.status(502).json({
        code: labelErr.code || 'SHIPPING_LABEL_FAILED',
        message: 'Return label could not be created. The return is still pending; please retry.',
        retryable: labelErr.retryable !== false,
      });
    }
    returnRequest.status = 'approved';
    returnRequest.returnLabel = label.labelUrl || '';
    returnRequest.returnTrackingNumber = label.trackingNumber || '';
    returnRequest.trackerId = label.trackerId || '';
    returnRequest.labelCarrier = label.label || '';
    returnRequest.labelCost = label.cost || 0;
    returnRequest.labelGeneratedAt = new Date();
    await returnRequest.save();
    labelSaved = true;
    // Postage recovery: on a seller-responsibility return the seller bears the
    // return label and the outbound label the platform already bought. The
    // charge is recorded on the return even if the seller has to go negative;
    // otherwise a seller-fault return would silently cost the platform both
    // carrier labels.
    let postageCharged = 0;
    const txn = await Transaction.findById(returnRequest.transaction);
    if (txn && (returnRequest.returnShippingResponsibility || 'seller') !== 'buyer') {
      // Free-shipping labels were already funded by the seller at checkout;
      // only an outbound label the buyer paid for is refunded-and-recharged.
      // Only the platform-funded portion of the outbound label is recoverable;
      // a free-shipping sale already charged the seller for it.
      const outboundPostage = Math.max(0,
        (Number(txn.shipping?.labelCost) || 0) - (Number(txn.paymentBreakdown?.sellerPostageSubsidy) || 0));
      postageCharged = Math.round(((Number(label.cost) || 0) + outboundPostage) * 100) / 100;
      if (postageCharged > 0) {
        try {
          await chargeSellerPostage(returnRequest.seller, postageCharged);
          returnRequest.postageChargedToSeller = postageCharged;
          await returnRequest.save();
        } catch (chargeErr) {
          console.error('Return postage charge failed:', chargeErr.message);
        }
      }
    } else if (txn && Number(label.cost) > 0) {
      // Buyer-responsibility return: the buyer funds the label. It is bought
      // with platform money here and withheld from the item refund when the
      // parcel arrives, so record the amount the buyer will carry.
      returnRequest.postageChargedToBuyer = Math.round(Number(label.cost) * 100) / 100;
      await returnRequest.save();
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
      await txn.save();
    }
    // The approved return parcel must already be visible on the order to both
    // parties, before the buyer hands it to a carrier.
    if (txn) {
      const { syncReturnShipment } = require('../services/returnShipmentSync');
      await syncReturnShipment({ returnRequest, transaction: txn, returnStatus: 'approved' });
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
        buyer.notifications.push({ type: 'sale', from: req.user._id, listing: returnRequest.listing, message: `Your return request has been approved.${labelMsg} Please ship the item back.`, read: false });
        await buyer.save();
      }
    } catch (e) { console.error('Notify buyer approve:', e.message); }
    // PRIVACY: the seller triggered the approval, so strip the buyer-only
    // label URL from the seller's response (tracking number stays visible).
    const approvedObj = returnRequest.toObject ? returnRequest.toObject() : returnRequest;
    approvedObj.returnLabel = undefined;
    res.json(approvedObj);
  } catch (error) {
    // If the label was bought but its record never persisted, refund it before
    // reverting the claim; otherwise a retry buys a second label at platform
    // expense.
    if (generatedLabel && !labelSaved && generatedLabel.shipmentId) {
      // Durable queue: a failed immediate refund is retried by cron instead of
      // becoming silent platform postage loss on a return that never persisted.
      await refundLabelOrQueue(generatedLabel.shipmentId, { reason: 'orphaned_return_label' });
    }
    // A claimed approval whose label was never recorded must be retryable; do
    // not leave the return stuck in approved without postage.
    if (returnRequest?._id) {
      try {
        await Return.updateOne(
          { _id: returnRequest._id, status: 'approved', returnTrackingNumber: { $in: ['', null] } },
          { $set: { status: 'pending' } },
        );
      } catch (restoreError) {
        console.error('Return approval claim rollback failed:', restoreError.message);
      }
    }
    console.error('Approve return error:', error);
    res.status(500).json({ message: 'Failed to approve return' });
  }
});

// PUT /api/returns/:id/deny - Seller denies return request
router.put('/:id/deny', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid return ID' });
    }
    const returnRequest = await Return.findById(req.params.id);
    if (!returnRequest) return res.status(404).json({ message: 'Return not found' });
    if (returnRequest.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (returnRequest.status !== 'pending') {
      return res.status(400).json({ message: 'Return is not in pending status' });
    }
    returnRequest.status = 'denied';
    returnRequest.denialReason = req.body.reason || 'Return denied by seller';
    await returnRequest.save();
    // Sync to Transaction lifecycle
    const txn = await Transaction.findById(returnRequest.transaction);
    if (txn && isValidTransition(txn.status, orderStates.RETURN_REJECTED)) {
      txn.status = orderStates.RETURN_REJECTED;
      txn.returnDetails = { ...txn.returnDetails, rejectedAt: new Date(), rejectionReason: returnRequest.denialReason };
      await txn.save();
      try { await syncOrderFromTransaction(txn, orderStates.RETURN_REJECTED); } catch {}
    }
    try {
      const buyer = await User.findById(returnRequest.buyer);
      if (buyer) {
        buyer.notifications.push({ type: 'sale', from: req.user._id, listing: returnRequest.listing, message: `Your return request has been denied: ${returnRequest.denialReason}`, read: false });
        await buyer.save();
      }
    } catch (e) { console.error('Notify buyer deny:', e.message); }
    res.json(returnRequest);
  } catch (error) {
    console.error('Deny return error:', error);
    res.status(500).json({ message: 'Failed to deny return' });
  }
});

// PUT /api/returns/:id/ship - Buyer ships return item back
router.put('/:id/ship', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid return ID' });
    }
    const returnRequest = await Return.findById(req.params.id);
    if (!returnRequest) return res.status(404).json({ message: 'Return not found' });
    if (returnRequest.buyer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (returnRequest.status !== 'approved') {
      return res.status(400).json({ message: 'Return must be approved before shipping' });
    }
    // A buyer using the prepaid label may not send a tracking number back;
    // the generated carrier number is authoritative and must be propagated
    // to the transaction so the return cron can poll it.
    returnRequest.trackingNumber = req.body.trackingNumber || returnRequest.returnTrackingNumber || '';
    const txn = await Transaction.findById(returnRequest.transaction);
    if (txn) {
      txn.returnDetails = {
        ...txn.returnDetails,
        returnId: returnRequest._id,
        shippedAt: new Date(),
        buyerShippedAt: new Date(),
        trackingNumber: returnRequest.trackingNumber,
      };
      await txn.save();
    }
    // One transition for the Return doc, the transaction lifecycle and the
    // order parcel the buyer and seller both read.
    const { recordReturnTrackingEvent } = require('../services/returnShipmentSync');
    await recordReturnTrackingEvent({
      returnRequest,
      transaction: txn,
      status: 'picked_up',
      trackingNumber: returnRequest.trackingNumber,
      description: 'Return parcel handed to the carrier',
    });
    try {
      const seller = await User.findById(returnRequest.seller);
      if (seller) {
        seller.notifications.push({ type: 'shipping', from: req.user._id, listing: returnRequest.listing, message: `Return item shipped. Tracking: ${returnRequest.trackingNumber}`, read: false });
        await seller.save();
      }
    } catch (e) { console.error('Notify seller ship:', e.message); }
    res.json(returnRequest);
  } catch (error) {
    console.error('Ship return error:', error);
    res.status(500).json({ message: 'Failed to ship return' });
  }
});

// PUT /api/returns/:id/receive - Seller confirms return received and processes refund
// FULL refund semantics: restore listing, reverse boost fee, claw back seller balance,
// mark payout refunded, issue Stripe refund, sync to Transaction lifecycle.
router.put('/:id/receive', auth, async (req, res) => {
  // Declared OUTSIDE the try: `let` is block-scoped, so a declaration inside
  // the try block is invisible to the catch. Without this, a failed settlement
  // either skips the rollback entirely or throws a ReferenceError from the
  // catch block, so the return can never be retried.
  let returnRequest;
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid return ID' });
    }
    returnRequest = await Return.findById(req.params.id);
    if (!returnRequest) return res.status(404).json({ message: 'Return not found' });
    if (returnRequest.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (returnRequest.status !== 'shipped') {
      return res.status(400).json({ message: 'Return must be shipped before receiving' });
    }

    // Claim the return atomically before contacting the payment provider or
    // mutating inventory. Two seller clicks/retries must not both issue a
    // refund and restore the same unit.
    const claimedReturn = await Return.findOneAndUpdate(
      { _id: returnRequest._id, seller: req.user._id, status: 'shipped' },
      { $set: { status: 'received' } },
      { new: true },
    );
    if (!claimedReturn) {
      return res.status(400).json({ message: 'Return is already being processed or has been settled' });
    }
    returnRequest = claimedReturn;

    const txn = await Transaction.findById(returnRequest.transaction);
    if (!txn) return res.status(404).json({ message: 'Associated transaction not found' });

    // The seller physically receiving the parcel is the delivery event. Record
    // it on the shared return/parcel timeline before the refund unwinds the
    // order, so both parties see the same last scan.
    const { recordReturnTrackingEvent } = require('../services/returnShipmentSync');
    await recordReturnTrackingEvent({
      returnRequest,
      transaction: txn,
      status: 'delivered',
      trackingNumber: returnRequest.trackingNumber || returnRequest.returnTrackingNumber,
      description: 'Return package received by seller',
    });

    // ============================================================
    // BUSINESS RULES: "Return shipping cost responsibility varies by
    // reason (buyer/seller)" — honour the classification recorded at
    // return creation:
    //   seller-responsibility → full refund of totalPaid (unchanged legacy
    //                           behaviour, Stripe amount omitted = full).
    //   buyer-responsibility  → refund the item price ONLY. Outbound
    //                           shipping + buyer protection stay with the
    //                           buyer (they also pay return shipping), so
    //                           the provider refund is PARTIAL.
    // ============================================================
    const responsibility = returnRequest.returnShippingResponsibility || 'seller';
    const totalPaid = txn.paymentBreakdown?.totalPaid || returnRequest.refundAmount || 0;
    const itemPrice = txn.itemPrice || txn.paymentBreakdown?.subtotal || 0;
    const returnLabelCost = Number(returnRequest.labelCost) || 0;
    // One policy decides both numbers: seller-fault refunds the whole payment,
    // buyer remorse refunds the item price minus the prepaid return label the
    // buyer carries. The same helper computes the preview shown at request time.
    const refund = refundFor({
      responsibility, totalPaid, itemPrice, labelCost: returnLabelCost,
    });
    const buyerRefund = refund.refundAmount;
    const creditRefund = splitCreditRefund(txn, buyerRefund);
    // Reverse EXACTLY what the sale credited (earnings + shipping
    // reimbursement) — sellerSaleTotal detects the row's ledger shape.
    const sellerEarnings = sellerSaleTotal(txn.paymentBreakdown);

    // Issue Stripe refund to original payment method.
    // NOTE: single-item purchases (POST /api/transactions) record the funding
    // intent in paymentBreakdown.paymentIntentId and leave payout.transactionId
    // empty, while batch purchases set payout.transactionId. Resolve BOTH, or
    // the provider refund is silently skipped for every single-item return.
    const paymentIntentId = txn.payout?.transactionId || txn.paymentBreakdown?.paymentIntentId;
    // Declared outside the try so the failure path can restore the payout
    // status this route claims before calling the provider.
    let priorPayoutStatus = txn.payout?.status || 'pending';
    if (paymentIntentId) {
      try {
        const { retrievePaymentIntent, issueRefund, releaseAuthorization } = require('../config/payments');
        const pi = await retrievePaymentIntent(paymentIntentId);
        // One intent can fund several items from different sellers, and a
        // refund on one of them can leave the intent marked refunded while the
        // others' money is still captured. Only the returned item's own amount
        // is refunded, so any remaining cash is refunded even then — settling
        // as "already refunded" would close the return without paying it.
        if (pi.status === 'requires_capture') {
          await releaseAuthorization(paymentIntentId);
          recordProviderSettlement(returnRequest, 'authorization_released');
        } else if (creditRefund.cash > 0) {
          // ONE INTENT CAN FUND SEVERAL TRANSACTIONS (batch checkout). Omitting
          // the amount tells Stripe to refund the WHOLE intent, so returning a
          // single item refunded every other item in that cart while only the
          // returned item was unwound locally — the buyer kept the rest for
          // free and those sellers stayed credited. Refund this transaction's
          // own amount; only a legacy row with no recorded amount falls back to
          // a full-intent refund.
          //
          // CLAIM THE REFUND BEFORE CALLING STRIPE. Stripe emits
          // `charge.refunded` the moment it accepts the refund, which can be
          // while this request is still unwinding the order. The webhook
          // treats payout.status === 'refunded' as already settled, so this
          // marker stops it from restoring inventory and reversing escrow a
          // second time (this route does both exactly once, below). The marker
          // is rolled back if the provider refund fails.
          priorPayoutStatus = txn.payout?.status || 'pending';
          if (txn.payout) txn.payout.status = 'refunded';
          else txn.payout = { status: 'refunded' };
          await txn.save();
          // buyerRefund is in the transaction's currency; Stripe refunds the USD charge.
          const refund = await issueRefund(paymentIntentId, creditRefund.cash, txn.currency || 'USD');
          // Stripe can accept the call and still reject the refund. Only a
          // provider-accepted result may settle the return.
          applyProviderRefundResult(returnRequest, refund, paymentIntentId);
        } else if (pi.status === 'refunded') {
          recordProviderSettlement(returnRequest, 'already_refunded');
        } else if (pi.status === 'succeeded') {
          recordProviderSettlement(returnRequest, 'account_credit_restored');
        } else {
          recordProviderSettlement(returnRequest, 'nothing_to_refund');
        }
      } catch (stripeErr) {
        // No inventory, payout, or balance mutation has happened yet. Keep
        // the return retryable if the provider rejects the refund, and release
        // the pre-refund claim so the ledger still shows the sale as held.
        console.error('Stripe refund on receive:', stripeErr.message);
        if (txn.payout && txn.payout.status === 'refunded' && priorPayoutStatus !== 'refunded') {
          try {
            txn.payout.status = priorPayoutStatus;
            await txn.save();
          } catch (claimRollbackErr) {
            console.error('Refund claim rollback failed:', claimRollbackErr.message);
          }
        }
        await Return.updateOne(
          { _id: returnRequest._id, status: 'received' },
          { $set: { status: 'shipped' } },
        );
        return res.status(502).json({ message: 'Refund could not be processed. Please retry.' });
      }
      // Credit is restored only after the provider accepted any cash refund,
      // and the transaction marker makes a retried receive idempotent.
      await restoreTransactionCredit(txn, { reason: 'return_refund' });
    } else {
      // Legacy rows without a provider reference: nothing can be refunded at
      // Stripe, and the response must say so instead of implying it was.
      recordProviderSettlement(returnRequest, 'missing_payment_reference');
    }

    // Provider refund succeeded; now unwind local inventory and ledger exactly
    // once. Ordering these steps prevents a failed provider call from leaving
    // a retry that can restore stock or claw back funds twice.
    try {
      await restoreListingInventory(txn.listing, {
        quantity: txn.quantity || 1,
        quantitySold: -(txn.quantity || 1),
      });
    } catch (listingErr) { console.error('Restore listing on receive:', listingErr.message); }
    await reverseBoostFeeOwed(txn.listing, txn.paymentBreakdown?.boostFee || 0);
    await markPayoutRefunded(txn);

    // Claw back seller earnings atomically from available, then pending.
    // This prevents a return settlement from losing or duplicating balance
    // updates when another payout/refund changes the seller concurrently.
    try {
      const seller = await User.findById(txn.seller).select('_id').lean();
      if (seller) {
        for (const share of allocateAcrossVendors(txn, sellerEarnings)) {
          if (share.amount > 0) await clawbackSellerEarnings(share.seller, share.amount);
        }
        // Legacy returns approved before label-cost recovery existed: charge
        // now so the seller-fault labels are not a permanent platform loss.
        if (responsibility !== 'buyer' && !(returnRequest.postageChargedToSeller > 0)) {
          const outboundPostage = Math.max(0,
            (Number(txn.shipping?.labelCost) || 0) - (Number(txn.paymentBreakdown?.sellerPostageSubsidy) || 0));
          const postage = Math.round((returnLabelCost + outboundPostage) * 100) / 100;
          if (postage > 0) {
            await chargeSellerPostage(seller._id, postage);
            returnRequest.postageChargedToSeller = postage;
          }
        }
        await User.updateOne(
          { _id: seller._id },
          {
            $push: {
              notifications: {
                $each: [{ type: 'sale', listing: txn.listing, transaction: txn._id, message: `Return received and confirmed. ${buyerRefund} ${txn.currency || 'USD'} refunded to buyer.` }],
                $position: 0,
              },
            },
          },
        );
      }
    } catch (sellerErr) { console.error('Claw back seller earnings:', sellerErr.message); }

    // Update Return model + sync Transaction to REFUNDED.
    // Reconcile refundAmount with what was actually refunded (per
    // responsibility) so the document never contradicts the payout.
    returnRequest.status = 'refunded';
    returnRequest.refundAmount = buyerRefund;
    await returnRequest.save();
    // The seller confirming receipt is proof the parcel arrived, so a return
    // still marked in transit advances through the delivered step. The state
    // machine does not allow return_in_transit → refunded; the charge.refunded
    // webhook used to perform that flip for us (masking the skipped step) until
    // the refund was claimed before the provider call.
    if (txn.status === orderStates.RETURN_IN_TRANSIT) {
      txn.status = orderStates.RETURN_DELIVERED;
    }
    if (isValidTransition(txn.status, orderStates.REFUNDED)) {
      txn.status = orderStates.REFUNDED;
      txn.returnDetails = { ...txn.returnDetails, receivedAt: new Date(), inspectionNotes: req.body.inspectionNotes || '' };
      txn.payout = { status: 'refunded', processedAt: new Date() };
      await txn.save();
      try { await syncOrderFromTransaction(txn, orderStates.REFUNDED); } catch {}
    }

    try {
      const buyer = await User.findById(returnRequest.buyer);
      if (buyer) {
        buyer.notifications.push({ type: 'payout', from: req.user._id, listing: returnRequest.listing, message: `Your return has been processed. Refund of ${formatMoney(buyerRefund.toFixed(2), txn.currency)} will be issued.`, read: false });
        await buyer.save();
      }
    } catch (e) { console.error('Notify buyer refund:', e.message); }

    res.json(returnRequest);
  } catch (error) {
    // A claimed return remains retryable if local/provider processing failed
    // before it reached the terminal refunded state.
    // The filter below (still 'received' in the DB) is the actual guard and is
    // a no-op once the refund persisted. Do NOT gate on the in-memory status:
    // the route sets 'refunded' before the final save(), so a failed save
    // would look "already settled" and the return could never be retried.
    if (returnRequest) {
      try {
        await Return.updateOne(
          { _id: returnRequest._id, status: 'received' },
          { $set: { status: 'shipped' } },
        );
      } catch (restoreError) {
        console.error('Return claim rollback failed:', restoreError.message);
      }
    }
    console.error('Receive return error:', error);
    res.status(500).json({ message: 'Failed to receive return' });
  }
});

module.exports = router;
