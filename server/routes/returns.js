const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const upload = require('../middleware/upload');

// Multipart sends the per-photo capture times as one JSON string; tolerate both
// a JSON array and a single value so a native client can send either shape.
const parseCaptures = (raw) => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};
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
const { runReturnStep, clawbackVendorShares, markReturnSettlementComplete } = require('../utils/returnSettlement');
const { markCashRefundIssued, cashRefundAlreadyIssued } = require('../utils/refunds');
const { allocateAcrossVendors } = require('../services/vendorPayouts');
const { approveReturn } = require('../services/returnApproval');
const { issueCaptureTicket, consumeCaptureEvidence, MIN_PHOTOS, MAX_PHOTOS } = require('../services/returnEvidence');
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

// POST /api/returns/capture-ticket - open a short live-capture session.
// The buyer's camera frames are only accepted while this ticket is open, which
// is what stops saved pictures (stock photos, other orders' photos, the
// listing's own gallery) being attached to a claim.
router.post('/capture-ticket', auth, async (req, res) => {
  try {
    const { transactionId } = req.body || {};
    if (!transactionId || !isValidObjectId(transactionId)) {
      return res.status(400).json({ message: 'Invalid transactionId' });
    }
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) return res.status(404).json({ message: 'Transaction not found' });
    if (transaction.buyer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (!RETURN_ELIGIBLE_STATUSES.includes(transaction.status)) {
      return res.status(400).json({ message: 'Transaction must be completed before returning' });
    }
    if (await Return.findOne({ transaction: transactionId })) {
      return res.status(400).json({ message: 'Return already exists for this transaction' });
    }
    // Opening a capture session is the first step of a return, so it must obey
    // the same delivery/window/condition policy as creating one. Issuing tickets
    // for an out-of-window purchase let buyers keep live sessions open for
    // items that can never be returned.
    const ticketListing = await Listing.findById(transaction.listing);
    const ticketVerdict = evaluateReturnItem({ transaction, listing: ticketListing });
    if (!ticketVerdict.eligible) {
      return res.status(400).json({
        message: ticketVerdict.reason || 'This item cannot be returned',
        code: ticketVerdict.code,
      });
    }
    const ticket = await issueCaptureTicket({ buyerId: req.user._id, transactionId });
    res.status(201).json(ticket);
  } catch (error) {
    console.error('Capture ticket error:', error);
    res.status(500).json({ message: 'Could not open the camera session. Please retry.' });
  }
});

