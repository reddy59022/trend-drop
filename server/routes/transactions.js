const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const Transaction = require('../models/Transaction');
const Listing = require('../models/Listing');
const User = require('../models/User');
const Offer = require('../models/Offer');
const { createOrderForTransaction } = require('../utils/orderFromTransaction');
const { auth } = require('../middleware/auth');
const { isValidObjectId } = require('../utils/validators');
const { formatMoney } = require('../utils/money');
const { refundLabelOrQueue } = require('../services/labelRefunds');
const { calculatePaymentBreakdown, authorizePaymentIntent, findPaymentIntent, verifyIntentBinding, verifyIntentAmount, releaseAuthorization, issueRefund } = require('../config/payments');
const { toUsdCents, getCurrencyByCountry } = require('../config/currencies');
const {
  createShippingLabel,
  shippingLabelPayload,
} = require('../services/easypostService');
const { boostConfig } = require('../config/boost');
const { createPurchaseRollback } = require('../utils/purchaseRollback');
const { saleNotification } = require('../utils/saleNotification');
const { requirePostageFunded } = require('../utils/postageFunding');
const {
  buildShippingGroups,
  applyGroupShipping,
  quoteShippingGroup,
} = require('../utils/shippingGroups');
// Viewer-aware transaction shaping: sellers get the canonical, self-closing
// earnings column; buyers never receive the seller's boost fee.
const { sanitizeTransactionForViewer, sanitizeTransactionsForViewer } = require('../utils/transactionView');

// TDD-B1: legacy transaction endpoints must verify a real authorized payment
// before creating any money state (parity with /api/cart/checkout gate).
// `context.listingIds` binds the intent to the items it was authorized for.
// Returns { ok:true, pi } or sends 400 and returns { ok:false }.
async function gateLegacyPayment(req, res, context = {}) {
  const { paymentIntentId } = req.body || {};
  if (!paymentIntentId) {
    res.status(400).json({ message: 'A confirmed paymentIntentId is required for purchase.' });
    return { ok: false };
  }
  let pi;
  try {
    pi = await findPaymentIntent(paymentIntentId);
  } catch (e) {
    res.status(400).json({ message: 'Payment intent could not be verified' });
    return { ok: false };
  }
  if (!pi || !['requires_capture', 'succeeded'].includes(pi.status)) {
    res.status(400).json({ message: `Payment not authorized. Status: ${pi?.status || 'unknown'}` });
    return { ok: false };
  }
  // TDD-B1: the intent must have been authorized for THIS buyer and THESE
  // items — otherwise a $5 authorization could be redeemed for a $500 item,
  // or another account could spend an intent it never authorized.
  const binding = verifyIntentBinding(pi, {
    buyerId: req.user ? req.user._id : undefined, // guests have no identity to compare
    listingIds: context.listingIds,
    // A guest intent is bound to the email it was authorized for.
    buyerEmail: req.body?.buyerEmail,
  });
  if (!binding.ok) {
    res.status(400).json({ message: binding.reason });
    return { ok: false };
  }
  // TDD-B1: a single authorized intent must fund exactly ONE purchase. Without
  // this, the same authorized id could be replayed against every listing the
  // buyer wants for free (the legacy paths create no Payout to deduplicate on).
  const alreadyUsed = await Transaction.findOne({
    'paymentBreakdown.paymentIntentId': pi.id,
  }).select('_id');
  if (alreadyUsed) {
    res.status(400).json({ message: 'This payment has already been used for another purchase.' });
    return { ok: false };
  }
  return { ok: true, pi };
}

// TDD-B4: accepted offers expire 24h after acceptance (acceptedUntil).
// Returns { offer, finalPrice } or sends 400 { ok:false }.
async function resolveAcceptedOfferForPurchase(listingId, buyerId, res) {
  const offer = await Offer.findOne({ listing: listingId, buyer: buyerId, status: 'accepted' });
  if (!offer) return { offer: null, finalPrice: null };
  if (offer.acceptedUntil && new Date(offer.acceptedUntil).getTime() < Date.now()) {
    offer.status = 'expired';
    try { await offer.save(); } catch (e) {}
    res.status(400).json({ message: 'Accepted offer has expired. Please make a new offer.' });
    return { ok: false };
  }
  // acceptedPrice is authoritative (set at accept time); fall back for legacy docs.
  const finalPrice = offer.acceptedPrice ?? offer.counterAmount ?? offer.amount;
  return { offer, finalPrice };
}

// Flat per-sale boost fee: price × tier.feePercent / 100
// Charged ONLY upon successful sale (never upfront)
const BOOST_FEE_TIERS = boostConfig.tiers;
const getBoostFee = (listing, salePrice = 0) => {
  if (!listing?.boost?.active) return 0;
  const tier = BOOST_FEE_TIERS[listing.boost.tier] || BOOST_FEE_TIERS.standard;
  return Math.round(salePrice * (tier.feePercent / 100) * 100) / 100;
};

// ITEM-LEVEL BOOST LEDGER: record a boost fee against the listing.
// The fee is deducted from the seller's earnings on THIS sale only,
// never subsidized from other earnings. Atomic so we never lose money.
// It is reversed only by the cancel/return lifecycle (see orderLifecycle).
const recordBoostFeeOwed = async (listingId, boostFee, saleQuantity = 1) => {
  if (!boostFee || boostFee <= 0) return null;
  const totalFee = Math.round(boostFee * saleQuantity * 100) / 100;
  return Listing.findByIdAndUpdate(
    listingId,
    { $inc: { 'boost.feeLedger.owed': totalFee } },
    { new: true }
  );
};