// POST /api/returns - Create a return request (buyer only).
// Accepts BOTH JSON (images = array of URLs) and multipart/form-data with
// image files (field name: images). ENTERPRISE STANDARD: 1-5 photos required
// so support/seller can review the item condition BEFORE approval.
router.post('/', auth, (req, res, next) => {
  const ct = req.headers['content-type'] || '';
  if (ct.includes('multipart/form-data')) {
    upload.array('images', MAX_PHOTOS)(req, res, (err) => {
      if (err) {
        // Multer refuses the sixth file itself; answer with the same code the
        // evidence rules use so the app can show one consistent message.
        if (err.code === 'LIMIT_UNEXPECTED_FILE') {
          return res.status(400).json({
            message: `Attach at most ${MAX_PHOTOS} photos.`,
            code: 'TOO_MANY_PHOTOS',
          });
        }
        return res.status(400).json({ message: `Image upload failed: ${err.message}` });
      }
      return validateUploadedImages(req, res, next);
    });
  } else {
    next();
  }
}, async (req, res) => {
  try {
    const { transactionId, reason, description } = req.body;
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
    // ENTERPRISE STANDARD: evidence must be captured live in this request.
    // A photo list supplied as JSON (any URL or data string the caller likes) is
    // exactly how a fraudulent claim attaches someone else's picture, so the
    // only accepted evidence is an upload tied to an open capture ticket.
    if (!req.files || !req.files.length) {
      return res.status(400).json({
        message: 'Please capture 1 to 5 photos of the item in the app with your return request',
        code: 'LIVE_CAPTURE_REQUIRED',
      });
    }
    let captured;
    try {
      captured = await consumeCaptureEvidence({
        ticketId: req.body.captureTicket,
        buyerId: req.user._id,
        transactionId,
        files: req.files,
        captures: parseCaptures(req.body.captures),
      });
    } catch (evidenceErr) {
      return res.status(evidenceErr.status || 400).json({
        message: evidenceErr.message,
        code: evidenceErr.code || 'EVIDENCE_REJECTED',
      });
    }
    const uploadedUrls = await uploadListingImages(req.files);
    const imgs = uploadedUrls.slice(0, MAX_PHOTOS);
    let returnRequest;
    try {
      returnRequest = await Return.create({
        transaction: transactionId, buyer: req.user._id, seller: transaction.seller,
        listing: transaction.listing, order: order?._id || null,
        reason, description: description || '', refundAmount,
        returnShippingResponsibility,
        // The deadline the item's own market is entitled to, recorded once so a
        // later policy change cannot shorten an open return retroactively.
        returnWindow: verdict.windowEnds,
        images: imgs,
        evidence: captured.evidence.map((item, index) => ({ ...item, url: imgs[index] || '' })),
        evidenceIntegrity: captured.integrity,
      });
    } catch (createErr) {
      // Two submits racing the same purchase: the unique index refuses the
      // second one. That is a duplicate request (the first is already open), not
      // a server failure the buyer is told to retry.
      if (createErr && createErr.code === 11000) {
        return res.status(409).json({
          message: 'Return already exists for this transaction',
          code: 'RETURN_EXISTS',
        });
      }
      throw createErr;
    }
    // Move the purchase and link the return in ONE guarded write. A purchase
    // that left the returnable states between the read and this write (cancelled
    // or refunded by its own flow) used to leave a pending Return behind that
    // blocked every later request, with the buyer's capture ticket already
    // burned.
    const claimedTransaction = await Transaction.findOneAndUpdate(
      { _id: transaction._id, status: { $in: RETURN_ELIGIBLE_STATUSES } },
      {
        $set: {
          status: orderStates.RETURN_REQUESTED,
          returnDetails: {
            ...(transaction.returnDetails || {}), reason, description: description || '',
            requestedAt: new Date(), returnId: returnRequest._id,
          },
        },
      },
      { new: true },
    );
    if (!claimedTransaction) {
      await Return.deleteOne({ _id: returnRequest._id }).catch((cleanupErr) => {
        console.error('Return cleanup after a lost transition failed:', cleanupErr.message);
      });
      return res.status(409).json({
        message: 'This purchase is no longer returnable',
        code: 'RETURN_STATE_CHANGED',
      });
    }
    // A return created through the Returns Center is the same buyer issue as
    // an in-order return request; the probation service dedupes per order.
    // Bookkeeping must never fail a return that already exists: the retry would
    // be refused as a duplicate while the buyer was told it failed.
    try {
      await handleBuyerIssue({
        sellerId: transaction.seller,
        issueType: 'return_requested',
        orderId: transaction._id,
        buyerId: req.user._id,
        detail: reason,
      });
    } catch (issueErr) {
      console.error('Return buyer-issue bookkeeping failed:', issueErr.message);
    }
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
    // The picker evaluates the return policy per purchase, so an unbounded
    // history is both a slow response and an ever-growing payload. Honour a
    // bounded page size like every other list endpoint.
    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Math.min(Math.max(1, Number.isNaN(rawLimit) ? 200 : rawLimit), 200);
    const [orders, transactions, existingReturns] = await Promise.all([
      Order.find({ buyer: buyerId }).sort({ createdAt: -1 }).limit(limit).lean(),
      Transaction.find({ buyer: buyerId }).sort({ createdAt: -1 }).limit(limit).lean(),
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
    // A long-lived buyer/seller accumulates returns forever; the list used to
    // load and populate every one of them into a single response.
    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Math.min(Math.max(1, Number.isNaN(rawLimit) ? 100 : rawLimit), 200);
    const returns = await Return.find({ $or: [{ buyer: req.user._id }, { seller: req.user._id }] })
      .populate('listing', 'title images price').populate('buyer', 'name avatar')
      .populate('seller', 'name avatar').sort({ createdAt: -1 }).limit(limit);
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
    // A deleted counterparty populates to null; dereferencing it turned the
    // detail screen (and the only way to settle the return) into a 500.
    const buyerRef = returnRequest.buyer && (returnRequest.buyer._id || returnRequest.buyer);
    const sellerRef = returnRequest.seller && (returnRequest.seller._id || returnRequest.seller);
    const isBuyer = Boolean(buyerRef) && String(buyerRef) === userId;
    const isSeller = Boolean(sellerRef) && String(sellerRef) === userId;
    if (!isBuyer && !isSeller) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    const obj = returnRequest.toObject ? returnRequest.toObject() : returnRequest;
    if (!isBuyer) {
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
  try {
    // The label purchase, postage charge and buyer notice live in
    // services/returnApproval so the order-level accept endpoint runs exactly
    // the same settlement.
    const { returnRequest } = await approveReturn({
      returnId: req.params.id,
      sellerId: req.user._id,
    });
    // PRIVACY: the seller triggered the approval, so strip the buyer-only
    // label URL from the seller's response (tracking number stays visible).
    const approvedObj = returnRequest.toObject ? returnRequest.toObject() : returnRequest;
    approvedObj.returnLabel = undefined;
    res.json(approvedObj);
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({
        code: error.code,
        message: error.message,
        retryable: error.retryable,
      });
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
    let returnRequest = await Return.findById(req.params.id);
    if (!returnRequest) return res.status(404).json({ message: 'Return not found' });
    if (returnRequest.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    // The denial reason is shown to the buyer and stored on the return, so it
    // must be bounded text — the model has no maxlength to catch a blob.
    if (req.body.reason !== undefined && req.body.reason !== null
      && (typeof req.body.reason !== 'string'
        || !req.body.reason.trim() || req.body.reason.trim().length > 1000)) {
      return res.status(400).json({ message: 'reason must be text of at most 1000 characters' });
    }
    // DENY IS A CLAIM, not a read-then-save. A deny that read 'pending' and
    // then saved 'denied' overwrote an approval that had already bought the
    // prepaid label, leaving paid postage attached to a denied return and the
    // order in "return accepted" while the return said "denied".
    const denied = await Return.findOneAndUpdate(
      { _id: returnRequest._id, seller: req.user._id, status: 'pending' },
      { $set: { status: 'denied', denialReason: (typeof req.body.reason === 'string' && req.body.reason.trim()) || 'Return denied by seller' } },
      { new: true },
    );
    if (!denied) {
      return res.status(400).json({ message: 'Return is not in pending status' });
    }
    returnRequest = denied;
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
    let returnRequest = await Return.findById(req.params.id);
    if (!returnRequest) return res.status(404).json({ message: 'Return not found' });
    if (returnRequest.buyer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    if (returnRequest.status !== 'approved') {
      return res.status(400).json({ message: 'Return must be approved before shipping' });
    }
    // A buyer using the prepaid label may not send a tracking number back;
    // the generated carrier number is authoritative and must be propagated
    // to the transaction so the return cron can poll it. A buyer who posts the
    // parcel themselves supplies the only number that exists.
    // A tracking number is a carrier identifier, not free text: an unbounded
    // or control-character string breaks the parcel timeline and the seller's
    // tracking view.
    if (typeof req.body.trackingNumber === 'string'
        && (req.body.trackingNumber.trim().length > 120
          || /[\u0000-\u001f]/.test(req.body.trackingNumber))) {
      return res.status(400).json({
        message: 'trackingNumber must be at most 120 printable characters',
      });
    }
    const suppliedTracking = typeof req.body.trackingNumber === 'string'
      ? req.body.trackingNumber.trim()
      : '';
    const authoritativeTracking = suppliedTracking || returnRequest.returnTrackingNumber || '';
    // A parcel with no carrier number cannot be tracked or proven delivered;
    // accepting the shipment anyway left the seller unable to settle the
    // return and the buyer's refund waiting on a parcel nobody could follow.
    if (!authoritativeTracking) {
      return res.status(400).json({
        message: 'A tracking number is required to ship this return',
        code: 'TRACKING_REQUIRED',
      });
    }
    // Claim the shipping event atomically: two racing "I shipped it" requests
    // both appended tracking history and both notified the seller.
    const claimedShip = await Return.findOneAndUpdate(
      { _id: returnRequest._id, buyer: req.user._id, status: 'approved' },
      { $set: { trackingNumber: authoritativeTracking } },
      { new: true },
    );
    if (!claimedShip) {
      return res.status(400).json({ message: 'This return has already been shipped' });
    }
    // The Return document is the claim's own copy: keep the caller's view in
    // sync with what the atomic write stored.
    returnRequest = claimedShip;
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
    // The buyer handing the parcel to the carrier is the shipping event for
    // the item too: without this the order page still showed "return accepted"
    // and a seller could never confirm receipt from there.
    if (txn && isValidTransition(txn.status, orderStates.RETURN_IN_TRANSIT)) {
      txn.status = orderStates.RETURN_IN_TRANSIT;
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
    // A carrier scan advances the document past 'shipped' (in_transit,
    // out_for_delivery, delivered) the moment the parcel moves, so requiring
    // exactly 'shipped' made every tracked return unreceivable — no refund,
    // no restock, and the seller could never settle it.
    const RECEIVABLE_RETURN_STATUSES = ['shipped', 'in_transit', 'out_for_delivery', 'delivered'];
    if (!RECEIVABLE_RETURN_STATUSES.includes(returnRequest.status)) {
      return res.status(400).json({ message: 'Return must be shipped before receiving' });
    }

    // Claim the return atomically before contacting the payment provider or
    // mutating inventory. Two seller clicks/retries must not both issue a
    // refund and restore the same unit.
    const claimedReturn = await Return.findOneAndUpdate(
      { _id: returnRequest._id, seller: req.user._id, status: { $in: RECEIVABLE_RETURN_STATUSES } },
      { $set: { status: 'received' } },
      { new: true },
    );
    if (!claimedReturn) {
      return res.status(400).json({ message: 'Return is already being processed or has been settled' });
    }
    returnRequest = claimedReturn;

    const txn = await Transaction.findById(returnRequest.transaction);
    if (!txn) {
      // Release the claim taken above. A return left in 'received' can never be
      // received again (the status is no longer receivable) and never reaches
      // 'refunded', so a missing purchase must not strand it forever.
      await Return.updateOne(
        { _id: returnRequest._id, status: 'received' },
        { $set: { status: 'shipped' } },
      ).catch((releaseErr) => console.error('Return claim release failed:', releaseErr.message));
      return res.status(404).json({ message: 'Associated transaction not found' });
    }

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
        const refundCurrency = txn.currency || 'USD';
        if (cashRefundAlreadyIssued(txn, creditRefund.cash, refundCurrency)) {
          // The cash already left on an earlier attempt whose local unwind
          // failed; finish that settlement instead of refunding twice.
          recordProviderSettlement(returnRequest, 'already_refunded');
        } else {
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
            // own amount; only a legacy row with no recorded amount falls back
            // to a full-intent refund.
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
            // buyerRefund is in the transaction's currency, which is what Stripe refunds.
            const refund = await issueRefund(paymentIntentId, creditRefund.cash, refundCurrency);
            // Stripe can accept the call and still reject the refund. Only a
            // provider-accepted result may settle the return.
            applyProviderRefundResult(returnRequest, refund, paymentIntentId);
            // Stamp the cash before the local unwind so a retry reconciles
            // against it instead of issuing a second provider refund.
            await markCashRefundIssued(txn._id, {
              amount: creditRefund.cash,
              currency: refundCurrency,
            });
          } else if (pi.status === 'refunded') {
            recordProviderSettlement(returnRequest, 'already_refunded');
          } else if (pi.status === 'succeeded') {
            recordProviderSettlement(returnRequest, 'account_credit_restored');
          } else {
            recordProviderSettlement(returnRequest, 'nothing_to_refund');
          }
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
    } else {
      // Legacy rows without a provider reference: nothing can be refunded at
      // Stripe, and the response must say so instead of implying it was.
      recordProviderSettlement(returnRequest, 'missing_payment_reference');
    }
    // ACCOUNT CREDIT IS LOCAL MONEY. It was spent on this order, so it must come
    // back whether or not there was a card charge to refund. Restoring it only
    // inside the provider branch closed a return without paying the buyer any of
    // the credit they had spent. The transaction marker keeps a retry
    // idempotent, and the cash refund above still happens first.
    await restoreTransactionCredit(txn, { reason: 'return_refund', amount: creditRefund.credit });

    // Provider refund succeeded; now unwind local inventory and ledger exactly
    // once. Each step is claimed on the transaction before it runs, so a retry
    // resumes at the step that failed instead of restoring stock or clawing
    // back funds twice. A failed step releases its claim, keeping it retryable.
    await runReturnStep(txn, 'inventoryRestoredAt', () => restoreListingInventory(txn.listing, {
      quantity: txn.quantity || 1,
      quantitySold: -(txn.quantity || 1),
    }));
    await runReturnStep(txn, 'boostReversedAt',
      () => reverseBoostFeeOwed(txn.listing, txn.paymentBreakdown?.boostFee || 0));
    await runReturnStep(txn, 'payoutRefundedAt', () => markPayoutRefunded(txn));

    // Claw back seller earnings atomically from available, then pending.
    // This prevents a return settlement from losing or duplicating balance
    // updates when another payout/refund changes the seller concurrently.
    await runReturnStep(txn, 'sellerClawedBackAt', () => clawbackVendorShares({
      txnId: txn._id,
      shares: allocateAcrossVendors(txn, sellerEarnings),
      claw: (sellerId, amount) => clawbackSellerEarnings(sellerId, amount),
    }));
    // Legacy returns approved before label-cost recovery existed: charge now so
    // the seller-fault labels are not a permanent platform loss.
    await runReturnStep(txn, 'postageChargedAt', async () => {
      if (responsibility === 'buyer' || returnRequest.postageChargedToSeller > 0) return;
      const outboundPostage = Math.max(0,
        (Number(txn.shipping?.labelCost) || 0) - (Number(txn.paymentBreakdown?.sellerPostageSubsidy) || 0));
      const postage = Math.round((returnLabelCost + outboundPostage) * 100) / 100;
      if (postage <= 0) return;
      await chargeSellerPostage(txn.seller, postage);
      // Mirror only, and non-fatal: a failed mirror would release the step
      // claim, and the retry would charge the seller's postage a second time.
      await Return.updateOne({ _id: returnRequest._id }, { $set: { postageChargedToSeller: postage } })
        .catch((mirrorErr) => console.error('Return postage mirror failed:', mirrorErr.message));
      returnRequest.postageChargedToSeller = postage;
    });
    await User.updateOne(
      { _id: txn.seller },
      {
        $push: {
          notifications: {
            $each: [{ type: 'sale', listing: txn.listing, transaction: txn._id, message: `Return received and confirmed. ${buyerRefund} ${txn.currency || 'USD'} refunded to buyer.` }],
            $position: 0,
          },
        },
      },
    ).catch((sellerErr) => console.error('Notify seller of return:', sellerErr.message));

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
      // Keep the payout record's identity: replacing the whole subdocument
      // dropped `transactionId` (the provider refund reference) and the payout
      // amount, so a later reconciliation could no longer match the refund to
      // the payout it reverses.
      txn.payout = { ...(txn.payout || {}), status: 'refunded', processedAt: new Date() };
      await txn.save();
      await markReturnSettlementComplete(txn._id);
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