// POST /api/transactions/batch - Create payment intent for multi-seller checkout
// NOTE: Transactions are NOT created here. Payment is authorized first.
// Actual transaction creation happens in POST /api/payments/confirm-batch
// This endpoint only validates items and authorizes the payment.
router.post('/batch', auth, async (req, res) => {
  try {
    const { items, shippingAddress, buyerCountry } = req.body;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'No items provided' });
    }

    let totalAmount = 0;
    const breakdowns = [];
    const itemData = [];

    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return res.status(400).json({ message: 'Each item must be an object with a valid quantity' });
      }
      if (!isValidObjectId(item.listingId)) {
        return res.status(400).json({ message: 'Invalid listingId' });
      }
      // Keep legacy clients that omit quantity working, but reject malformed
      // values before they can produce a negative or non-finite authorization.
      const quantity = item.quantity === undefined ? 1 : item.quantity;
      if (typeof quantity !== 'number' || !Number.isFinite(quantity)
        || !Number.isInteger(quantity) || quantity < 1) {
        return res.status(400).json({ message: 'quantity must be a positive integer' });
      }
      const listing = await Listing.findById(item.listingId);
      // Client mistakes are 4xx, not a 500 that echoes the internal message.
      if (!listing) {
        return res.status(404).json({ message: 'Listing not found' });
      }
      // Parity with every other money path: a seller must not buy their own item.
      if (String(listing.seller) === String(req.user._id)) {
        return res.status(400).json({ message: 'Cannot purchase your own listing' });
      }
      if (listing.status !== 'active' || !listing.available || listing.sold || listing.quantity < quantity) {
        return res.status(400).json({ message: `Item "${listing.title}" is no longer available` });
      }

      const seller = await User.findById(listing.seller);
      const sellerCountry = seller?.country || listing.shipsFrom || 'US';
      const toCountry = buyerCountry || req.user.country || 'US';
      const weightKg = listing.weight || 0.5;

      // One label covers the whole quantity, so shipping is charged once on
      // the combined weight; item and buyer protection scale with quantity.
      const combinedWeight = Math.round(weightKg * quantity * 1000) / 1000;
      const breakdown = calculatePaymentBreakdown(
        listing.price, sellerCountry, toCountry, combinedWeight, 1,
        { freeShipping: !!listing.shipping?.freeShipping },
      );
      const itemSubtotal = Math.round(listing.price * quantity * 100) / 100;
      const protectionTotal = Math.round(breakdown.buyer.buyerProtectionFee * quantity * 100) / 100;
      breakdowns.push(breakdown);
      itemData.push({
        listing, seller, sellerCountry, toCountry, quantity, combinedWeight,
        itemSubtotal, protectionTotal, breakdown,
        currency: listing.currency || 'USD',
      });
    }

    // ONE PARCEL PER SELLER + ORIGIN (parity with /payments/create-intent and
    // confirm-batch): quote the combined weight once and put the single charge
    // on the group's lead line. Quoting every listing line bought two carrier
    // charges for one shipment.
    const shippingGroups = buildShippingGroups(itemData.map((d) => ({
      sellerId: d.seller?._id || d.listing.seller,
      shipFrom: d.listing.shipsFrom || d.sellerCountry,
      toCountry: d.toCountry,
      currency: d.currency,
      weightKg: d.combinedWeight,
      itemSubtotal: d.itemSubtotal,
      unitPrice: d.listing.price,
      freeShipping: !!d.listing.shipping?.freeShipping,
      ref: d,
    })));
    for (const group of shippingGroups) {
      applyGroupShipping(group, quoteShippingGroup(group));
    }

    // CURRENCY (parity with create-intent): the card is charged in USD, so
    // authorize the USD value of every line in integer cents. Summing the face
    // values of EUR/GBP/MXN/JPY lines held the wrong amount of money — 8% short
    // on euros (every confirm then failed the amount gate) and up to 1300x
    // over on yen.
    const chargeCents = itemData.reduce(
      (sum, d) => sum + toUsdCents(d.totalPaidTotal, d.currency),
      0,
    );
    totalAmount = chargeCents / 100;

    // Phase 1: Authorize payment FIRST (no money moves, just hold)
    const paymentIntent = await authorizePaymentIntent(
      totalAmount,
      'USD',
      {
        itemIds: items.map(i => i.listingId).join(','),
        buyerId: req.user._id.toString(),
        // Same per-attempt nonce as /payments/create-intent: Stripe replays a
        // canceled intent for an idempotency key, which made a retry after a
        // failed checkout unusable.
        attemptNonce: crypto.randomUUID(),
      }
    );

    res.json({
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      totalAmount,
      // The authorization (and therefore the receipt) is in USD.
      currency: 'USD',
      items: items.map((item, i) => ({
        listingId: item.listingId,
        breakdown: breakdowns[i],
        totalPaid: itemData[i]?.totalPaidTotal,
        currency: itemData[i]?.currency || 'USD',
      })),
      shippingGroups: shippingGroups.map((group) => ({
        key: group.key,
        shippingCost: group.shippingCost || 0,
        currency: group.lines[0]?.currency || 'USD',
      })),
    });
  } catch (error) {
    console.error('Batch transaction error:', error);
    res.status(500).json({ message: error.message || 'Server error' });
  }
});

// POST /api/transactions - Create transaction (purchase) with full payment breakdown
  // POST /api/transactions/guest - Allow guest checkout without authentication
router.post('/guest', async (req, res) => {
  // Declared outside try so the catch can compensate a partially-built purchase.
  let rollback;
  try {
    const { listingId, buyerEmail, buyerName, buyerPhone, shippingAddress, buyerCountry } = req.body;

    // Validate required fields
    if (!listingId || !buyerEmail || !buyerName || !shippingAddress) {
      return res.status(400).json({ message: 'Missing required fields: listingId, buyerEmail, buyerName, shippingAddress' });
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(buyerEmail)) {
      return res.status(400).json({ message: 'Invalid email format' });
    }

    // Validate shipping address
    if (!shippingAddress.fullName || !(shippingAddress.street1 || shippingAddress.street) || !shippingAddress.city ||
        !shippingAddress.state || !shippingAddress.postalCode || !shippingAddress.country) {
      return res.status(400).json({ message: 'Complete shipping address is required' });
    }

    // Hostile-input guard: this endpoint is unauthenticated, so a truthy but
    // uncastable listingId (123, {}, "abc") used to reach findById() and throw
    // a CastError -> 500. Validate before querying (parity with the
    // authenticated purchase path).
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listingId' });
    }

    const listing = await Listing.findById(listingId);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // Self-dealing guard (parity with authenticated purchase gates): the
    // seller must not buy their own listing. Compare by EMAIL (guest has no
    // user id yet) — the old code compared ObjectId to an email string,
    // which is always false, so the check never fired.
    const sellerDoc = await User.findById(listing.seller).select('email');
    if (sellerDoc && sellerDoc.email && sellerDoc.email.toLowerCase() === String(buyerEmail).toLowerCase()) {
      return res.status(400).json({ message: 'Cannot purchase your own listing' });
    }

    // Draft/deleted listings are not for sale even if a stale document still
    // has available:true. Guest checkout previously ignored status entirely,
    // so knowing a listing id was enough to buy an unpublished item.
    if (listing.status !== 'active' || !listing.available || listing.sold) {
      return res.status(400).json({ message: 'Listing is no longer available' });
    }
    if (listing.quantity <= 0) {
      return res.status(400).json({ message: 'Out of stock' });
    }

    // TDD-B1: guest checkout must also present a verified authorized payment
    // (validated before any inventory/seller-state mutation).
    const gate = await gateLegacyPayment(req, res, { listingIds: [listingId] });
    if (!gate.ok) return;
    rollback = createPurchaseRollback();
    rollback.track.setIntent(gate.pi.id);

    // Create or find guest user
    let guestUser = await User.findOne({ email: buyerEmail.toLowerCase() });
    if (!guestUser) {
      // A guest's account is created in the money of the country they ship to,
      // not USD: an Italian guest was given a USD ledger and wallet for a euro
      // purchase, so their receipts and future credit never matched the market.
      const guestCountry = shippingAddress.country || buyerCountry || 'US';
      const guestCurrency = getCurrencyByCountry(guestCountry)?.code || 'USD';
      guestUser = await User.create({
        name: buyerName,
        email: buyerEmail.toLowerCase(),
        password: null,
        emailVerified: true,
        authProvider: 'guest',
        country: guestCountry,
        currency: guestCurrency,
        shippingAddress: {
          fullName: buyerName,
          street1: shippingAddress.street1 || shippingAddress.street,
          street2: shippingAddress.street2 || '',
          city: shippingAddress.city,
          state: shippingAddress.state,
          postalCode: shippingAddress.postalCode,
          country: shippingAddress.country,
          phone: buyerPhone || shippingAddress.phone || '',
        },
        balance: { available: 0, pending: 0, totalEarned: 0, totalPaidOut: 0, currency: guestCurrency },
        stats: { totalSales: 0, totalPurchases: 0, strikes: 0 },
      });
    }

    const seller = await User.findById(listing.seller);
    const sellerCountry = seller?.country || listing.shipsFrom || 'US';
    const buyerShipCountry = shippingAddress.country || buyerCountry || 'US';
    const weightKg = listing.weight || 0.5;

    const breakdown = calculatePaymentBreakdown(
      listing.price, sellerCountry, buyerShipCountry, weightKg, 1,
      { freeShipping: !!listing.shipping?.freeShipping },
    );
    // AMOUNT PARITY (round 25): the authorized intent must cover exactly what
    // this order charges — a cheap authorization must never fulfil this
    // listing if its price rose after authorization. Delegated to the shared
    // helper so the real-amount-only rule stays consistent across every money
    // path (see verifyIntentAmount in config/payments.js).
    const amountCheck = verifyIntentAmount(gate.pi, toUsdCents(breakdown.buyer.totalPaid, listing.currency || 'USD'));
    if (!amountCheck.ok) {
      return res.status(400).json({ message: amountCheck.reason });
    }
    // Boost fee: flat % of sale price, charged only upon successful sale
    const boostFee = getBoostFee(listing, listing.price);

    const sellerAddress = seller?.shippingAddress ? {
      fullName: seller.shippingAddress.fullName || seller.name,
      street1: seller.shippingAddress.street1 || seller.shippingAddress.street,
      street2: seller.shippingAddress.street2,
      city: seller.shippingAddress.city,
      state: seller.shippingAddress.state,
      postalCode: seller.shippingAddress.postalCode || seller.shippingAddress.zip,
      country: seller.shippingAddress.country || sellerCountry,
    } : { fullName: seller?.name, country: sellerCountry };

    // Platform postage before any order state. A guest has already authorized
    // the card through the payment gate; if EasyPost cannot buy the label the
    // stream is released/refunded and no transaction is created.
    let label;
    try {
      label = await createShippingLabel({
        fromAddress: sellerAddress,
        toAddress: { fullName: shippingAddress.fullName, ...shippingAddress },
        weightKg,
        reference: `guest:${gate.pi.id}:${listing._id}`,
        declaredValue: listing.price,
      });
    } catch (labelError) {
      console.error('Guest shipping label failed:', labelError.code || 'unknown', labelError.status || '', labelError.message);
      if (labelError.shipmentId && !labelError.labelRefunded) {
        await refundLabelOrQueue(labelError.shipmentId, { reason: 'guest_incomplete_label' });
      }
      try {
        if (gate.pi.status === 'succeeded') await issueRefund(gate.pi.id);
        else await releaseAuthorization(gate.pi.id);
      } catch (e) { console.error('Guest payment release failed:', e.message); }
      return res.status(502).json({
        code: labelError.code || 'SHIPPING_LABEL_FAILED',
        message: 'Shipping label could not be created. Your payment was not captured.',
        retryable: labelError.retryable !== false,
      });
    }

    let postageFunding;
    try {
      postageFunding = requirePostageFunded({
        labelCost: label.cost || 0,
        buyerShipping: breakdown.buyer.shippingCost,
        sellerEarnings: Math.max(0, Math.round((breakdown.seller.sellerEarnings - boostFee) * 100) / 100),
      });
    } catch (fundingError) {
      console.error('Guest postage funding failed:', fundingError.code || fundingError.message);
      await refundLabelOrQueue(label.shipmentId, { reason: 'guest_funding_gate' });
      try {
        if (gate.pi.status === 'succeeded') await issueRefund(gate.pi.id);
        else await releaseAuthorization(gate.pi.id);
      } catch (e) { console.error('Guest payment release failed:', e.message); }
      return res.status(fundingError.status || 502).json({
        code: fundingError.code || 'SHIPPING_BUDGET_INSUFFICIENT',
        message: 'Shipping for this order could not be funded. Your payment was not captured.',
        retryable: false,
      });
    }
    const sellerCredit = postageFunding.sellerEarningsAfterPostage;
    rollback.track.addLabel(label.shipmentId);

    const transaction = await Transaction.create({
      listing: listingId,
      buyer: guestUser._id,
      seller: listing.seller,
      itemPrice: listing.price,
      currency: listing.currency || 'USD',
      paymentBreakdown: {
        subtotal: breakdown.buyer.itemPrice,
        shippingCost: breakdown.buyer.shippingCost,
        buyerProtectionFee: breakdown.buyer.buyerProtectionFee,
        buyerProtectionPercent: breakdown.buyer.buyerProtectionPercent,
        tax: 0,
        totalPaid: breakdown.buyer.totalPaid,
        platformFee: breakdown.seller.platformFee,
        platformFeePercent: breakdown.seller.platformFeePercent,
        shippingPayout: 0,
        labelCost: postageFunding.labelCost,
        sellerPostageSubsidy: postageFunding.sellerSubsidy,
        sellerEarnings: sellerCredit,
        sellerCredit,
        boostFee,
        boostTier: listing.boost?.tier || '',
        // TDD-B1: record the funding intent so a single authorization can
        // never be replayed for a second purchase (and so confirm-batch
        // dedupe sees guest purchases).
        paymentIntentId: gate.pi.id,
      },
      shippingAddress: {
        fullName: shippingAddress.fullName,
        street1: shippingAddress.street1 || shippingAddress.street,
        street2: shippingAddress.street2 || '',
        city: shippingAddress.city,
        state: shippingAddress.state,
        postalCode: shippingAddress.postalCode,
        country: buyerShipCountry,
        phone: buyerPhone || shippingAddress.phone || '',
      },
      sellerAddress,
      shipping: { ...shippingLabelPayload(label), weight: weightKg },
      payout: { status: 'pending', transactionId: gate.pi.id },
      autoTracking: {
        enabled: true,
        lastChecked: new Date(),
        nextCheck: new Date(Date.now() + 24 * 60 * 60 * 1000),
        attempts: 0,
      },
      status: 'paid',
    });
    rollback.track.addTransaction(transaction._id, gate.pi.id);

    // Atomic inventory update
    const inventoryClaim = await Listing.findOneAndUpdate(
      { _id: listingId, quantity: { $gte: 1 }, sold: { $ne: true } },
      [
        {
          $set: {
            quantity: { $subtract: [{ $ifNull: ['$quantity', 0] }, 1] },
            quantitySold: { $add: [{ $ifNull: ['$quantitySold', 0] }, 1] },
          },
        },
        {
          $set: {
            available: { $gt: ['$quantity', 0] },
            sold: { $eq: ['$quantity', 0] },
          },
        },
      ],
      { new: true }
    );
    if (!inventoryClaim) {
      // The payment was authorized and a transaction document was staged, but
      // another buyer claimed the last unit before this atomic update. Remove
      // the orphan and release the authorization; never report a successful
      // purchase or credit the seller without inventory.
      await rollback.run();
      return res.status(409).json({ message: 'Listing sold out while completing checkout' });
    }
    rollback.track.addInventory(listingId, 1);

    // Item-level boost fee ledger (this listing only)
    await recordBoostFeeOwed(listing._id, boostFee, 1);
    rollback.track.addBoostFee(listing._id, boostFee);

    // Update seller pending balance (earnings + the shipping label
    // reimbursement the buyer paid — round-4 shipping pass-through)
    await User.findByIdAndUpdate(listing.seller, {
      $inc: { 'balance.pending': sellerCredit }
    });
    rollback.track.addSellerCredit(listing.seller, sellerCredit);

    // A guest purchase is a real sale: it needs the same consolidated order as
    // an authenticated one, or the seller has money and nothing to ship from
    // (the Orders flow ships a shipment on an order, not a bare transaction).
    await createOrderForTransaction({
      transaction,
      listing,
      buyerId: guestUser._id,
      buyerName: guestUser.name,
      buyerCountry: guestUser.country || buyerShipCountry || 'US',
      shippingAddress: transaction.shippingAddress,
    });

    res.status(201).json({
      // Guest checkout: no authenticated viewer, so this is a buyer-shaped
      // payload (the seller's boost fee is never serialised to a buyer).
      ...sanitizeTransactionForViewer(transaction, null),
      buyer: {
        _id: guestUser._id,
        name: guestUser.name,
        email: guestUser.email,
        authProvider: guestUser.authProvider,
      },
    });
  } catch (error) {
    console.error('Guest transaction error:', error);
    // Nothing may survive a failed guest purchase: a captured guest payment
    // must be refunded, the label refunded, stock restored and the seller
    // credit/boost reversal applied.
    if (rollback) await rollback.run();
    res.status(500).json({ message: error.message || 'Server error' });
  }
});

router.post('/', auth, async (req, res) => {
    // Declared outside try so the catch can compensate a partially-built
    // purchase (the tracker is populated once the payment gate passes).
    const rollback = createPurchaseRollback();
    try {
      const { listingId, buyerCountry } = req.body;
      // Buyers may rely on the address saved on their account; an explicit
      // checkout address still wins. Incomplete addresses fail closed when the
      // platform label is purchased, before any money moves.
      const shippingAddress = req.body.shippingAddress || req.user.shippingAddress || {};

      // Hostile-input guard: a truthy-but-uncastable id (123, {}, "abc") used to
      // reach findById() and throw a CastError -> 500.
      if (!isValidObjectId(listingId)) {
        return res.status(400).json({ message: 'Invalid listingId' });
      }

      const listing = await Listing.findById(listingId);
      if (!listing) {
        return res.status(404).json({ message: 'Listing not found' });
      }

      if (listing.seller.toString() === req.user._id.toString()) {
        return res.status(400).json({ message: 'Cannot purchase your own listing' });
      }

      if (listing.status !== 'active' || !listing.available || listing.sold) {
        return res.status(400).json({ message: 'Listing is no longer available' });
      }
      if (listing.quantity <= 0) {
        return res.status(400).json({ message: 'Out of stock' });
      }

      // TDD-B4: accepted offer price = acceptedPrice (authoritative); expired offers rejected.
      // Also link the offer to the transaction for tracking.
      const resolved = await resolveAcceptedOfferForPurchase(listingId, req.user._id, res);
      if (resolved.ok === false) return;
      const existingOffer = resolved.offer;
      const finalPrice = existingOffer ? resolved.finalPrice : listing.price;
      const isNegotiated = !!existingOffer;
      const negotiatedPrice = isNegotiated ? resolved.finalPrice : null;

      // TDD-B1: verify authorized payment BEFORE any money/inventory state.
      const gate = await gateLegacyPayment(req, res, { listingIds: [listingId] });
      if (!gate.ok) return;

      // Compensating-transaction tracker: everything this purchase creates is
      // recorded so a failure at ANY later step can be undone completely.
      rollback.track.setIntent(gate.pi.id);

      // Get seller info for country
      const seller = await User.findById(listing.seller);
      const sellerCountry = seller?.country || listing.shipsFrom || 'US';
      const buyerShipCountry = shippingAddress?.country || buyerCountry || 'US';

      // Calculate weight
      const weightKg = listing.weight || 0.5;

      // Use the same calculation engine as the payment flow for consistency
      const breakdown = calculatePaymentBreakdown(
        finalPrice, sellerCountry, buyerShipCountry, weightKg, 1,
        { freeShipping: !!listing.shipping?.freeShipping },
      );

      // AMOUNT PARITY (round 25): the authorized intent must cover exactly
      // what this order charges (guards price changes between authorize and
      // confirm, and cheap-intent-for-expensive-item swaps). Shared helper —
      // see verifyIntentAmount in config/payments.js.
      const amountCheck = verifyIntentAmount(gate.pi, toUsdCents(breakdown.buyer.totalPaid, listing.currency || 'USD'));
      if (!amountCheck.ok) {
        return res.status(400).json({ message: amountCheck.reason });
      }

    // Boost fee: only deducted if item is boosted AND sale completes
    const boostFee = getBoostFee(listing, finalPrice);

    // Get seller's address
    const sellerAddress = seller?.shippingAddress ? {
      fullName: seller.shippingAddress.fullName || seller.name,
      street1: seller.shippingAddress.street1 || seller.shippingAddress.street,
      street2: seller.shippingAddress.street2,
      city: seller.shippingAddress.city,
      state: seller.shippingAddress.state,
      postalCode: seller.shippingAddress.postalCode || seller.shippingAddress.zip,
      country: seller.shippingAddress.country || sellerCountry,
    } : { fullName: seller?.name, country: sellerCountry };

      // Buy platform postage while the card is only authorized. Failure aborts
      // the order and releases the hold before any transaction exists.
      let label;
      try {
        label = await createShippingLabel({
          fromAddress: sellerAddress,
          toAddress: { fullName: shippingAddress?.fullName || req.user.name, ...shippingAddress },
          weightKg,
          reference: `buy:${gate.pi.id}:${listing._id}`,
          declaredValue: finalPrice,
        });
      } catch (labelError) {
        console.error('Shipping label failed:', labelError.code || 'unknown', labelError.status || '', labelError.message);
        if (labelError.shipmentId && !labelError.labelRefunded) {
          await refundLabelOrQueue(labelError.shipmentId, { reason: 'purchase_incomplete_label' });
        }
        try {
          if (gate.pi.status === 'succeeded') await issueRefund(gate.pi.id);
          else await releaseAuthorization(gate.pi.id);
        } catch (e) { console.error('Payment release after label failure failed:', e.message); }
        return res.status(502).json({
          code: labelError.code || 'SHIPPING_LABEL_FAILED',
          message: 'Shipping label could not be created. Your payment was not captured.',
          retryable: labelError.retryable !== false,
        });
      }
      rollback.track.addLabel(label.shipmentId);

      const postageFunding = requirePostageFunded({
        labelCost: label.cost || 0,
        buyerShipping: breakdown.buyer.shippingCost,
        sellerEarnings: Math.max(0, Math.round((breakdown.seller.sellerEarnings - boostFee) * 100) / 100),
      });
      const sellerCredit = postageFunding.sellerEarningsAfterPostage;

      const transaction = await Transaction.create({
        listing: listingId,
        buyer: req.user._id,
        seller: listing.seller,
        itemPrice: finalPrice,
      currency: listing.currency || 'USD',
      paymentBreakdown: {
        subtotal: breakdown.buyer.itemPrice,
        shippingCost: breakdown.buyer.shippingCost,
        buyerProtectionFee: breakdown.buyer.buyerProtectionFee,
        buyerProtectionPercent: breakdown.buyer.buyerProtectionPercent,
        tax: 0,
        totalPaid: breakdown.buyer.totalPaid,
        platformFee: breakdown.seller.platformFee,
        platformFeePercent: breakdown.seller.platformFeePercent,
        shippingPayout: 0,
        labelCost: postageFunding.labelCost,
        sellerPostageSubsidy: postageFunding.sellerSubsidy,
        sellerEarnings: sellerCredit,
        sellerCredit,
        boostFee,
        boostTier: listing.boost?.tier || '',
        paymentIntentId: gate.pi.id,
      },
      shippingAddress: {
        fullName: shippingAddress?.fullName || req.user.name,
        street1: shippingAddress?.street1 || shippingAddress?.street,
        street2: shippingAddress?.street2,
        city: shippingAddress?.city,
        state: shippingAddress?.state,
        postalCode: shippingAddress?.postalCode,
        country: buyerShipCountry,
        phone: shippingAddress?.phone,
      },
      offer: isNegotiated ? existingOffer._id : null,
      negotiatedPrice,
      isNegotiated,
      sellerAddress,
      shipping: { ...shippingLabelPayload(label), weight: weightKg },
      payout: {
        status: 'pending',
      },
      autoTracking: {
        enabled: true,
        lastChecked: new Date(),
        nextCheck: new Date(Date.now() + 24 * 60 * 60 * 1000),
        attempts: 0,
      },
      status: 'paid',
    });
    rollback.track.addTransaction(transaction._id, gate.pi.id);

    // BUG 2: Atomic inventory update with oversell protection.
    // sold/available are DERIVED from the decremented stock inside the same
    // update (like the guest path): deciding `wasLastOne` from the pre-update
    // document left a sold-out listing quantity 0 with sold:false,
    // available:true whenever a concurrent buyer took the other unit.
    const inventoryUpdate = await Listing.findOneAndUpdate(
      {
        _id: listingId,
        quantity: { $gt: 0 },
      },
      [
        {
          $set: {
            quantity: { $subtract: [{ $ifNull: ['$quantity', 0] }, 1] },
            quantitySold: { $add: [{ $ifNull: ['$quantitySold', 0] }, 1] },
          },
        },
        {
          $set: {
            available: { $gt: ['$quantity', 0] },
            sold: { $eq: ['$quantity', 0] },
          },
        },
      ],
      { new: true }
    );

    // If null, someone else bought the last one concurrently
    if (!inventoryUpdate) {
      await rollback.run();
      return res.status(400).json({ message: 'Sorry, this item just went out of stock' });
    }
    rollback.track.addInventory(listingId, 1);

    // CONSUME THE NEGOTIATED DEAL, atomically with the sale. Leaving the offer
    // 'accepted' let the same agreed price fund unit after unit (and every new
    // create-intent resolved it again). The conditional update means exactly
    // one purchase can spend it, and a rollback hands it back.
    if (isNegotiated && existingOffer?._id) {
      const claimedOffer = await Offer.findOneAndUpdate(
        { _id: existingOffer._id, status: 'accepted' },
        { $set: { status: 'completed', transaction: transaction._id } },
        { new: true },
      );
      if (!claimedOffer) {
        await rollback.run();
        return res.status(409).json({ message: 'This offer has already been used for another purchase' });
      }
      rollback.track.restoreOffer(existingOffer._id, 'accepted', transaction._id);
    }

    // Item-level boost fee ledger (this listing only)
    await recordBoostFeeOwed(listing._id, boostFee, 1);
    rollback.track.addBoostFee(listing._id, boostFee);

    // Update seller's pending balance and notification. Postage is platform
    // revenue, and any unfunded label cost was already deducted from this
    // seller credit before the transaction was written.
    const finalSellerEarnings = sellerCredit;
    if (seller) {
      // ATOMIC credit ($inc + prepend): concurrent purchases of the same
      // seller's items used to race on document versioning here — the loser
      // got a spurious 500 (VersionError) and its money had to be rolled
      // back. Atomic updates make simultaneous checkouts safe.
      await User.updateOne(
        { _id: seller._id },
        {
          $inc: { 'balance.pending': finalSellerEarnings },
          $push: {
            notifications: {
              $each: [saleNotification({
                from: req.user._id,
                listing: listing._id,
                transaction: transaction._id,
                message: `Your item "${listing.title}" has been purchased for ${formatMoney(finalPrice, listing.currency)}! You'll earn ${formatMoney(finalSellerEarnings, listing.currency)} after platform fees.`,
              })],
              $position: 0,
            },
          },
        }
      );
      // Only revertible once persisted — a rolled-back purchase leaves the
      // seller with no phantom pending earnings.
      rollback.track.addSellerCredit(seller._id, finalSellerEarnings);
    }

    // CRITICAL FIX: Every purchase MUST create a consolidated Enterprise Order
    // (same shape as confirm-batch) so buyers/sellers can manage, ship,
    // confirm-received, and return items via /api/orders across platforms.
    // Shared with guest checkout so both paths produce the same document, and
    // so the card charge is recorded in USD on both.
    await createOrderForTransaction({
      transaction,
      listing,
      buyerId: req.user._id,
      buyerName: req.user.name,
      buyerCountry: req.user.country || 'US',
      shippingAddress,
    });

    await transaction.populate(['buyer', 'seller', 'listing']);
    res.status(201).json(sanitizeTransactionForViewer(transaction, req.user._id));
  } catch (error) {
    console.error(error);
    // Money-only-upon-success: a purchase that failed part-way through must
    // leave no transaction, no depleted inventory, no seller credit and no
    // live payment hold behind.
    await rollback.run();
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/transactions/offer/:offerId - Create a transaction based on an accepted offer (buyer has accepted seller's counter)
router.post('/offer/:offerId', auth, async (req, res) => {
  // Declared outside try so the catch can compensate a partially-built
  // purchase (the tracker is populated once the payment gate passes).
  const rollback = createPurchaseRollback();
  try {
    const { offerId } = req.params;
    // Hostile-input guard: a malformed id reached findById() and threw a
    // CastError -> 500 (parity with the other purchase paths).
    if (!isValidObjectId(offerId)) {
      return res.status(400).json({ message: 'Invalid offerId' });
    }
    const offer = await Offer.findById(offerId);
    if (!offer) {
      return res.status(404).json({ message: 'Offer not found' });
    }
    // Ensure the caller is the buyer of the offer
    if (offer.buyer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized' });
    }
    // Offer must be in accepted state (meaning buyer has accepted seller's counter)
    if (offer.status !== 'accepted') {
      return res.status(400).json({ message: 'Offer not accepted yet' });
    }
    // TDD-B4: acceptedUntil expiry enforced; acceptedPrice authoritative.
    if (offer.acceptedUntil && new Date(offer.acceptedUntil).getTime() < Date.now()) {
      offer.status = 'expired';
      try { await offer.save(); } catch (e) {}
      return res.status(400).json({ message: 'Accepted offer has expired. Please make a new offer.' });
    }
    // Use the agreed price: acceptedPrice authoritative, legacy fallback.
    const finalPrice = offer.acceptedPrice ?? offer.counterAmount ?? offer.amount;

    const listing = await Listing.findById(offer.listing);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    if (listing.status !== 'active' || !listing.available || listing.sold || (listing.quantity !== undefined && listing.quantity <= 0)) {
      return res.status(400).json({ message: 'Listing not available for purchase' });
    }
    // TDD-B1: verify authorized payment BEFORE any money/inventory state.
    const offerGate = await gateLegacyPayment(req, res, { listingIds: [offer.listing] });
    if (!offerGate.ok) return;

    // Compensating-transaction tracker: everything this purchase creates is
    // recorded so a failure at ANY later step can be undone completely.
    rollback.track.setIntent(offerGate.pi.id);

    const seller = await User.findById(listing.seller);
    const sellerCountry = seller?.country || listing.shipsFrom || 'US';
    const shippingAddress = req.body?.shippingAddress || req.user.shippingAddress || {};
    const buyerCountry = shippingAddress.country || req.user.country || 'US';
    const weightKg = listing.weight || 0.5;
    const { calculatePaymentBreakdown } = require('../config/payments');
    const breakdown = calculatePaymentBreakdown(
      finalPrice, sellerCountry, buyerCountry, weightKg, 1,
      { freeShipping: !!listing.shipping?.freeShipping },
    );
    const shippingCost = breakdown.buyer.shippingCost;
    // AMOUNT PARITY (round 25): the accepted-offer intent must cover exactly
    // the offer price + shipping + protection that this purchase charges.
    // Shared helper — see verifyIntentAmount in config/payments.js.
    const amountCheck = verifyIntentAmount(offerGate.pi, toUsdCents(breakdown.buyer.totalPaid, listing.currency || 'USD'));
    if (!amountCheck.ok) {
      return res.status(400).json({ message: amountCheck.reason });
    }
    // Boost fee: flat % of sale price, charged only upon successful sale
    const boostFee = getBoostFee(listing, finalPrice);

    const sellerAddress = seller?.shippingAddress ? {
      fullName: seller.shippingAddress.fullName || seller.name,
      street1: seller.shippingAddress.street1 || seller.shippingAddress.street,
      street2: seller.shippingAddress.street2,
      city: seller.shippingAddress.city,
      state: seller.shippingAddress.state,
      postalCode: seller.shippingAddress.postalCode || seller.shippingAddress.zip,
      country: seller.shippingAddress.country || sellerCountry,
    } : { fullName: seller?.name, country: sellerCountry };

    let label;
    try {
      label = await createShippingLabel({
        fromAddress: sellerAddress,
        toAddress: { fullName: shippingAddress.fullName || req.user.name, ...shippingAddress },
        weightKg,
        reference: `offer:${offerGate.pi.id}:${listing._id}`,
        declaredValue: finalPrice,
      });
    } catch (labelError) {
      console.error('Offer shipping label failed:', labelError.code || 'unknown', labelError.status || '', labelError.message);
      if (labelError.shipmentId && !labelError.labelRefunded) {
        await refundLabelOrQueue(labelError.shipmentId, { reason: 'offer_incomplete_label' });
      }
      try {
        if (offerGate.pi.status === 'succeeded') await issueRefund(offerGate.pi.id);
        else await releaseAuthorization(offerGate.pi.id);
      } catch (e) { console.error('Payment release after label failure failed:', e.message); }
      return res.status(502).json({
        code: labelError.code || 'SHIPPING_LABEL_FAILED',
        message: 'Shipping label could not be created. Your payment was not captured.',
        retryable: labelError.retryable !== false,
      });
    }
    rollback.track.addLabel(label.shipmentId);

    const postageFunding = requirePostageFunded({
      labelCost: label.cost || 0,
      buyerShipping: breakdown.buyer.shippingCost,
      sellerEarnings: Math.max(0, Math.round((breakdown.seller.sellerEarnings - boostFee) * 100) / 100),
    });
    const sellerCredit = postageFunding.sellerEarningsAfterPostage;

    const transaction = await Transaction.create({
      listing: listing._id,
      buyer: req.user._id,
      seller: listing.seller,
      itemPrice: finalPrice,
      currency: listing.currency || 'USD',
      paymentBreakdown: {
        subtotal: breakdown.buyer.itemPrice,
        shippingCost,
        buyerProtectionFee: breakdown.buyer.buyerProtectionFee,
        buyerProtectionPercent: breakdown.buyer.buyerProtectionPercent,
        tax: 0,
        totalPaid: breakdown.buyer.totalPaid,
        platformFee: breakdown.seller.platformFee,
        platformFeePercent: breakdown.seller.platformFeePercent,
        shippingPayout: 0,
        labelCost: postageFunding.labelCost,
        sellerPostageSubsidy: postageFunding.sellerSubsidy,
        sellerEarnings: sellerCredit,
        sellerCredit,
        boostFee,
        boostTier: listing.boost?.tier || '',
        // TDD-B1: funding intent recorded so it cannot be replayed.
        paymentIntentId: offerGate.pi.id,
      },
      shippingAddress: {
        fullName: shippingAddress.fullName || req.user.name,
        street1: shippingAddress.street1 || shippingAddress.street,
        street2: shippingAddress.street2,
        city: shippingAddress.city,
        state: shippingAddress.state,
        postalCode: shippingAddress.postalCode,
        country: buyerCountry,
        phone: shippingAddress.phone,
      },
      sellerAddress,
      shipping: { ...shippingLabelPayload(label), weight: weightKg },
      offer: offer._id,
      negotiatedPrice: finalPrice,
      isNegotiated: true,
      status: 'paid',
      payout: { status: 'pending', transactionId: offerGate.pi.id },
      autoTracking: { enabled: true, lastChecked: new Date(), nextCheck: new Date(Date.now() + 86400000), attempts: 0 },
    });
    rollback.track
      .addTransaction(transaction._id, offerGate.pi.id)
      // Offer restore is scoped to THIS transaction so a concurrent checkout
      // of the same offer can never have its claim clobbered by our rollback.
      .restoreOffer(offer._id, 'accepted', transaction._id);

    // BUG 2: Atomic inventory update with oversell protection. sold/available
    // are derived from the post-decrement stock (see POST /api/transactions):
    // a stale pre-read used to leave the last unit on sale.
    const inventoryUpdate = await Listing.findOneAndUpdate(
      {
        _id: offer.listing,
        quantity: { $gt: 0 },
      },
      [
        {
          $set: {
            quantity: { $subtract: [{ $ifNull: ['$quantity', 0] }, 1] },
            quantitySold: { $add: [{ $ifNull: ['$quantitySold', 0] }, 1] },
          },
        },
        {
          $set: {
            available: { $gt: ['$quantity', 0] },
            sold: { $eq: ['$quantity', 0] },
          },
        },
      ],
      { new: true }
    );

    if (!inventoryUpdate) {
      await rollback.run();
      return res.status(400).json({ message: 'Sorry, this item just went out of stock' });
    }
    rollback.track.addInventory(listing._id, 1);

    // Item-level boost fee ledger (this listing only)
    await recordBoostFeeOwed(listing._id, boostFee, 1);
    rollback.track.addBoostFee(listing._id, boostFee);

    // Update seller pending balance and notify — ATOMICALLY, so concurrent
    // purchases of the same seller's items never race on document versioning.
    if (seller) {
      await User.updateOne(
        { _id: seller._id },
        {
          $inc: { 'balance.pending': sellerCredit },
          $push: {
            notifications: {
              $each: [saleNotification({
                from: req.user._id,
                listing: listing._id,
                transaction: transaction._id,
                message: `"${listing.title}" sold via offer for ${formatMoney(finalPrice, listing.currency)}! You'll earn ${formatMoney(sellerCredit, listing.currency)} after platform fees.`,
              })],
              $position: 0,
            },
          },
        }
      );
      // Only revertible once persisted — a rolled-back purchase leaves the
      // seller with no phantom pending earnings.
      rollback.track.addSellerCredit(seller._id, sellerCredit);
    }

    // Notify buyer of purchase (atomic prepend — the same buyer may have
    // several purchases in flight at once)
    await User.updateOne(
      { _id: req.user._id },
      {
        $push: {
          notifications: {
            $each: [saleNotification({
              from: req.user._id,
              listing: listing._id,
              transaction: transaction._id,
              message: `You purchased "${listing.title}" for ${formatMoney(finalPrice, listing.currency)}`,
            })],
            $position: 0,
          },
        },
      }
    );

    // ATOMIC offer claim: only ONE purchase may consume an accepted offer.
    // Two concurrent checkouts of the same offer both used to pass the
    // earlier status check and double-sell the item. The conditional update
    // claims the offer exactly once; the loser rolls back completely.
    const claimedOffer = await Offer.findOneAndUpdate(
      { _id: offer._id, status: 'accepted' },
      { $set: { status: 'completed', transaction: transaction._id } },
      { new: true }
    );
    if (!claimedOffer) {
      await rollback.run();
      return res.status(409).json({ message: 'This offer has already been used for another purchase' });
    }

    res.status(201).json({ transaction: sanitizeTransactionForViewer(transaction, req.user._id), offer: claimedOffer });
  } catch (error) {
    console.error(error);
    // Money-only-upon-success: a failed offer purchase must leave no
    // transaction, no depleted inventory, no seller credit, no live payment
    // hold — and the accepted offer must remain usable.
    await rollback.run();
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/transactions - Get user's transactions (paginated + status filter)
// Query params:
//   type: 'all' | 'bought' | 'sold'  (default: 'all')
//   status: single status or comma-separated list (e.g. 'paid,processing')
//   page: page number (default: 1)
//   limit: items per page (default: 20, max: 100)
//
// The tabs are ROLE filters (all / bought / sold); status is a separate,
// explicit filter. Applying a hidden per-tab status default made delivered,
// completed, refunded, cancelled, disputed and pending orders invisible on the
// Sold and Bought tabs, so no tab filters by status unless the caller asks.
const TRANSACTION_STATUSES = Transaction.schema.path('status').enumValues;

router.get('/', auth, async (req, res) => {
  try {
    const type = String(req.query.type || 'all').toLowerCase();
    const status = req.query.status;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const rawLimit = parseInt(req.query.limit);
    const limit = Math.min(Math.max(1, isNaN(rawLimit) ? 20 : rawLimit), 100);

    // Build base query by role
    let query = {};
    if (type === 'bought') {
      query.buyer = req.user._id;
    } else if (type === 'sold') {
      query.seller = req.user._id;
    } else {
      query.$or = [{ buyer: req.user._id }, { seller: req.user._id }];
    }

    // Build status filter. `status=all` (and any list that contains only
    // values this model does not know) means "every status": an unknown value
    // must never produce an empty page, and the tab must never lose a status
    // the schema gains later.
    if (status !== undefined && String(status).trim() !== '') {
      const requested = [...new Set(
        String(status).split(',').map(s => s.trim()).filter(Boolean),
      )];
      const known = requested.filter(s => TRANSACTION_STATUSES.includes(s));
      if (known.length) {
        query.status = { $in: known };
      }
    }

    // Execute paginated query
    const skip = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
      Transaction.find(query)
        .populate('buyer', 'name avatar country')
        .populate('seller', 'name avatar country')
        .populate('listing', 'title images price currency category brand')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Transaction.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limit);

    res.json({
      // Viewer-aware payload: a seller receives their reconciled earnings
      // column, a buyer never receives the seller's boost fee.
      transactions: sanitizeTransactionsForViewer(transactions, req.user._id),
      pagination: {
        total,
        totalPages,
        currentPage: page,
        limit,
        hasMore: page < totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
        nextPage: page < totalPages ? page + 1 : null,
        prevPage: page > 1 ? page - 1 : null,
      },
    });
  } catch (error) {
    console.error('GET /transactions error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/transactions/:id
router.get('/:id', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid transaction ID' });
    }

    const transaction = await Transaction.findById(req.params.id)
      .populate('buyer', 'name avatar email country')
      .populate('seller', 'name avatar email country')
      .populate('listing', 'title images price description brand size condition currency shipsFrom weight');

    if (!transaction) {
      return res.status(404).json({ message: 'Transaction not found' });
    }

    // A deleted counterparty populates to null: reading `_id` off it used to
    // throw a 500, so the surviving party could never open their own receipt.
    const viewerId = String(req.user._id);
    const buyerId = transaction.buyer?._id ? String(transaction.buyer._id) : null;
    const sellerId = transaction.seller?._id ? String(transaction.seller._id) : null;
    if (buyerId !== viewerId && sellerId !== viewerId) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    res.json(sanitizeTransactionForViewer(transaction, req.user._id));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;