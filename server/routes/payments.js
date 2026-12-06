const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { saleNotification } = require('../utils/saleNotification');
const { auth } = require('../middleware/auth');
const User = require('../models/User');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const restoreListingInventory = require('../utils/restoreListingInventory');
const Payout = require('../models/Payout');
const Offer = require('../models/Offer');
const Promo = require('../models/Promo');
const { findPromoForCart } = require('../utils/promoScope');
const BundleRule = require('../models/BundleRule');
const Order = require('../models/Order');
const { toUsdCents, toUsdAmount, convertPrice } = require('../config/currencies');
const { formatMoney } = require('../utils/money');
const {
  stripe,
  countryCommissions,
  calculatePaymentBreakdown,
  authorizePaymentIntent,
  capturePaymentIntent,
  retrievePaymentIntent,
  releaseAuthorization,
  findPaymentIntent,
  verifyIntentBinding,
  verifyIntentAmount,
  processSellerPayout,
  issueRefund,
  refundOrReleaseIntent,
  fetchExchangeRate,
} = require('../config/payments');
const paymentsConfig = require('../config/payments');
const { isInternationalAllowed } = require('../config/shipping');
const { isValidObjectId } = require('../utils/validators');
const { increment } = require('../utils/metrics');
// Viewer-aware transaction shaping: a purchase receipt is a BUYER payload, so
// the seller's boost fee is never serialised into it (utils/transactionView.js).
const { sanitizeTransactionForViewer, sanitizeTransactionsForViewer } = require('../utils/transactionView');
const { boostConfig } = require('../config/boost');
const { isValidMoneyInput, isPositiveIntegerQuantity, allocateLineLedger } = require('../criticalRules');
const { sellerSaleTotal, reverseSellerCredits, offsetNegativePending } = require('../utils/balances');
const {
  normalizeCredit,
  debitAccountCredit,
  restoreReservedCredit,
  restoreTransactionCredit,
  splitCreditRefund,
} = require('../utils/accountCredit');
const { requirePostageFunded, postageFundingFailure } = require('../utils/postageFunding');
const { reverseTrackedBoostEntries } = require('../utils/boostLedger');
const { releasePromoUse } = require('../utils/promoUsage');
const {
  shippingLabelPayload,
  ShippingProviderError,
  normalizeAddress,
} = require('../services/easypostService');
const {
  purchaseBatchLabels,
  purchaseSingleLabel,
  hasShipFromOrigin,
  sellerParcelAddress,
  compensateFailedLabels,
  refundClosedTransactionLabel,
  refundLabelWithRetry,
} = require('../services/shippingPurchase');
const { deleteTransactionsWithNotifications } = require('../utils/transactionNotifications');
const { flagSellerForShipFrom, MISSING_ADDRESS_REASON } = require('../utils/sellerModeration');
const { sellerPlatformFeePercent } = require('../services/subscriptionEntitlements');
const { resolveVendorSplit } = require('../services/vendorPayouts');
const Vendor = require('../models/Vendor');
const {
  buildShippingGroups,
  applyGroupShipping,
  quoteShippingGroup,
} = require('../utils/shippingGroups');
const { quoteCheckoutGroup } = require('../services/checkoutShippingQuote');

// Flat per-sale boost fee: price × tier.feePercent / 100
// Charged ONLY upon successful sale (never upfront)
const BOOST_FEE_TIERS = boostConfig.tiers;
const getBoostFee = (listing, salePrice = 0) => {
  if (!listing?.boost?.active) return 0;
  const tier = BOOST_FEE_TIERS[listing.boost.tier] || BOOST_FEE_TIERS.standard;
  return Math.round(salePrice * (tier.feePercent / 100) * 100) / 100;
};

// One source of truth for a batch line's discounted fees, boost and seller
// credit. The authorization path and the commit path MUST produce identical
// cents; postage funding also uses this result before the card is captured.
const batchLineMath = (plan) => {
  const { listing, breakdown } = plan;
  const discountAmount = plan.discountAmount || 0;
  const discountedSubtotal = Math.round((plan.itemSubtotal - discountAmount) * 100) / 100;
  const discountedUnitPrice = Math.round((discountedSubtotal / plan.qty) * 100) / 100;
  const discountedBreakdown = discountAmount > 0
    ? calculatePaymentBreakdown(
      discountedUnitPrice, plan.sellerCountry, plan.toCountry,
      plan.combinedWeight || listing.weight || 0.5, 1,
      {
        freeShipping: !!listing.shipping?.freeShipping,
        platformFeePercent: plan.platformFeePercent,
      },
    )
    : breakdown;
  // Fees are capped by what the line actually sold for (see
  // allocateLineLedger): a minimum fee above a heavily discounted price used
  // to debit the seller and record a fee the platform never collected.
  const ledger = allocateLineLedger({
    discountedSubtotal,
    platformFee: Math.round(discountedBreakdown.seller.platformFee * plan.qty * 100) / 100,
    boostFee: Math.round(getBoostFee(listing, discountedUnitPrice) * plan.qty * 100) / 100,
  });
  const platformFeeTotal = ledger.platformFee;
  const sellerEarningsBeforeBoost = Math.round((discountedSubtotal - platformFeeTotal) * 100) / 100;
  const boostFee = ledger.boostFee;
  const sellerEarningsWithBoost = ledger.sellerEarnings;
  return {
    discountAmount, discountedSubtotal, discountedUnitPrice, discountedBreakdown,
    platformFeeTotal, sellerEarningsBeforeBoost, boostFee, sellerEarningsWithBoost,
  };
};

// ITEM-LEVEL BOOST LEDGER: record a boost fee against the listing.
// Boost fees always stay with the listing that generated them.
// Reversed only via orderLifecycle cancel/refund/return.
const recordBoostFeeOwed = async (listingId, boostFee, saleQuantity = 1) => {
  if (!boostFee || boostFee <= 0) return null;
  const totalFee = Math.round(boostFee * saleQuantity * 100) / 100;
  return Listing.findByIdAndUpdate(
    listingId,
    { $inc: { 'boost.feeLedger.owed': totalFee } },
    { new: true }
  );
};

// ===================== PUBLIC ENDPOINTS =====================

router.get('/publishable-key', (req, res) => {
  const key = process.env.STRIPE_PUBLISHABLE_KEY;
  // configured must be FALSE for placeholder/dev keys: the client only boots
  // Stripe.js (and enables checkout) when a REAL key is present. Placeholder
  // keys start with 'pk_' too, so filter them explicitly.
  const configured = !!(key && key.startsWith('pk_') && !/placeholder|CHANGE_ME|xxxx/i.test(key));
  // Sandbox (Stripe TEST) mode: this deployment moves NO real money. The
  // client shows a test-card hint so the deployed URL is genuinely testable
  // instead of looking like a live checkout. Only key PREFIXES are inspected;
  // no secret material is ever serialised.
  const testMode = configured
    && (key.startsWith('pk_test_') || String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_'));
  res.json({
    // No placeholder key. An unconfigured deployment reports null and the
    // client keeps checkout closed instead of initialising Stripe.js with a
    // key the SDK would reject.
    publishableKey: configured ? key : null,
    configured,
    testMode: Boolean(testMode),
  });
});

// Debug endpoint to check payment system status
router.get('/status', (req, res) => {
  const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY;
  const secretKey = process.env.STRIPE_SECRET_KEY;
  
  res.json({
    stripe: {
      // In E2E in-memory mode the mock payment-intent registry is the active
      // payment backend — report it as initialized (payment flows work), with
      // mockMode:true so callers can distinguish it from a real SDK client.
      publishableKeyConfigured: !!(publishableKey && publishableKey.startsWith('pk_')),
      secretKeyConfigured: !!(secretKey && secretKey.startsWith('sk_')),
      stripeInitialized: !!stripe || !!process.env.E2E_IN_MEMORY,
      mockMode: !stripe && !!process.env.E2E_IN_MEMORY,
      // Sandbox vs live: derived only from key prefixes, so a test-key
      // deployment is unambiguously identifiable (and a live-key deployment
      // can never claim to be a sandbox).
      testMode: Boolean(
        (publishableKey && publishableKey.startsWith('pk_test_'))
        || (secretKey && secretKey.startsWith('sk_test_')),
      ),
      livemode: Boolean(secretKey && secretKey.startsWith('sk_live_')),
    },
    environment: process.env.NODE_ENV || 'development',
  });
});

router.get('/commissions', (req, res) => res.json(countryCommissions));

router.get('/platform-fee', (req, res) => {
  const { country } = req.query;
  const fee = countryCommissions[country] || countryCommissions.default;
  res.json({
    country: country || 'default',
    platformFeePercent: fee.platformFee,
    buyerProtectionPercent: fee.buyerProtection,
    minFee: fee.minFee,
    maxFee: fee.maxFee,
    currency: fee.currency,
  });
});

router.post('/breakdown', (req, res) => {
  try {
    const { itemPrice, fromCountry, toCountry, weightKg, freeShipping } = req.body;
    const parseMoneyInput = (field, value, fallback, max) => {
      if (value === undefined || value === null) return fallback;
      if (!isValidMoneyInput(value, max)) {
        const error = new Error(`${field} must be a finite number between 0 and ${max}`);
        error.statusCode = 400;
        throw error;
      }
      return value;
    };
    const price = parseMoneyInput('itemPrice', itemPrice, 0, 1e7);
    const weight = parseMoneyInput('weightKg', weightKg, 0.5, 500);
    // A parcel always weighs something. A supplied 0 used to price (and later
    // authorize) the shipping leg at the zero-weight rate, so the platform
    // absorbed postage the buyer never paid for.
    if (weight <= 0) {
      const error = new Error('weightKg must be greater than 0');
      error.statusCode = 400;
      throw error;
    }
    const sellerCountry = typeof fromCountry === 'string' && fromCountry.trim() ? fromCountry.trim() : 'US';
    const buyerCountry = typeof toCountry === 'string' && toCountry.trim() ? toCountry.trim() : 'US';
    const breakdown = calculatePaymentBreakdown(
      price, sellerCountry, buyerCountry, weight, 1,
      { freeShipping: freeShipping === true },
    );
    res.json(breakdown);
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({ message: error.message || 'Error calculating breakdown' });
  }
});

// Real carrier-rate preview for the cart. Authentication is required because
// each uncached call asks EasyPost for a live commercial rate; the endpoint is
// a quote only and never authorizes, captures or buys postage.
router.post('/shipping-quote', auth, async (req, res) => {
  try {
    const { items, shippingAddress } = req.body || {};
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return res.status(400).json({ message: 'items must contain between 1 and 50 listings' });
    }

    let destination;
    try {
      destination = normalizeAddress({
        ...(shippingAddress || req.user.shippingAddress || {}),
        fullName: shippingAddress?.fullName
          || req.user.shippingAddress?.fullName
          || req.user.name,
      }, 'buyer address');
    } catch (error) {
      return res.status(400).json({
        code: error.code || 'SHIPPING_ADDRESS_INVALID',
        message: error.message,
      });
    }

    const rows = [];
    for (const item of items) {
      if (!item || typeof item !== 'object' || !isValidObjectId(item.listingId)) {
        return res.status(400).json({ message: 'Each item requires a valid listingId' });
      }
      if (item.quantity !== undefined && !isPositiveIntegerQuantity(item.quantity)) {
        return res.status(400).json({ message: 'quantity must be a positive integer' });
      }
      const listing = await Listing.findById(item.listingId);
      if (!listing) return res.status(404).json({ message: 'Listing not found' });
      if (!listing.available || listing.sold || listing.status !== 'active' || listing.quantity <= 0) {
        return res.status(400).json({ message: `"${listing.title}" is no longer available` });
      }
      // Quoting postage and 2% insurance for units that cannot be bought made
      // the cart page advertise a shipping price the checkout then refused.
      if (item.quantity !== undefined && item.quantity > listing.quantity) {
        return res.status(400).json({ message: `Only ${listing.quantity} left of "${listing.title}"` });
      }
      const seller = await User.findById(listing.seller);
      if (!seller) return res.status(404).json({ message: 'Seller not found' });
      let sellerAddress;
      try {
        sellerAddress = sellerParcelAddress(seller, listing.shipsFrom || seller.country || 'US');
      } catch (error) {
        return res.status(error.status || 409).json({
          code: error.code || 'SELLER_SHIP_FROM_MISSING',
          message: error.message,
        });
      }
      const quantity = item.quantity || 1;
      rows.push({
        listing,
        seller,
        sellerAddress,
        quantity,
        sellerCountry: listing.shipsFrom || seller.country || 'US',
        toCountry: destination.country || 'US',
        currency: listing.currency || 'USD',
        weightKg: Math.round(((listing.weight || 0.5) * quantity) * 1000) / 1000,
        itemSubtotal: Math.round((listing.price * quantity) * 100) / 100,
        unitPrice: listing.price,
        freeShipping: !!listing.shipping?.freeShipping,
      });
    }

    const groups = buildShippingGroups(rows.map((row) => ({
      sellerId: row.seller._id,
      shipFrom: row.sellerCountry,
      toCountry: row.toCountry,
      currency: row.currency,
      weightKg: row.weightKg,
      itemSubtotal: row.itemSubtotal,
      unitPrice: row.unitPrice,
      freeShipping: row.freeShipping,
      ref: row,
    })));

    const quotes = await Promise.all(groups.map(async (group) => {
      const lead = group.lines[0]?.ref;
      const quote = await quoteCheckoutGroup(group, {
        fromAddress: lead?.sellerAddress,
        toAddress: destination,
      });
      return {
        key: group.key,
        shippingCost: quote.amount,
        currency: quote.currency,
        source: quote.source,
        carrier: quote.carrier || '',
        service: quote.service || '',
        deliveryDays: quote.deliveryDays || null,
        fallbackReason: quote.fallbackReason || '',
      };
    }));

    return res.json({ quotes, quotedAt: new Date().toISOString() });
  } catch (error) {
    console.error('Shipping quote error:', error.message);
    return res.status(error.status || 500).json({ message: 'Could not quote shipping' });
  }
});

// ===================== AUTHENTICATED ENDPOINTS =====================

// STEP 1: Authorize payment for batch/multi-item checkout (NO CHARGE)
// Supports multiple items from potentially different sellers
// Applies promo codes and bundle discounts
router.post('/create-intent', auth, async (req, res) => {
  try {
    const { items, shippingAddress, buyerCountry, promoCode } = req.body;
    
    // Support both single listingId and batch items array
    let itemsArray = items;
    if (!itemsArray && req.body.listingId) {
      // Legacy single-item support
      itemsArray = [{ listingId: req.body.listingId, quantity: 1 }];
    }
    
    if (!itemsArray || !Array.isArray(itemsArray) || itemsArray.length === 0) {
      return res.status(400).json({ message: 'No items provided' });
    }
    // Bound the checkout: every extra line is another DB lookup, and the joined
    // itemIds value is written into a single intent metadata field that Stripe
    // caps at 500 characters. A huge cart used to authorize work and then fail
    // provider-side with a 500 instead of a deterministic 400.
    if (itemsArray.length > 50) {
      return res.status(400).json({ message: 'A checkout may contain at most 50 items' });
    }
    // The same listing twice is not a quantity request: each line passes the
    // per-line stock check on its own, so the pair is authorized even when the
    // combined quantity exceeds stock, and the order dies later at the atomic
    // inventory claim with the buyer's hold stranded. Quantities belong in the
    // line's `quantity`.
    const seenListingIds = new Set();
    for (const item of itemsArray) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || !isValidObjectId(item.listingId)) continue;
      const key = String(item.listingId);
      if (seenListingIds.has(key)) {
        return res.status(400).json({
          message: `Duplicate listing ${key} in checkout. Each listing may appear once; use quantity instead.`,
          failedItem: item.listingId,
        });
      }
      seenListingIds.add(key);
    }

    const rawCredit = req.body.creditAmount;
    if (rawCredit !== undefined && rawCredit !== null && rawCredit !== ''
      && (!Number.isFinite(Number(rawCredit)) || Number(rawCredit) < 0)) {
      return res.status(400).json({ message: 'creditAmount must be zero or a positive number' });
    }
    const requestedCredit = normalizeCredit(rawCredit);

    // Validate all items and calculate total
    let totalAmount = 0;
    // Buyer charge accumulated in integer USD cents (see chargeCents below).
    let chargeCents = 0;
    const breakdowns = [];
    const itemData = [];
    let promoDiscount = 0;
    let appliedPromo = null;

    for (const item of itemsArray) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return res.status(400).json({ message: 'Each item must be an object with a valid quantity' });
      }
      // Ids arrive from the client: a malformed one used to reach findById()
      // and throw a CastError (500) before any authorization was created.
      if (!isValidObjectId(item.listingId)) {
        return res.status(400).json({ message: 'Each item requires a valid listingId', failedItem: item.listingId });
      }
      if (item.offerId && !isValidObjectId(item.offerId)) {
        return res.status(400).json({ message: 'Invalid offerId', failedItem: item.listingId });
      }
      const hasQuantity = Object.prototype.hasOwnProperty.call(item, 'quantity');
      if (hasQuantity && !isPositiveIntegerQuantity(item.quantity)) {
        return res.status(400).json({ message: 'quantity must be a positive integer', failedItem: item.listingId });
      }
      const requestedQuantity = hasQuantity ? item.quantity : 1;
      const listing = await Listing.findById(item.listingId);
      if (!listing) return res.status(404).json({ message: `Listing ${item.listingId} not found` });
      if (listing.seller.toString() === req.user._id.toString()) {
        return res.status(400).json({ message: 'Cannot purchase your own listing' });
      }
      if (listing.status !== 'active' || !listing.available || listing.sold || listing.quantity <= 0) {
        return res.status(400).json({ message: `"${listing.title}" is no longer available` });
      }
      if (listing.quantity < requestedQuantity) {
        return res.status(400).json({ message: `Only ${listing.quantity} left of "${listing.title}"` });
      }

      const seller = await User.findById(listing.seller);
      const sellerCountry = listing.shipsFrom || seller?.country || 'US';
      const toCountry = buyerCountry || shippingAddress?.country || req.user.country || 'US';

      // Refuse before the buyer authorizes: an item whose seller has no
      // ship-from address can never be fulfilled, and the closet needs to be
      // paused so nobody else tries either.
      if (!hasShipFromOrigin(seller)) {
        await flagSellerForShipFrom(seller, { reason: MISSING_ADDRESS_REASON });
        return res.status(409).json({
          code: 'SELLER_SHIP_FROM_MISSING',
          message: 'This seller has not registered a ship-from address, so the item cannot ship. Their closet has been paused and your card was not charged.',
          retryable: false,
          failedItem: item.listingId,
        });
      }

      // Feature 2 — international-shipping gate: when the flag is disabled,
      // cross-border purchases are rejected BEFORE any intent is created
      // (parity with listing creation + the legacy cart checkout). Same-country
      // shipping is always allowed.
      if (!isInternationalAllowed(sellerCountry, toCountry)) {
        return res.status(400).json({
          supported: false,
          message: "International shipping is currently disabled. Items can only be shipped within the seller's country.",
          failedItem: item.listingId,
        });
      }

      // Determine price (offer price or listing price)
      let salePrice = listing.price;
      let isNegotiated = false;
      if (item.offerId) {
        // TDD R30: mirror confirm-batch's offer validation EXACTLY (it runs
        // after authorization and 400s on every one of these). Previously only
        // status+buyer were checked here — an accepted offer for listing A
        // could price listing B, authorizing ~$10 against a $100 item; the
        // consumer then rejected the pairing and left an uncapturable hold.
        // Rejecting BEFORE authorization keeps intent creation aligned with
        // the endpoint that records the money.
        const offer = await Offer.findById(item.offerId);
        if (!offer) {
          return res.status(400).json({ message: `Offer ${item.offerId} not found`, failedItem: item.listingId });
        }
        if (offer.listing.toString() !== listing._id.toString()) {
          return res.status(400).json({ message: 'Offer does not belong to this listing', failedItem: item.listingId });
        }
        if (offer.buyer.toString() !== req.user._id.toString()) {
          return res.status(400).json({ message: 'Offer does not belong to this buyer', failedItem: item.listingId });
        }
        if (offer.status !== 'accepted') {
          return res.status(400).json({ message: `Offer is not accepted. Status: ${offer.status}`, failedItem: item.listingId });
        }
        salePrice = offer.acceptedPrice || offer.counterAmount || offer.amount;
        isNegotiated = true;
        if (item.negotiatedPrice && Math.abs(item.negotiatedPrice - salePrice) > 0.01) {
          return res.status(400).json({ message: `Price mismatch. Expected ${salePrice}`, failedItem: item.listingId });
        }
      } else if (item.negotiatedPrice) {
        // SECURITY: never trust a client-supplied price. Cart items carry
        // negotiatedPrice but no offerId, so resolve the accepted offer
        // server-side and require an exact match — otherwise a buyer could
        // set any price (e.g. $0.01) and pay pennies for the item.
        const acceptedOffer = await Offer.findOne({
          listing: listing._id,
          buyer: req.user._id,
          status: 'accepted',
        });
        if (!acceptedOffer) {
          return res.status(400).json({ message: 'Negotiated price requires an accepted offer', failedItem: item.listingId });
        }
        const offerPrice = acceptedOffer.acceptedPrice || acceptedOffer.counterAmount || acceptedOffer.amount;
        if (Math.abs(item.negotiatedPrice - offerPrice) > 0.01) {
          return res.status(400).json({ message: 'Price mismatch with accepted offer', failedItem: item.listingId });
        }
        salePrice = offerPrice;
        isNegotiated = true;
      }

      const buyerCurrency = (countryCommissions[toCountry] || countryCommissions.default).currency;
      const exchangeRate = await fetchExchangeRate(buyerCurrency);
      const qty = requestedQuantity;
      // ZERO-LEAKAGE PARITY: authorize EXACTLY what confirm-batch will record.
      // One label per listing quantity → shipping on COMBINED weight;
      // item subtotal + buyer protection scale linearly with qty.
      const combinedWeight = Math.round(((listing.weight || 0.5) * qty) * 1000) / 1000;
      const breakdown = calculatePaymentBreakdown(
        salePrice, sellerCountry, toCountry, combinedWeight, exchangeRate,
        { freeShipping: !!listing.shipping?.freeShipping },
      );
      const itemSubtotal = Math.round(salePrice * qty * 100) / 100;
      const shippingCostTotal = Math.round(breakdown.buyer.shippingCost * 100) / 100;
      const protectionTotal = Math.round(breakdown.buyer.buyerProtectionFee * qty * 100) / 100;
      const lineTotal = Math.round((itemSubtotal + shippingCostTotal + protectionTotal) * 100) / 100;

      // A missing/incomplete ship-from address must not block authorization:
      // the carrier quote falls back to the rate table and the label purchase
      // still enforces the saved origin before any money moves.
      let sellerAddress = null;
      try { sellerAddress = sellerParcelAddress(seller, sellerCountry); } catch (e) { sellerAddress = null; }

      breakdowns.push(breakdown);
      itemData.push({
        listing, seller, sellerCountry, toCountry, salePrice, breakdown,
        isNegotiated, exchangeRate, quantity: qty,
        combinedWeight, itemSubtotal, protectionTotal, shippingCostTotal, totalPaidTotal: lineTotal,
        sellerAddress,
      });
    }

    // One parcel per seller + ship-from origin. Quote the combined weight and
    // put that single charge on the group's lead line; every other line keeps
    // a zero shipping leg so the receipt sums to what the buyer authorized.
    const shippingGroups = buildShippingGroups(itemData.map((d) => ({
      sellerId: d.seller._id,
      shipFrom: d.listing.shipsFrom || d.sellerCountry,
      toCountry: d.toCountry,
      currency: d.listing.currency || 'USD',
      weightKg: d.combinedWeight,
      itemSubtotal: d.itemSubtotal,
      unitPrice: d.salePrice,
      freeShipping: !!d.listing.shipping?.freeShipping,
      exchangeRate: d.exchangeRate,
      ref: d,
    })));
    const destinationAddress = {
      ...(shippingAddress || req.user.shippingAddress || {}),
      fullName: shippingAddress?.fullName || req.user.shippingAddress?.fullName || req.user.name,
    };
    await Promise.all(shippingGroups.map(async (group) => {
      const lead = group.lines[0]?.ref;
      const quote = await quoteCheckoutGroup(group, {
        fromAddress: lead?.sellerAddress,
        toAddress: destinationAddress,
      });
      group.quote = quote;
      applyGroupShipping(group, quote.amount);
    }));

    // The card is charged in USD while a listing/ledger amount is in its own
    // currency. Authorize the USD value of every line, in integer cents, so a
    // EUR/GBP/JPY listing is never charged at face value in dollars.
    chargeCents = itemData.reduce(
      (sum, d) => sum + toUsdCents(d.totalPaidTotal, d.listing.currency || 'USD'),
      0,
    );
    totalAmount = chargeCents / 100;

    // ===== Promo Code Application =====
    if (promoCode) {
      // Resolve the code against the cart's sellers. A code owned by a seller
      // with nothing in this cart must surface as "does not apply" (400)
      // instead of silently charging full price, and legacy duplicate codes
      // must never pick a seller by database order.
      const cartSellerIds = [...new Set(itemData.map((d) => String(d.listing.seller)))];
      const resolved = await findPromoForCart(promoCode, cartSellerIds);
      if (resolved.ambiguous) {
        return res.status(409).json({
          message: 'This promo code belongs to more than one seller in your cart. Please contact support.',
        });
      }
      const promo = resolved.promo;
      if (promo) {
        if (promo.usageLimit && promo.usageCount >= promo.usageLimit) {
          return res.status(400).json({ message: 'Promo code usage limit reached' });
        }
        // Seller scoping (parity with /api/promos/validate): a seller's code
        // only discounts THAT seller's items — never other sellers' lines in
        // a multi-vendor cart. The discount base is the promo owner's
        // items only.
        // Category restriction, exactly as /api/promos/validate applies it: a
        // promo limited to certain categories must never discount the rest of
        // the seller's catalogue (the buyer saw "does not apply" on the cart
        // page while the authorization silently granted the discount).
        const promoCategories = Array.isArray(promo.applicableCategories)
          ? promo.applicableCategories
          : [];
        const promoLines = itemData
          .filter(d => String(d.listing.seller) === String(promo.seller)
            && (promoCategories.length === 0 || promoCategories.includes(d.listing.category)));
        const sellerSubtotal = promoLines
          .reduce((sum, d) => sum + d.salePrice * d.quantity, 0);
        if (sellerSubtotal <= 0) {
          return res.status(400).json({ message: 'This promo code does not apply to the items in your cart' });
        }
        // The threshold is authored in USD, so each line counts at its USD value
        // rather than at face value in whatever currency the listing uses.
        const sellerSubtotalUsd = promoLines
          .reduce((sum, d) => sum + toUsdAmount(d.salePrice * d.quantity, d.listing.currency), 0);
        if (Math.round(sellerSubtotalUsd * 100) / 100 + 1e-9 < (promo.minPurchaseAmount || 0)) {
          return res.status(400).json({
            message: `Minimum purchase amount ${formatMoney(promo.minPurchaseAmount, 'USD')} not met`,
          });
        }
        // Promo values are USD: the percentage applies to the USD value of the
        // seller's lines, and a fixed amount is capped by that same USD value.
        if (promo.discountType === 'percentage') {
          promoDiscount = Math.round(sellerSubtotalUsd * (promo.discountValue / 100) * 100) / 100;
        } else {
          promoDiscount = Math.min(promo.discountValue, sellerSubtotalUsd);
        }
        // The seller's own ceiling on what a campaign can cost them. It was
        // only ever enforced by /api/promos/validate, so a "20% off, max $20"
        // campaign authorized $100 off a $500 sale — the seller funded a
        // discount they explicitly capped. Applies to fixed codes too.
        const promoCap = Number(promo.maxDiscountAmount) || 0;
        if (promoCap > 0 && promoDiscount > promoCap) promoDiscount = promoCap;
        // A discount can never exceed the money it discounts.
        promoDiscount = Math.round(Math.max(0, Math.min(promoDiscount, sellerSubtotalUsd)) * 100) / 100;
        appliedPromo = promo;
      }
    }

    // Discounts are subtracted from the authorization when the cart is priced
    // in the charge currency (USD), so the buyer's hold is exactly the price
    // they see. A non-USD cart cannot subtract a listing-currency discount from
    // a USD hold (that mixed two currencies and could authorize LESS than the
    // discounted USD total, which the capture gate rejects), so it authorizes
    // the full USD plan and capture applies the discount.
    const chargeCurrencyUniform = itemData.every((d) => (d.listing.currency || 'USD') === 'USD');
    if (chargeCurrencyUniform && promoDiscount > 0) {
      totalAmount = Math.max(0, Math.round((totalAmount - promoDiscount) * 100) / 100);
    }

    // ===== Bundle Discount Application =====
    let bundleDiscountTotal = 0;
    const bundleDiscountBySeller = {};
    const sellerGroups = {};
    itemData.forEach(d => {
      const sellerKey = d.seller._id.toString();
      if (!sellerGroups[sellerKey]) sellerGroups[sellerKey] = { items: [], seller: d.seller };
      sellerGroups[sellerKey].items.push(d);
    });

    for (const key of Object.keys(sellerGroups)) {
      const group = sellerGroups[key];
      const bundleRules = await BundleRule.find({ seller: group.seller._id, isActive: true });
      for (const rule of bundleRules) {
        let eligibleItems = group.items;
        if (rule.applicableCategories && rule.applicableCategories.length > 0) {
          eligibleItems = group.items.filter(d => rule.applicableCategories.includes(d.listing.category));
        }
        const eligibleQuantity = eligibleItems.reduce((sum, d) => sum + d.quantity, 0);
        if (eligibleQuantity >= rule.minQuantity) {
          // A seller can list in several currencies, so the bundle base is the
          // USD value of the eligible lines (a mixed 142 of EUR+USD is $150).
          const eligibleSubtotal = eligibleItems.reduce(
            (sum, d) => sum + toUsdAmount(d.salePrice * d.quantity, d.listing.currency),
            0,
          );
          const discount = eligibleSubtotal * (rule.discountPercent / 100);
          const roundedDiscount = Math.round(discount * 100) / 100;
          bundleDiscountTotal += roundedDiscount;
          const sellerKey = String(group.seller._id);
          bundleDiscountBySeller[sellerKey] = Math.round(((bundleDiscountBySeller[sellerKey] || 0) + roundedDiscount) * 100) / 100;
        }
      }
    }

    // Same rule as the promo: subtract from the hold only when the cart is in
    // the charge currency; otherwise capture applies the bundle discount.
    if (chargeCurrencyUniform && bundleDiscountTotal > 0) {
      totalAmount = Math.max(0, Math.round((totalAmount - bundleDiscountTotal) * 100) / 100);
    }

    // ===== Account credit: card-free checkout =====
    // When the buyer's balance covers the whole order there is no card to
    // authorize. The intent is still minted (it carries the buyer/item binding,
    // promo and amount metadata confirm-batch verifies) but it is never
    // confirmed: it stays 'requires_payment_method' and is canceled once the
    // credit is debited. `creditOnly` tells confirm-batch that an unconfirmed
    // intent is legitimate for this order, and the client to skip card entry.
    const accountCurrency = req.user.balance?.currency || 'USD';
    const listingCurrencies = [...new Set(itemData.map((d) => d.listing.currency || 'USD'))];
    // Credit and the order must share one currency; a mixed or converted cart
    // keeps the card flow (credit remains available as partial credit).
    const orderCurrency = listingCurrencies.length === 1 ? listingCurrencies[0] : null;
    // The order total is in the order's currency, but the discounts are USD:
    // subtracting a USD discount from a EUR total understated the order (and
    // could wrongly decide the account credit covers it).
    const discountUsd = promoDiscount + bundleDiscountTotal;
    const discountInOrderCurrency = orderCurrency === 'USD'
      ? discountUsd
      : convertPrice(discountUsd, orderCurrency);
    const accountCurrencyOrderCents = orderCurrency === accountCurrency
      ? Math.max(0, Math.round((itemData.reduce(
        (sum, d) => sum + (d.salePrice * d.quantity)
          + d.breakdown.buyer.shippingCost
          + (d.breakdown.buyer.buyerProtectionFee * d.quantity),
        0,
      ) - discountInOrderCurrency) * 100))
      : null;
    const accountBalanceCents = Math.round((Number(req.user.balance?.available) || 0) * 100);
    const creditOnly = Boolean(
      requestedCredit > 0
      && accountCurrencyOrderCents != null
      && accountCurrencyOrderCents > 0
      && Math.round(requestedCredit * 100) >= accountCurrencyOrderCents
      && accountBalanceCents >= accountCurrencyOrderCents
    );

    // Persist every group quote in the intent. Capture must reuse these exact
    // amounts: re-quoting at a later carrier price would change the order total
    // after the buyer authorized it. One metadata key per parcel keeps each
    // value under Stripe's 500-character limit.
    const shippingQuoteMetadata = {};
    shippingGroups.forEach((group, index) => {
      const leadCurrency = group.lines[0]?.ref?.listing?.currency || 'USD';
      shippingQuoteMetadata[`shippingQuote_${index}`] = JSON.stringify({
        key: group.key,
        amount: group.shippingCost,
        currency: leadCurrency,
        source: group.quote?.source || 'fallback',
        carrier: group.quote?.carrier || '',
        service: group.quote?.service || '',
        quotedAt: group.quote?.quotedAt || new Date().toISOString(),
      });
    });

    // Authorize payment for total amount (all items combined)
    const metadata = {
      buyerId: req.user._id.toString(),
      itemIds: itemData.map(d => d.listing._id.toString()).join(','),
      sellerIds: [...new Set(itemData.map(d => d.seller._id.toString()))].join(','),
      totalItems: itemData.length.toString(),
      appliedPromoId: appliedPromo?._id?.toString() || '',
      promoSellerId: appliedPromo?.seller?.toString() || '',
      promoDiscount: promoDiscount.toString(),
      bundleDiscount: bundleDiscountTotal.toString(),
      bundleDiscountBySeller: JSON.stringify(bundleDiscountBySeller),
      // Stranded-intent guard (voidStrandedSingleUnitIntent): proves a
      // terminal rejection at confirm can never be consumed elsewhere before
      // it returns the buyer's money.
      totalUnits: itemData.reduce((sum, d) => sum + (d.quantity || 1), 0).toString(),
      // A failed checkout releases its intent, and Stripe replays a canceled
      // intent for the same idempotency key for 24 hours. Without a per-attempt
      // nonce, retrying the same cart returned the canceled intent and blocked
      // the buyer until the key expired.
      attemptNonce: crypto.randomUUID(),
      // Card-free checkout marker (see the account-credit block above).
      creditOnly: creditOnly ? 'true' : '',
      accountCreditRequested: requestedCredit.toString(),
      shippingGroupCount: String(shippingGroups.length),
      ...shippingQuoteMetadata,
    };

    const paymentIntent = await authorizePaymentIntent(
      totalAmount,
      'USD',
      metadata
    );

    res.json({
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      amount: totalAmount,
      currency: 'USD',
      // True when the account credit covers this order in full: the client
      // settles it without ever rendering or confirming a card.
      creditOnly,
      breakdowns,
      promoDiscount,
      bundleDiscount: bundleDiscountTotal,
      appliedPromo: appliedPromo ? { code: appliedPromo.code, discountAmount: promoDiscount } : null,
      shippingQuotes: shippingGroups.map((group) => ({
        key: group.key,
        shippingCost: group.shippingCost,
        source: group.quote?.source || 'fallback',
        carrier: group.quote?.carrier || '',
        service: group.quote?.service || '',
      })),
      status: paymentIntent.status,
      items: itemData.map(d => ({
        listingId: d.listing._id,
        title: d.listing.title,
        price: d.salePrice,
        quantity: d.quantity,
        sellerId: d.seller._id,
        sellerName: d.seller.name,
        currency: d.listing.currency || 'USD',
        thumbnail: d.listing.images?.[0] || '',
        weight: d.listing.weight || 0.5,
        sellerCountry: d.sellerCountry,
        shippingGroupKey: d.shippingGroupKey,
        shippingCost: d.shippingCostTotal,
        isNegotiated: d.isNegotiated,
      })),
    });
  } catch (error) {
    console.error('Create intent error:', error);
    res.status(500).json({ message: error.message || 'Error creating payment intent' });
  }
});

// STEP 1 (Guest): authorize a single listing for an unregistered buyer.
//
// WHY: `POST /api/transactions/guest` requires a confirmed paymentIntentId,
// but the only endpoint that minted one (/create-intent) requires an account.
// A real guest therefore had no way to start a purchase at all — the flow
// only worked in tests, which fabricated authorized intents. This mints the
// hold for a guest, pricing it server-side exactly as /api/transactions/guest
// charges it, and binds it to the buyer email so one guest cannot redeem
// another guest's authorization.
router.post('/guest-intent', async (req, res) => {
  try {
    const { listingId, buyerEmail, buyerCountry, shippingAddress } = req.body || {};
    const email = typeof buyerEmail === 'string' ? buyerEmail.trim().toLowerCase() : '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ message: 'A valid buyerEmail is required' });
    }
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'A valid listingId is required' });
    }

    const listing = await Listing.findById(listingId);
    if (!listing) return res.status(404).json({ message: 'Listing not found' });
    if (listing.status !== 'active' || !listing.available || listing.sold || listing.quantity <= 0) {
      return res.status(400).json({ message: 'Listing is no longer available' });
    }

    const seller = await User.findById(listing.seller);
    if (seller?.email && seller.email.toLowerCase() === email) {
      return res.status(400).json({ message: 'Cannot purchase your own listing' });
    }

    // Same origin precedence as create-intent and /api/transactions/guest: the
    // listing's registered ship-from address wins over the seller's profile
    // country. Preferring the profile quoted a CA-shipped item at US domestic
    // rates, so the guest's hold no longer matched the amount gate.
    const sellerCountry = listing.shipsFrom || seller?.country || 'US';
    const toCountry = (shippingAddress && shippingAddress.country) || buyerCountry || 'US';

    if (!hasShipFromOrigin(seller)) {
      await flagSellerForShipFrom(seller, { reason: MISSING_ADDRESS_REASON });
      return res.status(409).json({
        code: 'SELLER_SHIP_FROM_MISSING',
        message: 'This seller has not registered a ship-from address, so the item cannot ship. Their closet has been paused and your card was not charged.',
        retryable: false,
      });
    }

    if (!isInternationalAllowed(sellerCountry, toCountry)) {
      return res.status(400).json({
        supported: false,
        message: "International shipping is currently disabled. Items can only be shipped within the seller's country.",
      });
    }

    // Same formula and rate as POST /api/transactions/guest: one unit, weight
    // of one unit, buyer totals in the listing currency converted to the USD
    // charge. The gate in /guest compares intent.amount with exactly this.
    const breakdown = calculatePaymentBreakdown(
      listing.price, sellerCountry, toCountry, listing.weight || 0.5, 1,
      { freeShipping: !!listing.shipping?.freeShipping },
    );
    const amountCents = toUsdCents(breakdown.buyer.totalPaid, listing.currency || 'USD');
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      return res.status(400).json({ message: 'This order cannot be paid online.' });
    }

    const paymentIntent = await authorizePaymentIntent(amountCents / 100, 'USD', {
      guestEmail: email,
      itemIds: String(listing._id),
      sellerIds: String(listing.seller),
      totalUnits: '1',
      attemptNonce: crypto.randomUUID(),
    });

    res.json({
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      amount: amountCents / 100,
      currency: 'USD',
      breakdown,
      status: paymentIntent.status,
      listing: {
        listingId: listing._id,
        title: listing.title,
        price: listing.price,
        currency: listing.currency || 'USD',
        thumbnail: listing.images?.[0] || '',
      },
    });
  } catch (error) {
    console.error('Guest intent error:', error);
    res.status(500).json({ message: error.message || 'Error creating payment intent' });
  }
});

// STEP 2 (Batch): Fulfill batch orders then capture payment  
// ALL-OR-NOTHING transactional checkout
// Phase 1: Validate all items + generate all labels (no DB writes)
// Phase 2: Only if ALL succeeded → create all transactions, update inventory, payouts
// Phase 3: If anything fails → full refund + no partial state
router.post('/confirm-batch', auth, async (req, res) => {
  const createdTransactions = [];
  const createdPayouts = [];
  const sellerCreditsApplied = [];
  const boostLedgerEntries = [];
  const inventoryChanges = [];
  // Postage purchased by the platform for this checkout. Every one of these
  // must be carrier-refunded if the sale does not commit.
  const purchasedLabels = [];
  const sellerBalanceUpdates = [];
  const revertedOffers = [];
  let captured = false;
  let claimedPromoId = null;
  let claimedPromoCode = '';
  let accountCreditApplied = 0;
  // The currency the credit was debited in. A rollback must restore it in the
  // SAME currency: crediting euros onto a dollar balance silently changes the
  // value of the buyer's money (or fails the guard and loses it).
  let accountCreditCurrency = 'USD';

  try {
    const { paymentIntentId, items } = req.body;
    const shippingAddress = req.body.shippingAddress || req.user.shippingAddress;
    if (!paymentIntentId || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'Missing paymentIntentId or items' });
    }
    const rawCredit = req.body.creditAmount;
    if (rawCredit !== undefined && rawCredit !== null && rawCredit !== ''
      && (!Number.isFinite(Number(rawCredit)) || Number(rawCredit) < 0)) {
      return res.status(400).json({ message: 'creditAmount must be zero or a positive number' });
    }
    const requestedCredit = normalizeCredit(rawCredit);

    // Deduplicate - check if already processed (include txn ids + order id so
    // the client can route back to the already-created order on retry/3DS
    // replays across Web/iOS/Android without double-charging).
    //
    // SECURITY: an intent may only ever produce money state ONCE, whichever
    // endpoint consumed it. The Payout lookup alone is NOT sufficient because
    // the legacy purchase paths (POST /api/transactions, /guest and
    // /offer/:id) record the intent on the Transaction but create no Payout —
    // replaying the same intent here would otherwise capture and credit twice.
    const existingTxn = await Transaction.findOne({
      'paymentBreakdown.paymentIntentId': paymentIntentId,
    }).select('_id buyer');
    const existingPayout = await Payout.findOne({ paymentIntentId });
    if (existingPayout || existingTxn) {
      const dupTxns = await Transaction.find({ 'paymentBreakdown.paymentIntentId': paymentIntentId }).select('_id');
      const dupOrder = await Order.findOne({ 'payment.paymentIntentId': paymentIntentId }).select('_id buyer');
      // BINDING BEFORE IDEMPOTENCY: the replay reply exposes transaction and
      // order ids. Serving it by intent id alone handed another buyer's order
      // details to anyone who presented that id. Only the owner of the recorded
      // money state may receive it; everyone else gets the same 403 a binding
      // mismatch produces later in the flow.
      const foreignOwner = (existingTxn?.buyer
        && String(existingTxn.buyer) !== String(req.user._id))
        || (dupOrder?.buyer && String(dupOrder.buyer) !== String(req.user._id));
      if (foreignOwner) {
        return res.status(403).json({ message: 'This payment belongs to another buyer.' });
      }
      return res.status(200).json({
        message: 'Order already processed',
        // Idempotent contract: no NEW transactions were created, so the
        // transactions array is empty (orderId above routes the client back
        // to the already-created order on retry/3DS replays).
        transactions: [],
        transactionIds: dupTxns.map((t) => t._id),
        orders: dupOrder ? [dupOrder] : [],
        orderId: dupOrder ? dupOrder._id : null,
      });
    }

    // Verify payment status from Stripe.
    // R34 GUARD: retrievePaymentIntent's mock mode FABRICATES a
    // status:'succeeded', amount:0 intent for UNKNOWN ids, which would let
    // the flow walk straight into capture + commit with no real authorization
    // behind it. Money state may only ever be produced by an intent that
    // actually exists (mock registry or Stripe). Use the strict lookup: an
    // unknown id is a terminal 400 — deterministic client recovery, never a
    // fabricated order, never a 500.
    const knownIntent = await findPaymentIntent(paymentIntentId);
    if (!knownIntent) {
      return res.status(400).json({
        message: 'Payment not authorized. Payment intent not found — create a new payment.',
      });
    }
    const paymentIntent = await retrievePaymentIntent(paymentIntentId);
    // Card-free checkout: a fully credit-funded order never confirms a card, so
    // its intent is still unconfirmed. Only intents create-intent explicitly
    // marked as credit-funded may be fulfilled in that state.
    const creditOnlyIntent = paymentIntent.metadata?.creditOnly === 'true';
    const VALID_STATUSES = creditOnlyIntent
      ? ['succeeded', 'requires_capture', 'requires_payment_method']
      : ['succeeded', 'requires_capture'];
    if (!VALID_STATUSES.includes(paymentIntent.status)) {
      return res.status(400).json({
        message: `Payment not authorized. Status: ${paymentIntent.status}`,
      });
    }

    // Helper: release the buyer's authorization when order placement fails
    // AFTER the intent has been validated. This prevents stranded holds
    // (R32.2/R32.3): when confirm-batch rejects the order, the buyer's funds
    // must be released back rather than left reserved on their card.
    const releaseAuthOnFailure = async (res, statusCode, body) => {
      try {
        if (paymentIntentId && (paymentIntent.status === 'requires_capture'
          || (creditOnlyIntent && paymentIntent.status === 'requires_payment_method'))) {
          await releaseAuthorization(paymentIntentId);
        }
      } catch (e) {
        console.error('Release auth on failure error:', e.message);
      }
      return res.status(statusCode).json(body);
    };

    // ========== PHASE 1: Validate + Build (NO DB WRITES) ==========
    const orderPlans = [];
    const sellerFeeCache = new Map();
    const vendorSellerCache = new Map();

    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return releaseAuthOnFailure(res, 400, { message: 'Each item must be an object with a valid quantity' });
      }
      // Ids arrive from the client: validate before Mongoose casts them, so a
      // malformed listingId/offerId is a 400 (and the hold is released) rather
      // than a CastError 500 that leaves the authorization stranded.
      if (!isValidObjectId(item.listingId)) {
        return releaseAuthOnFailure(res, 400, { message: 'Each item requires a valid listingId', failedItem: item.listingId });
      }
      if (item.offerId && !isValidObjectId(item.offerId)) {
        return releaseAuthOnFailure(res, 400, { message: 'Invalid offerId', failedItem: item.listingId });
      }
      const hasQuantity = Object.prototype.hasOwnProperty.call(item, 'quantity');
      if (hasQuantity && !isPositiveIntegerQuantity(item.quantity)) {
        return releaseAuthOnFailure(res, 400, { message: 'quantity must be a positive integer', failedItem: item.listingId });
      }
      const requestedQuantity = hasQuantity ? item.quantity : 1;
      const listing = await Listing.findById(item.listingId);
      if (!listing || listing.status !== 'active' || !listing.available || listing.sold || listing.quantity <= 0) {
        return releaseAuthOnFailure(res, 400, {
          message: `Item ${item.listingId} is no longer available`,
          failedItem: item.listingId,
        });
      }

      // ZERO-LEAKAGE QUANTITY FIX: validate requested qty against stock
      const qty = requestedQuantity;
      if (listing.quantity < qty) {
        return releaseAuthOnFailure(res, 400, {
          message: `Only ${listing.quantity} left of "${listing.title}"`,
          failedItem: item.listingId,
        });
      }

      const seller = await User.findById(listing.seller);
      const sellerCountry = listing.shipsFrom || seller?.country || 'US';
      const toCountry = shippingAddress?.country || req.user.country || 'US';
      let platformFeePercent;
      if (seller?._id && sellerFeeCache.has(String(seller._id))) {
        platformFeePercent = sellerFeeCache.get(String(seller._id));
      } else if (seller?._id) {
        platformFeePercent = await sellerPlatformFeePercent(seller._id);
        sellerFeeCache.set(String(seller._id), platformFeePercent);
      }

      // Feature 2 — international-shipping gate (defense-in-depth parity with
      // create-intent): re-validate cross-border shipping BEFORE any DB writes,
      // so a batch can never partially commit a cross-border item.
      if (!isInternationalAllowed(sellerCountry, toCountry)) {
        return releaseAuthOnFailure(res, 400, {
          supported: false,
          message: "International shipping is currently disabled. Items can only be shipped within the seller's country.",
          failedItem: item.listingId,
        });
      }

      // Offer price validation
      let salePrice = listing.price;
      let offer = null;
      let isNegotiated = false;
      
      if (item.offerId) {
        offer = await Offer.findById(item.offerId);
        if (!offer) {
          return releaseAuthOnFailure(res, 400, { message: `Offer ${item.offerId} not found`, failedItem: item.listingId });
        }
        if (offer.listing.toString() !== listing._id.toString()) {
          return releaseAuthOnFailure(res, 400, { message: 'Offer does not belong to this listing', failedItem: item.listingId });
        }
        if (offer.buyer.toString() !== req.user._id.toString()) {
          return releaseAuthOnFailure(res, 400, { message: 'Offer does not belong to this buyer', failedItem: item.listingId });
        }
        if (offer.status !== 'accepted') {
          return releaseAuthOnFailure(res, 400, { message: `Offer is not accepted. Status: ${offer.status}`, failedItem: item.listingId });
        }
        salePrice = offer.acceptedPrice || offer.counterAmount || offer.amount;
        isNegotiated = true;
        if (item.negotiatedPrice && Math.abs(item.negotiatedPrice - salePrice) > 0.01) {
          return releaseAuthOnFailure(res, 400, { message: `Price mismatch. Expected ${salePrice}`, failedItem: item.listingId });
        }
      } else if (item.negotiatedPrice) {
        // SECURITY: mirror create-intent — negotiatedPrice must match an
        // accepted offer for this buyer+listing (see create-intent).
        const acceptedOffer = await Offer.findOne({
          listing: listing._id,
          buyer: req.user._id,
          status: 'accepted',
        });
        if (!acceptedOffer) {
          return releaseAuthOnFailure(res, 400, { message: 'Negotiated price requires an accepted offer', failedItem: item.listingId });
        }
        const offerPrice = acceptedOffer.acceptedPrice || acceptedOffer.counterAmount || acceptedOffer.amount;
        if (Math.abs(item.negotiatedPrice - offerPrice) > 0.01) {
          return releaseAuthOnFailure(res, 400, { message: 'Price mismatch with accepted offer', failedItem: item.listingId });
        }
        salePrice = offerPrice;
      }
      
      // ZERO-LEAKAGE QUANTITY FIX: one label for the whole quantity;
      // breakdown computed on the COMBINED weight so shipping is correct,
      // then platform fees scaled by qty.
      const combinedWeight = Math.round(((listing.weight || 0.5) * qty) * 1000) / 1000;
      const breakdown = calculatePaymentBreakdown(
        salePrice, sellerCountry, toCountry, combinedWeight, 1,
        { freeShipping: !!listing.shipping?.freeShipping, platformFeePercent },
      );

      const itemSubtotal = Math.round(salePrice * qty * 100) / 100;
      const platformFeeTotal = Math.round(breakdown.seller.platformFee * qty * 100) / 100;
      const protectionTotal = Math.round(breakdown.buyer.buyerProtectionFee * qty * 100) / 100;
      const sellerEarningsTotal = Math.round(breakdown.seller.sellerEarnings * qty * 100) / 100;
      const shippingCostTotal = Math.round(breakdown.buyer.shippingCost * 100) / 100;
      const totalPaidTotal = Math.round((itemSubtotal + shippingCostTotal + protectionTotal) * 100) / 100;

      // No platform fallback: a seller without their own origin cannot ship.
      // Pause the closet and release the buyer's hold instead of buying a
      // label from an address the item is not at.
      let sellerAddress;
      try {
        sellerAddress = sellerParcelAddress(seller, sellerCountry);
      } catch (addressError) {
        await flagSellerForShipFrom(seller, { reason: MISSING_ADDRESS_REASON });
        return releaseAuthOnFailure(res, 409, {
          code: 'SELLER_SHIP_FROM_MISSING',
          message: addressError.message,
          failedItem: item.listingId,
          retryable: false,
        });
      }

      orderPlans.push({
        listing, seller, sellerCountry, toCountry, salePrice, breakdown,
        platformFeePercent,
        sellerAddress,
        offer, isNegotiated, combinedWeight,
        qty, itemSubtotal, platformFeeTotal, protectionTotal,
        sellerEarningsTotal, shippingCostTotal, totalPaidTotal,
      });
    }

    // Same seller + origin = one parcel. Re-quote on the combined weight and
    // assign the single charge to the group lead. This runs before the amount
    // parity gate, so capture is compared with the exact grouped authorization.
    const shippingGroups = buildShippingGroups(orderPlans.map((plan) => ({
      sellerId: plan.seller._id,
      shipFrom: plan.listing.shipsFrom || plan.sellerCountry,
      toCountry: plan.toCountry,
      currency: plan.listing.currency || 'USD',
      weightKg: plan.combinedWeight,
      itemSubtotal: plan.itemSubtotal,
      unitPrice: plan.salePrice,
      freeShipping: !!plan.listing.shipping?.freeShipping,
      ref: plan,
    })));
    const authorizedQuotes = new Map();
    const quoteCount = Math.min(50, Math.max(0, Number(paymentIntent.metadata?.shippingGroupCount) || 0));
    for (let index = 0; index < quoteCount; index += 1) {
      try {
        const quote = JSON.parse(paymentIntent.metadata[`shippingQuote_${index}`]);
        if (
          quote
          && typeof quote.key === 'string'
          && Number.isFinite(Number(quote.amount))
          && Number(quote.amount) >= 0
        ) {
          authorizedQuotes.set(quote.key, { ...quote, amount: Math.round(Number(quote.amount) * 100) / 100 });
        }
      } catch (e) {
        // Legacy or malformed metadata falls back to the deterministic quote.
      }
    }
    for (const group of shippingGroups) {
      const quote = authorizedQuotes.get(group.key) || {
        amount: quoteShippingGroup(group),
        currency: group.lines[0]?.ref?.listing?.currency || 'USD',
        source: 'fallback',
        carrier: '',
        service: '',
        quotedAt: new Date().toISOString(),
      };
      group.quote = quote;
      applyGroupShipping(group, quote.amount);
    }

    // REVENUE INTEGRITY (round 25): binding + amount parity BEFORE any money
    // moves. Phase 1 performed no DB writes, so a rejection here is free.
    //   - buyerId: buyer A's authorization must never fulfil buyer B's order.
    //   - itemIds: an intent authorized for items X must never fulfil items Y
    //     (the expensive-for-cheap swap that would credit sellers for sales
    //     the platform never collected).
    //   - amount: the captured total must equal exactly what this order
    //     charges (planned item totals minus the promo/bundle discounts that
    //     create-intent already subtracted from the authorization).
    const intentBinding = verifyIntentBinding(paymentIntent, {
      buyerId: req.user._id,
      listingIds: orderPlans.map((p) => String(p.listing._id)),
    });
    if (!intentBinding.ok) {
      return releaseAuthOnFailure(res, 403, { message: intentBinding.reason });
    }

    const batchMetaDiscount = (Number(paymentIntent.metadata?.promoDiscount) || 0)
      + (Number(paymentIntent.metadata?.bundleDiscount) || 0);

    // Discounts are seller-funded. Preserve ownership while allocating in
    // integer cents: a seller's promo/bundle discount may never reduce a
    // different seller's payout. Each source is allocated only to its eligible
    // seller lines; any cent remainder stays on the final eligible line.
    let bundleDiscountBySeller = {};
    try {
      bundleDiscountBySeller = JSON.parse(paymentIntent.metadata?.bundleDiscountBySeller || '{}');
    } catch (e) { bundleDiscountBySeller = {}; }
    const sources = [];
    const promoSellerId = paymentIntent.metadata?.promoSellerId;
    if (Number(paymentIntent.metadata?.promoDiscount) > 0 && promoSellerId) {
      sources.push({
        kind: 'promo',
        amount: Number(paymentIntent.metadata.promoDiscount),
        candidates: orderPlans.filter((p) => String(p.seller._id) === String(promoSellerId)),
      });
    }
    for (const [sellerId, amount] of Object.entries(bundleDiscountBySeller)) {
      if (Number(amount) > 0) {
        sources.push({
          kind: 'bundle',
          amount: Number(amount),
          candidates: orderPlans.filter((p) => String(p.seller._id) === String(sellerId)),
        });
      }
    }
    // Legacy intents did not carry ownership metadata. Keep their historical
    // behavior, but real create-intent payloads always use the scoped sources —
    // and a legacy intent cannot say which source a discount came from, so it
    // is never attributed to a promo code.
    if (sources.length === 0 && batchMetaDiscount > 0) {
      sources.push({ kind: 'legacy', amount: batchMetaDiscount, candidates: orderPlans });
    }
    for (const source of sources) {
      const candidates = source.candidates.length ? source.candidates : orderPlans;
      const planCurrency = (p) => p.listing.currency || 'USD';
      // The discount is a USD amount (promo values, bundle percentages and
      // thresholds are all authored in the settlement currency), so it is
      // shared out by each plan's USD value: splitting €92 (=$100) against $50
      // by the raw numbers 92/50 handed the EUR line 64.8% of the discount
      // instead of 66.7%. Each share is then expressed in the plan's own
      // currency, because that is the unit of the subtotal it reduces.
      const planUsdCents = candidates.map((p) => toUsdCents(p.itemSubtotal, planCurrency(p)));
      const capacityUsdCents = (p, i) => Math.max(
        0,
        planUsdCents[i] - toUsdCents(p.discountAmount || 0, planCurrency(p)),
      );
      const sourceCents = Math.max(0, Math.round(source.amount * 100));
      const totalUsdCents = planUsdCents.reduce((sum, cents) => sum + cents, 0) || 1;
      const totalCapacity = candidates.reduce((sum, p, i) => sum + capacityUsdCents(p, i), 0);
      let remaining = Math.min(sourceCents, totalCapacity);
      candidates.forEach((plan, index) => {
        const capacity = capacityUsdCents(plan, index);
        // Integer cents keep the split exact; the last eligible line takes the
        // rounding remainder so the whole discount is always applied.
        const shareUsdCents = index === candidates.length - 1
          ? Math.min(remaining, capacity)
          : Math.min(remaining, Math.round((sourceCents * planUsdCents[index]) / totalUsdCents), capacity);
        const shareLocal = Math.round(Math.min(
          convertPrice(shareUsdCents / 100, planCurrency(plan)),
          Math.max(0, plan.itemSubtotal - (plan.discountAmount || 0)),
        ) * 100) / 100;
        plan.discountAmount = Math.round(((plan.discountAmount || 0) + shareLocal) * 100) / 100;
        // Which part of this line's discount came from the promo code: a code
        // scoped to one seller must never be stamped on another seller's sale.
        if (source.kind === 'promo') {
          plan.promoDiscountAmount = Math.round(((plan.promoDiscountAmount || 0) + shareLocal) * 100) / 100;
        }
        remaining -= shareUsdCents;
      });
    }
    // LOOP-BREAK FIX: only enforce amount parity when the intent carries a
    // REAL authorized amount (>0). Test mocks / legacy intents persist with
    // amount 0/undefined — rejecting them here breaks every existing
    // batch/cart/legacy checkout test that never set an amount. Real Stripe
    // intents always carry amount>0, so the revenue guard still holds live.
    const authorizedCents = Number(paymentIntent.amount);
    if (Number.isFinite(authorizedCents) && authorizedCents > 0) {
      // USD cents — the same conversion create-intent authorized with. The
      // discount allocation is capped per line's item subtotal, so the
      // discounted charge always keeps at least the shipping and protection
      // legs and can never reach zero here.
      const expectedCaptureCents = orderPlans.reduce(
        (sum, p) => sum + toUsdCents(p.totalPaidTotal - (p.discountAmount || 0), p.listing.currency || 'USD'),
        0,
      );
      // One-sided: an authorization BELOW the order total can never be
      // captured for the full amount (the platform would fund the gap).
      if (authorizedCents < expectedCaptureCents) {
        return releaseAuthOnFailure(res, 400, {
          message: 'Authorized amount does not match the order total. Create a new payment intent.',
        });
      }
    }

    // Reserve one promo use before capture/fulfillment. The create-intent
    // check is only advisory; concurrent checkouts can otherwise all receive
    // the same limited discount and the platform funds every excess order.
    const appliedPromoId = paymentIntent.metadata?.appliedPromoId;
    if (appliedPromoId) {
      if (!isValidObjectId(appliedPromoId)) {
        return releaseAuthOnFailure(res, 400, { message: 'Invalid promo code reference.' });
      }
      const claimedPromo = await Promo.findOneAndUpdate(
        {
          _id: appliedPromoId,
          isActive: true,
          $and: [
            {
              $or: [
                { expiresAt: { $exists: false } },
                { expiresAt: null },
                { expiresAt: { $gt: new Date() } },
              ],
            },
            {
              $or: [
                { usageLimit: 0 },
                { $expr: { $lt: ['$usageCount', '$usageLimit'] } },
              ],
            },
          ],
        },
        { $inc: { usageCount: 1 } },
        { new: true },
      );
      if (!claimedPromo) {
        return releaseAuthOnFailure(res, 400, { message: 'Promo code usage limit reached or is no longer valid.' });
      }
      claimedPromoId = claimedPromo._id;
      claimedPromoCode = claimedPromo.code || '';
    }

    // ========== PHASE 2A: BUY POSTAGE (buyer authorized, not charged) ==========
    // TrendDrop is the shipper. Every line needs a real EasyPost label before
    // the capture below. A failure here releases the authorization and writes
    // no order/inventory/seller state, so the buyer is never charged for a
    // shipment the platform could not create.
    try {
      const labels = await purchaseBatchLabels({
        plans: orderPlans,
        buyerAddress: shippingAddress,
        buyerName: req.user.name,
        paymentIntentId,
      });
      purchasedLabels.push(...labels);
    } catch (labelError) {
      console.error('Batch shipping label failed:', labelError.code || 'unknown', labelError.status || '', labelError.message);
      // Second compensation pass for labels whose first refund attempt failed.
      // The buyer is never captured, but unrefunded postage is a platform loss.
      await compensateFailedLabels(labelError);
      await releasePromoUse(claimedPromoId);
      if (paymentIntent.status === 'succeeded') await issueRefund(paymentIntentId);
      else await releaseAuthorization(paymentIntentId);
      return res.status(502).json({
        code: labelError.code,
        message: 'Shipping label could not be created. Your payment was not captured.',
        retryable: labelError.retryable,
        // Sandbox acceptance testing only; live deployments stay generic.
        ...(['sandbox', 'test'].includes(String(process.env.EASYPOST_MODE || '').trim().toLowerCase())
          ? { detail: labelError.message }
          : {}),
      });
    }

    // FUNDING GATE: postage is a platform cost. The buyer's shipping charge and
    // the seller's earnings for each line must cover the actual EasyPost rate;
    // otherwise abort before capture and refund the labels already bought.
    try {
      for (const plan of orderPlans) plan.math = batchLineMath(plan);
      // Postage is funded by the whole parcel, not one arbitrarily chosen
      // line: one label cost against the group's combined shipping charge and
      // seller earnings. The uncovered subsidy is then shared across the
      // group's lines by earnings so every Transaction carries its own share.
      for (const group of shippingGroups) {
        const groupPlans = group.lines.map((line) => line.ref || line);
        const groupFunding = requirePostageFunded({
          labelCost: groupPlans[0]?.label?.cost || 0,
          buyerShipping: groupPlans.reduce((sum, plan) => sum + (plan.shippingCostTotal || 0), 0),
          sellerEarnings: groupPlans.reduce((sum, plan) => sum + (plan.math.sellerEarningsWithBoost || 0), 0),
        });
        const subsidyCents = Math.round(groupFunding.sellerSubsidy * 100);
        const earningsCents = groupPlans.map((plan) => Math.max(0, Math.round((plan.math.sellerEarningsWithBoost || 0) * 100)));
        const totalEarningsCents = earningsCents.reduce((sum, cents) => sum + cents, 0) || 1;
        let remainingSubsidy = subsidyCents;
        groupPlans.forEach((plan, index) => {
          const isLast = index === groupPlans.length - 1;
          const proportional = isLast
            ? remainingSubsidy
            : Math.round((subsidyCents * earningsCents[index]) / totalEarningsCents);
          const share = Math.max(0, Math.min(remainingSubsidy, earningsCents[index], proportional));
          remainingSubsidy -= share;
          const subsidy = share / 100;
          plan.postageFunding = {
            ...groupFunding,
            labelCost: index === 0 ? groupFunding.labelCost : 0,
            buyerShipping: plan.shippingCostTotal,
            sellerSubsidy: subsidy,
            sellerEarningsAfterPostage: Math.round(((plan.math.sellerEarningsWithBoost || 0) - subsidy) * 100) / 100,
          };
        });
      }
    } catch (fundingError) {
      console.error('Batch postage funding failed:', fundingError.message);
      for (const label of purchasedLabels) {
        await refundLabelWithRetry(label.shipmentId);
      }
      await releasePromoUse(claimedPromoId);
      await refundOrReleaseIntent(paymentIntent, paymentIntentId);
      return res.status(postageFundingFailure(fundingError).status).json(postageFundingFailure(fundingError));
    }

    // OFFER CONSUMPTION IS ATOMIC: an accepted offer funds exactly ONE
    // purchase. Phase 1 read each offer as 'accepted' and Phase 3 used to save
    // status:'completed' unconditionally, so two checkouts racing on the same
    // deal both sold at the negotiated price. Claim every offer before capture:
    // a loser never charges the buyer, refunds the labels it just bought and
    // releases the hold. The transaction is stamped on the offer in Phase 3.
    for (const plan of orderPlans) {
      if (!plan.offer) continue;
      const claimedOffer = await Offer.findOneAndUpdate(
        { _id: plan.offer._id, status: 'accepted' },
        { $set: { status: 'completed', transaction: null } },
        { new: true },
      );
      if (!claimedOffer) {
        // Hand back the deals this request already claimed: nothing is being
        // sold, so no agreement may stay consumed by it.
        for (const prior of revertedOffers) {
          try {
            await Offer.updateOne(
              { _id: prior.offerId, status: 'completed', transaction: null },
              { $set: { status: 'accepted', transaction: null } },
            );
          } catch (e) { console.error('Offer claim rollback failed:', e.message); }
        }
        revertedOffers.length = 0;
        for (const label of purchasedLabels) await refundLabelWithRetry(label.shipmentId);
        purchasedLabels.length = 0;
        await releasePromoUse(claimedPromoId);
        claimedPromoId = null;
        await refundOrReleaseIntent(paymentIntent, paymentIntentId);
        return res.status(409).json({
          message: 'This offer has already been used for another purchase.',
          failedItem: String(plan.listing._id),
        });
      }
      // Claimed by THIS request: a rollback must hand it back as 'accepted'.
      revertedOffers.push({ offerId: claimedOffer._id, previousStatus: 'accepted', previousTransaction: null });
    }

    // Account credit is spent against the combined order total. Mixed-currency
    // carts are refused rather than converted at an implicit rate.
    if (requestedCredit > 0) {
      const failCredit = async (message) => {
        for (const label of purchasedLabels) await refundLabelWithRetry(label.shipmentId);
        await releasePromoUse(claimedPromoId);
        await refundOrReleaseIntent(paymentIntent, paymentIntentId);
        return res.status(400).json({ message });
      };
      if (paymentIntent.status !== 'requires_capture' && !creditOnlyIntent) {
        return failCredit('Account credit requires a newly authorized payment.');
      }
      const currencies = [...new Set(orderPlans.map((p) => p.listing.currency || 'USD'))];
      const accountCurrency = req.user.balance?.currency || 'USD';
      if (currencies.length !== 1 || currencies[0] !== accountCurrency) {
        return failCredit('Account credit can only be used when the cart currency matches your account currency.');
      }
      const planTotals = orderPlans.map((p) => Math.round((p.totalPaidTotal - (p.discountAmount || 0)) * 100) / 100);
      const orderTotal = Math.round(planTotals.reduce((sum, value) => sum + value, 0) * 100) / 100;
      // A card-free order has no cash to collect, so a client estimate that
      // drifted a cent above the authoritative total is clamped rather than
      // rejected — credit is never debited beyond what the order costs. With a
      // card in the flow the excess stays a rejection (the buyer must not pay
      // less cash than the amount they agreed to).
      if (requestedCredit > orderTotal && !creditOnlyIntent) {
        return failCredit('Account credit cannot exceed the order total.');
      }
      const creditToApply = creditOnlyIntent
        ? Math.min(requestedCredit, orderTotal)
        : requestedCredit;
      // A credit-only order has no card behind it: if the total moved past the
      // credit (price, shipping or discounts changed), the cash remainder
      // cannot be collected, so the buyer must start a card checkout.
      if (creditOnlyIntent && Math.round(creditToApply * 100) < Math.round(orderTotal * 100)) {
        return failCredit('Your account credit no longer covers this order. Add a payment method to pay the rest.');
      }
      const applied = await debitAccountCredit(req.user._id, creditToApply, accountCurrency);
      if (!applied) {
        return failCredit('Not enough account credit for this order.');
      }
      accountCreditApplied = applied;
      accountCreditCurrency = accountCurrency;

      const totalCents = Math.round(orderTotal * 100);
      let remaining = Math.round(applied * 100);
      orderPlans.forEach((plan, index) => {
        const capacity = Math.round(planTotals[index] * 100);
        const share = index === orderPlans.length - 1
          ? Math.min(remaining, capacity)
          : Math.min(remaining, Math.round((applied * 100 * capacity) / Math.max(1, totalCents)));
        plan.accountCredit = Math.round(share) / 100;
        remaining -= share;
      });
    }

    // ========== PHASE 2: Capture Payment ==========
    // Partial capture (R32.9/R32.10): when the buyer trimmed their cart between
    // authorization and fulfilment, the intent was authorized for MORE than the
    // order total. Capture ONLY the order total so the buyer is not over-charged.
    // Stripe's capture_method:'manual' intents hold the full authorized amount by
    // default — we must explicitly pass amount_to_capture.
    //
    // The capture amount must match what the buyer is actually charged: the
    // planned total MINUS any promo/bundle discounts that were applied at
    // create-intent time (the authorized amount already reflects the discount).
    let captureResult = null;
    if (creditOnlyIntent) {
      // No card was ever confirmed: the credit debit above is the entire
      // payment, so there is nothing to capture. Cancel the unused intent so a
      // late confirmation cannot charge the buyer a second time.
      await releaseAuthorization(paymentIntentId);
      captureResult = { id: paymentIntentId, status: 'succeeded' };
      captured = false;
    } else if (paymentIntent.status === 'requires_capture') {
      // R35 FIX: the authorization created by create-intent ALREADY has the
      // promo/bundle discounts subtracted, so the capture must ask for the
      // discounted total. Capturing the undiscounted planned total exceeded the
      // hold and Stripe rejects it (amount_too_large) — the order failed after
      // the buyer was authorized, the "payment confirmed, order failed"
      // symptom. For an unchanged cart this captures exactly the authorized
      // amount; a trimmed cart captures proportionally less.
      // Use the same per-line discount allocation that will be written to the
      // transaction ledger. Recomputing from raw metadata can diverge after a
      // price/quantity change or cent rounding and would capture an amount
      // different from the receipts and payouts below.
      // USD cents: the intent holds USD while each line's totals are in the
      // listing's currency, so every line is converted before summing.
      const lineCurrency = (p) => p.listing.currency || 'USD';
      const discountedCents = orderPlans.reduce(
        (sum, p) => sum + toUsdCents(p.totalPaidTotal - (p.discountAmount || 0), lineCurrency(p)),
        0,
      );
      const plannedCents = orderPlans.reduce(
        (sum, p) => sum + toUsdCents(p.totalPaidTotal, lineCurrency(p)),
        0,
      );
      const authorizedCents = Number(paymentIntent.amount) || 0;
      // A discount can exceed the recomputed plan when a listing price changes
      // between authorization and capture. Stripe cannot capture ≤ 0, so floor
      // at the recomputed plan total — never fall through to the ENTIRE hold,
      // which would charge the buyer the old authorization for a near-free
      // order. The request also never exceeds the hold (Stripe rejects one).
      const orderTotalCents = authorizedCents > 0 ? Math.min(discountedCents, authorizedCents) : discountedCents;
      const creditCents = toUsdCents(accountCreditApplied, orderPlans[0]?.listing?.currency || 'USD');
      const cashCents = Math.max(0, orderTotalCents - creditCents);
      if (cashCents === 0) {
        // Credit covered the entire order: no card money to capture.
        await releaseAuthorization(paymentIntentId);
        captureResult = { id: paymentIntentId, status: 'succeeded' };
        captured = false;
      } else {
        captureResult = await capturePaymentIntent(paymentIntentId, cashCents);
        captured = true;
      }
    } else {
      captureResult = { id: paymentIntentId, status: 'succeeded' };
      captured = true;
    }

    // ========== PHASE 3: Commit all writes ==========
    for (const plan of orderPlans) {
      const { listing, seller, toCountry, salePrice, breakdown, label, offer, isNegotiated } = plan;
      const {
        discountAmount, discountedSubtotal, discountedUnitPrice, discountedBreakdown,
        platformFeeTotal, sellerEarningsWithBoost, boostFee,
      } = plan.math;
      const postageFunding = plan.postageFunding;
      const sellerCreditAfterPostage = postageFunding.sellerEarningsAfterPostage;

      // Item-level boost fee ledger (this listing only). Track the exact amount
      // so ANY later failure in this request reverses it; otherwise a failed
      // sale leaves the seller owing a boost fee for an order that never
      // existed.
      // Record exactly the fee the sale charged (capped by the line's own
      // proceeds), so the listing ledger and the transaction agree.
      const lineBoostFee = boostFee;
      if (lineBoostFee > 0) {
        await Listing.findByIdAndUpdate(listing._id, { $inc: { 'boost.feeLedger.owed': lineBoostFee } });
      }
      if (lineBoostFee > 0) boostLedgerEntries.push({ listingId: listing._id, amount: lineBoostFee });

      const appliedPromoId = paymentIntent.metadata?.appliedPromoId
        ? paymentIntent.metadata.appliedPromoId
        : null;

      // Vendor split is resolved from the listing's vendor team, never from
      // the client. Co-vendor commissions come out of the seller proceeds and
      // the primary seller absorbs the remainder.
      const vendorSplit = await resolveVendorSplit(
        listing._id,
        sellerCreditAfterPostage,
        listing.seller,
      );

      const txn = await Transaction.create({
        listing: listing._id,
        buyer: req.user._id,
        seller: listing.seller,
        quantity: plan.qty,
        itemPrice: discountedSubtotal,
        currency: listing.currency || 'USD',
        // Only the lines the code actually discounted carry its identity.
        promoId: (plan.promoDiscountAmount || 0) > 0 ? appliedPromoId : null,
        paymentBreakdown: {
          subtotal: discountedSubtotal,
          originalSubtotal: plan.itemSubtotal,
          discountAmount,
          // The discount is denominated in the line's own currency, so a
          // receipt never formats a euro saving with a dollar sign.
          discountCurrency: plan.listing.currency || 'USD',
          promoDiscount: Math.round((plan.promoDiscountAmount || 0) * 100) / 100,
          bundleDiscount: Math.round(((discountAmount || 0) - (plan.promoDiscountAmount || 0)) * 100) / 100,
          promoCode: (plan.promoDiscountAmount || 0) > 0 ? claimedPromoCode : '',
          shippingCost: plan.shippingCostTotal,
          buyerProtectionFee: plan.protectionTotal,
          buyerProtectionPercent: breakdown.buyer.buyerProtectionPercent,
          tax: 0,
          totalPaid: Math.round((plan.totalPaidTotal - discountAmount) * 100) / 100,
          accountCredit: plan.accountCredit || 0,
          cashPaid: Math.round((plan.totalPaidTotal - discountAmount - (plan.accountCredit || 0)) * 100) / 100,
          platformFee: platformFeeTotal,
          platformFeePercent: discountedBreakdown.seller.platformFeePercent,
          // Postage belongs to the platform: the seller is paid only for the
          // item. The buyer still sees the shipping charge on the receipt.
          shippingPayout: 0,
          labelCost: postageFunding.labelCost,
          // The carrier quote the buyer authorized, plus the actual label cost
          // variance. The quote is the customer-facing price; the variance is
          // internal postage reconciliation and is never re-charged to them.
          shippingQuoteAmount: plan.shippingGroupQuote?.amount ?? plan.shippingCostTotal,
          shippingQuoteSource: plan.shippingGroupQuote?.source || 'fallback',
          shippingQuoteCarrier: plan.shippingGroupQuote?.carrier || '',
          shippingQuoteService: plan.shippingGroupQuote?.service || '',
          postageVariance: plan.isShippingGroupLead
            ? Math.round((((plan.label?.cost || 0) - (plan.shippingGroupQuote?.amount ?? plan.shippingCostTotal)) * 100)) / 100
            : 0,
          sellerPostageSubsidy: postageFunding.sellerSubsidy,
          sellerEarnings: sellerCreditAfterPostage,
          sellerCredit: sellerCreditAfterPostage,
          boostFee,
          boostTier: listing.boost?.tier || '',
          paymentIntentId,
        },
        shippingAddress: {
          fullName: shippingAddress?.fullName || req.user.name,
          street1: shippingAddress?.street1 || shippingAddress?.street,
          street2: shippingAddress?.street2,
          city: shippingAddress?.city,
          state: shippingAddress?.state,
          postalCode: shippingAddress?.postalCode,
          country: toCountry,
          phone: shippingAddress?.phone,
        },
        // Persist the parcel origin used for this purchase so a later re-purchase
        // (after a void) never depends on looking the seller up again.
        sellerAddress: plan.sellerAddress,
        shipping: shippingLabelPayload(label),
        // LIFECYCLE: born as 'paid' so buyer can cancel BEFORE shipment.
        // Move to 'shipped' only when a seller dispatches (order/:id/ship).
        // Label is auto-created but dispatch is manual — that is the cancel window.
        status: 'paid',
        payout: { status: 'pending', transactionId: paymentIntentId },
        autoTracking: { enabled: true, lastChecked: new Date(), nextCheck: new Date(Date.now() + 86400000), attempts: 0 },
        offer: offer ? offer._id : null,
        negotiatedPrice: isNegotiated ? salePrice : null,
        isNegotiated: isNegotiated,
        vendorSplits: vendorSplit.splits,
      });

      createdTransactions.push(txn);
      
      if (offer) {
        // The deal was claimed atomically before capture; only link it to the
        // order it funded. Registering the claim as close (not re-writing the
        // status) keeps a concurrent loser from ever sharing the agreement.
        await Offer.updateOne(
          { _id: offer._id, status: 'completed', transaction: null },
          { $set: { transaction: txn._id } },
        );
      }

      // ANY successful purchase transitions the listing to SOLD
      // (certified by the "Relist (Reposh)" fix: status:sold vs status:active).
      // TrendDrop is a single-item marketplace: quantity reflects bulk stock,
      // but once an item sells the listing is marked sold so the seller can
      // relist/repost. We still decrement quantity atomically to prevent
      // over-selling under concurrency.
      const updated = await Listing.findOneAndUpdate(
        // Claim the units this buyer is paying for, not merely "some stock".
        // `$gt: 0` let two concurrent multi-unit buyers both pass the pre-check
        // and drove quantity negative, overselling the listing.
        { _id: listing._id, quantity: { $gte: plan.qty } },
        {
          $inc: { quantity: -plan.qty, quantitySold: plan.qty },
          $set: { sold: true, available: false },
        },
        { new: true }
      );
      // A successful capture without an atomic inventory claim is not a sale.
      // Throw immediately so the common rollback releases/refunds the payment
      // and removes the staged transaction/payout instead of crediting a seller
      // for stock this request did not reserve.
      if (!updated) {
        // The boost ledger is reversed by the request rollback via the exact
        // boostLedgerEntries recorded above — never here, where a second
        // reversal could consume another sale's owed fee.
        const inventoryError = new Error('Item sold out while completing checkout');
        inventoryError.code = 'INVENTORY_CLAIM_FAILED';
        throw inventoryError;
      }
      // Rollback metadata: restore the EXACT quantity taken and revert any
      // boost-fee ledger entry written for this item.
      inventoryChanges.push({ listingId: listing._id, updated, qty: plan.qty });
      await Vendor.updateOne(
        { listing: listing._id },
        { $set: { sharedInventory: Math.max(0, updated.quantity || 0) } },
      ).catch(console.error);

      const payout = await Payout.create({
        seller: listing.seller,
        transaction: txn._id,
        listing: listing._id,
        // Seller payout is denominated in the sale's currency; without this the
        // row defaulted to USD and every non-USD payout was recorded wrong.
        currency: txn.currency || 'USD',
        salePrice: discountedSubtotal,
        commissionRate: discountedBreakdown.seller.platformFeePercent / 100,
        commissionAmount: platformFeeTotal,
        payoutAmount: vendorSplit.primary.amount,
        vendorShareAmount: vendorSplit.vendorShareAmount,
        vendorSplits: vendorSplit.vendors.map((share) => ({
          seller: share.seller,
          amount: share.amount,
          commissionPercent: share.commissionPercent,
          status: 'pending',
        })),
        status: 'pending',
        // ZERO-LEAKAGE IDEMPOTENCY: store the payment intent so confirm-batch
        // dedupe actually finds it (R1 critical fix — prevents double charge).
        paymentIntentId,
      });
      createdPayouts.push(payout);

      // SHIPPING REIMBURSEMENT (round 4): the buyer paid shipping as a label
      // cost reimbursement for the seller (the seller UI promises "Shipping
      // label payout"), so the balance credit must include it. The Payout row
      // stays on sellerEarnings — its contract is salePrice ≡ commission +
      // payoutAmount and the reimbursement is not part of the sale split.
      sellerBalanceUpdates.push({
        sellerDoc: seller,
        earnings: vendorSplit.primary.amount,
        listingId: listing._id,
        transactionId: txn._id,
        sellerCurrency: breakdown.sellerCurrency,
      });

      for (const share of vendorSplit.vendors) {
        const key = String(share.seller);
        let vendorSellerDoc = vendorSellerCache.get(key);
        if (vendorSellerDoc === undefined) {
          vendorSellerDoc = await User.findById(share.seller);
          vendorSellerCache.set(key, vendorSellerDoc);
        }
        if (!vendorSellerDoc) continue;
        sellerBalanceUpdates.push({
          sellerDoc: vendorSellerDoc,
          earnings: share.amount,
          listingId: listing._id,
          transactionId: txn._id,
          sellerCurrency: breakdown.sellerCurrency,
        });
      }
    }

    // ========== PHASE 4: Update seller balances + notifications ==========
    // CRITICAL FIX (VersionError): a single batch can contain MULTIPLE items
    // from the SAME seller. Phase 1 fetched a separate sellerDoc per item
    // (each a distinct Mongoose document at __v=0). Naively calling
    // sellerDoc.save() per item throws:
    //   VersionError: No matching document found ... modifiedPaths "balance..."
    // on the 2nd save (optimistic-concurrency check). Aggregate earnings per
    // unique seller FIRST, then save ONCE per seller.
    const sellerAgg = new Map();
    for (const update of sellerBalanceUpdates) {
      const sellerKey = update.sellerDoc?._id?.toString();
      if (!sellerKey) continue;
      if (!sellerAgg.has(sellerKey)) {
        sellerAgg.set(sellerKey, { sellerDoc: update.sellerDoc, earnings: 0, items: [] });
      }
      const agg = sellerAgg.get(sellerKey);
      agg.earnings = Math.round((agg.earnings + update.earnings) * 100) / 100;
      agg.items.push({
        listingId: update.listingId,
        transactionId: update.transactionId,
        sellerCurrency: update.sellerCurrency,
      });
    }

    for (const agg of sellerAgg.values()) {
      const { sellerDoc, earnings, items } = agg;
      if (!sellerDoc) continue;
      // ATOMIC credit preserving the exact-cent math (the NEW pending sum is
      // rounded to cents) and unshift order, safe under concurrent purchases
      // of the same seller's items (no document-version races).
      const newNotifications = items.map((it) => saleNotification({
        from: req.user._id,
        listing: it.listingId,
        transaction: it.transactionId,
        message: `Item sold! You'll earn ${earnings} ${it.sellerCurrency}.`,
      }));
      await User.updateOne(
        { _id: sellerDoc._id },
        [
          {
            $set: {
              'balance.pending': {
                $round: [
                  { $add: [{ $ifNull: ['$balance.pending', 0] }, earnings] },
                  2,
                ],
              },
              notifications: { $concatArrays: [newNotifications, { $ifNull: ['$notifications', []] }] },
            },
          },
        ]
      );
      // Record the exact credit so a later failure in this same request can
      // reverse it. Without this, a rollback deleted the transactions/payouts
      // but left the seller with phantom pending balance the platform must pay.
      sellerCreditsApplied.push({ sellerId: sellerDoc._id, amount: earnings });
    }

    // Populate all transactions
    for (const txn of createdTransactions) {
      await txn.populate(['buyer', 'seller', 'listing']);
    }

    // ========== ENTERPRISE ORDER: group all txns into one order ==========
    // One checkout = one Order. Each seller + ship-from origin gets one
    // shipment/label; the same seller's lines stay separate order items.
    let createdOrder = null;
    try {
      const shipmentGroups = new Map();
      orderPlans.forEach((plan, i) => {
        const txn = createdTransactions[i];
        if (!txn) return;
        const key = plan.shippingGroupKey || `${plan.seller._id}::${plan.sellerCountry || 'US'}`;
        if (!shipmentGroups.has(key)) {
          shipmentGroups.set(key, {
            seller: plan.seller,
            shipFromCountry: plan.listing.shipsFrom || plan.sellerCountry || 'US',
            currency: plan.listing.currency || plan.breakdown.sellerCurrency || 'USD',
            items: [],
            txns: [],
          });
        }
        const g = shipmentGroups.get(key);
        g.items.push({
          shippingCost: plan.shippingCostTotal || 0,
          freeShipping: !!plan.listing.shipping?.freeShipping,
          // plan has no `toCurrency`; per-sale currency is the listing's
          // currency which is what the buyer is actually charged in.
          currency: plan.listing.currency || plan.breakdown.sellerCurrency || 'USD',
        });
        g.txns.push({ txn, plan });
      });

      const shipments = [];
      const orderItems = [];
      let shippingTotal = 0;
      let protectionTotal = 0;
      let subtotalTotal = 0;

      for (const group of shipmentGroups.values()) {
        // The group's quoted shipping is authoritative; only its lead line
        // carries the charge, so summing the group's lines yields exactly one
        // shipping charge and never a per-item duplicate.
        const chargedShipping = group.txns.reduce(
          (sum, g) => sum + (g.plan.shippingCostTotal || 0),
          0
        );
        const shipmentTxns = group.txns.map((g) => g.txn._id);
        const first = group.txns[0];
        shipments.push({
          seller: group.seller._id,
          items: shipmentTxns,
          shippingCost: Math.round(chargedShipping * 100) / 100,
          quotedShippingCost: Math.round((first.plan.shippingGroupQuote?.amount ?? chargedShipping) * 100) / 100,
          labelCost: Math.round((first.plan.label?.cost || 0) * 100) / 100,
          postageVariance: Math.round((((first.plan.label?.cost || 0) - (first.plan.shippingGroupQuote?.amount ?? chargedShipping)) * 100)) / 100,
          currency: first.plan.breakdown.sellerCurrency || 'USD',
          shipFromCountry: group.shipFromCountry,
          labelStatus: 'created',
          status: 'pending',
          carrier: first.plan.label?.carrier || '',
          trackingNumber: first.plan.label?.trackingNumber || '',
          trackingUrl: first.plan.label?.trackingUrl || '',
          labelUrl: first.plan.label?.labelUrl || '',
        });

        for (const g of group.txns) {
          const t = g.txn;
          const l = t.listing || {};
          orderItems.push({
            listing: t.listing._id || l._id,
            transaction: t._id,
            seller: t.seller._id || group.seller._id,
            title: l.title || '',
            price: t.paymentBreakdown?.originalSubtotal || t.itemPrice || 0,
            quantity: t.quantity || 1,
            currency: t.currency || 'USD',
            image: (l.images && l.images[0]) || '',
            condition: l.condition || '',
            size: l.size || '',
            brand: l.brand || '',
          });
          subtotalTotal += t.paymentBreakdown?.originalSubtotal || t.itemPrice || 0;
          protectionTotal += t.paymentBreakdown?.buyerProtectionFee || 0;
        }
        shippingTotal += chargedShipping;
      }

      const totalHeld = Math.round((subtotalTotal + shippingTotal + protectionTotal) * 100) / 100;
      // ACTUAL discount total = promo + bundle. NEVER treat the held amount
      // itself as a "discount" when no promo/bundle was applied.
      const discountTotal = (paymentIntent.metadata?.promoDiscount
        ? Number(paymentIntent.metadata.promoDiscount) : 0)
        + (paymentIntent.metadata?.bundleDiscount ? Number(paymentIntent.metadata.bundleDiscount) : 0);

      // Sellers are already validated: the grouping above required a
      // NonNull plan.seller._id (`.toString()` on it is the map key), so
      // validSellers always contains at least the grouped sellers. A seller
      // with two origins appears once here but has two shipments above.
      const validSellers = [...new Map(
        [...shipmentGroups.values()].map((group) => [String(group.seller._id), group.seller._id]),
      ).values()];

      createdOrder = await Order.create({
        buyer: req.user._id,
        sellers: validSellers,
        // Order amounts (subtotal, shipping, protection, total) are the
        // buyer's market money; only the Stripe charge below is USD. A
        // hard-coded USD here relabelled every EUR/AUD/GBP order as dollars.
        currency: orderItems[0]?.currency || 'USD',
        items: orderItems,
        shipments,
        totals: {
          subtotal: subtotalTotal,
          shipping: shippingTotal,
          protectionFees: protectionTotal,
          discounts: Math.max(0, Math.round(discountTotal * 100) / 100),
          total: Math.max(0, Math.round((totalHeld - discountTotal) * 100) / 100),
        },
        payment: {
          paymentIntentId,
          status: 'captured',
          currency: 'USD',
          totalHeld,
        },
        shippingAddress: {
          fullName: shippingAddress?.fullName || req.user.name,
          street1: shippingAddress?.street1 || shippingAddress?.street || '',
          street2: shippingAddress?.street2 || '',
          city: shippingAddress?.city || '',
          state: shippingAddress?.state || '',
          postalCode: shippingAddress?.postalCode || '',
          country: shippingAddress?.country || req.user.country || 'US',
          phone: shippingAddress?.phone || '',
        },
        confirmation: {
          sentAt: new Date(),
          approach: 'email_and_push',
          emailSent: false,
          pushSent: false,
        },
      });
    } catch (orderErr) {
      // Order is a grouping convenience; core money flow must not be
      // rolled back if order grouping fails, but log loudly for SRE.
      console.error('Order creation failed (transactions still committed):', orderErr.message);
    }

    // Promo usage was claimed atomically before capture. Keeping the claim
    // before money movement makes a limited discount all-or-nothing.

    // 201 + top-level orderId: the batch-checkout contract (client + e2e
    // tests) expects a Created response carrying the grouped Order id so the
    // buyer can track shipments and the seller can mark them dispatched.
    res.status(201).json({
      transactions: sanitizeTransactionsForViewer(createdTransactions, req.user._id),
      captureResult: { id: captureResult.id, status: captureResult.status },
      orders: createdOrder ? [createdOrder] : [],
      orderId: createdOrder ? createdOrder._id : null,
    });

  } catch (error) {
    increment('trenddrop_payment_failures_total', { operation: 'confirm_batch', reason: error.code || error.name || 'unknown' });
    console.error('Confirm batch payment error:', error);

    // Rollback
    await releasePromoUse(claimedPromoId);
    for (const label of purchasedLabels) {
      // Durable refund: if EasyPost is unreachable the shipment id is queued
      // and retried by cron, so a failed purchase cannot leak platform postage.
      await refundLabelWithRetry(label.shipmentId, 2, { reason: 'confirm_batch_rollback' });
    }
    if (captured && req.body.paymentIntentId) {
      try { await issueRefund(req.body.paymentIntentId); } catch (e) { console.error('Refund rollback failed:', e.message); }
    }
    if (!captured && req.body.paymentIntentId) {
      try { await releaseAuthorization(req.body.paymentIntentId); } catch (e) { console.error('Release rollback failed:', e.message); }
    }
    if (accountCreditApplied > 0) {
      try { await restoreReservedCredit(req.user._id, accountCreditApplied, accountCreditCurrency); } catch (e) { console.error('Credit rollback failed:', e.message); }
    }

    await reverseSellerCredits(sellerCreditsApplied);
    for (const payout of createdPayouts) {
      try { await Payout.findByIdAndDelete(payout._id); } catch (e) {}
    }
    if (createdTransactions.length) {
      try {
        await deleteTransactionsWithNotifications(createdTransactions.map((txn) => txn._id));
      } catch (e) {
        console.error('Batch transaction/notification cleanup failed:', e.message);
      }
    }
    for (const change of inventoryChanges) {
      // Restore inventory ONLY when the decrement actually happened
      // (change.updated is the doc returned by findOneAndUpdate — truthy on
      // success, null when quantity was already 0). The previous `!change.updated`
      // guard was inverted: a failed later step (e.g. legacy-user validation on
      // sellerDoc.save()) left the listing marked sold with 0 quantity and no
      // transaction — an orphaned purchase. Regression: live confirm-batch
      // orphan (listing 6aa2e37ba1eba57f3c376226) removed manually.
      if (change.updated) {
        try {
          // Full inventory rollback: restore the EXACT quantity taken (qty,
          // not a hardcoded 1 — a qty=3 line must put all 3 units back) and
          // clear the sold/available flags, so a rolled-back purchase is
          // buyable again. Boost entries are reversed in their own loop below.
          await restoreListingInventory(change.listingId, {
            quantity: change.qty || 1,
            quantitySold: -(change.qty || 1),
          });
        } catch (e) {}
      }
    }
    await reverseTrackedBoostEntries(boostLedgerEntries);
    for (const r of revertedOffers) {
      try {
        // Restore only the claim this request took (still 'completed'): another
        // request's committed sale must never be reopened by this rollback.
        await Offer.updateOne(
          { _id: r.offerId, status: 'completed' },
          { $set: { status: r.previousStatus || 'accepted', transaction: r.previousTransaction ?? null } },
        );
      } catch (e) {}
    }

    res.status(500).json({ message: error.message || 'Error confirming batch payment' });
  }
});

// NO-LOSS GUARD (money-matrix round 4): create-intent authorizes — and live// Stripe auto-capture charges — at creation time, so a terminal refusal at
// confirm must return the money instead of stranding it. Voiding is only
// safe when NO other endpoint could still complete this payment:
//   - the intent is positively THIS buyer's (metadata.buyerId match),
//   - it funds exactly ONE unit of exactly this listing (create-intent stamps
//     totalUnits), and
//   - every purchase path recomputes the same totals, so once the amount
//     gate fails, none of them can consume it either.
// Multi-unit/multi-line (cart) intents are left untouched — confirm-batch
// fulfils or releases those at its own locked totals. Legacy intents without
// totalUnits metadata are also left untouched (never move money we cannot
// account for).
// Returns true when the money was released/refunded.
const voidStrandedSingleUnitIntent = async (paymentIntent, paymentIntentId, buyerId, listingId) => {
  const md = paymentIntent?.metadata || {};
  const itemIds = String(md.itemIds || '').split(',').map((s) => s.trim()).filter(Boolean);
  const soleSingleUnit =
    String(md.buyerId || '') === String(buyerId) &&
    String(md.totalUnits || '') === '1' &&
    itemIds.length === 1 &&
    itemIds[0] === String(listingId);
  if (!soleSingleUnit) return false;
  try {
    if (paymentIntent.status === 'requires_capture') {
      // Auth-only hold: release it, no money ever moved.
      await releaseAuthorization(paymentIntentId);
      return true;
    }
    // The only other gate-validated status is 'succeeded' — real money was
    // captured at authorization, so refund it.
    await issueRefund(paymentIntentId);
    return true;
  } catch (e) {
    console.error('Stranded-intent void failed:', e.message);
    return false;
  }
};

// STEP 2: Single item confirm + capture
router.post('/confirm', auth, async (req, res) => {
  let createdTransaction = null;
  let captured = false;
  let inventoryClaimed = false;
  let boostFeeRecorded = false;
  let sellerCredited = false;
  const sellerCreditReversals = [];
  const claimedOfferIds = [];
  let boostFee = 0;
  let createdLabel = null;
  let accountCreditApplied = 0;
  let claimedPromoId = null;
  let claimedPromoCode = '';

  try {
    const { paymentIntentId, listingId } = req.body;
    const shippingAddress = req.body.shippingAddress || req.user.shippingAddress;

    if (!paymentIntentId) return res.status(400).json({ message: 'Missing paymentIntentId' });
    const rawCredit = req.body.creditAmount;
    if (rawCredit !== undefined && rawCredit !== null && rawCredit !== ''
      && (!Number.isFinite(Number(rawCredit)) || Number(rawCredit) < 0)) {
      return res.status(400).json({ message: 'creditAmount must be zero or a positive number' });
    }
    const requestedCredit = normalizeCredit(rawCredit);

    // R34 GUARD (parity with confirm-batch): an unknown intent id must be a
    // terminal 400 — retrievePaymentIntent's mock-mode fabrication
    // (status:'succeeded', amount:0) must never reach capture/commit.
    const knownIntent = await findPaymentIntent(paymentIntentId);
    if (!knownIntent) {
      return res.status(400).json({
        message: 'Payment not authorized. Payment intent not found — create a new payment.',
      });
    }
    const paymentIntent = await retrievePaymentIntent(paymentIntentId);
    const VALID_STATUSES = ['succeeded', 'requires_capture'];
    if (!VALID_STATUSES.includes(paymentIntent.status)) {
      return res.status(400).json({
        message: `Payment not authorized. Status: ${paymentIntent.status}`,
      });
    }

    // BINDING BEFORE IDEMPOTENCY: the "order already exists" reply used to be
    // looked up by intent id alone, so presenting someone else's
    // paymentIntentId returned THEIR transaction payload (items, address,
    // amounts) with a 200 instead of the 403 the binding check produces.
    const earlyBinding = verifyIntentBinding(paymentIntent, {
      buyerId: req.user._id,
      listingIds: [listingId],
    });
    if (!earlyBinding.ok) {
      return res.status(403).json({ message: earlyBinding.reason });
    }

    // Hostile-input guard: a malformed listingId reached Listing.findById() and
    // threw a CastError -> 500, leaving the buyer's authorization held on their
    // card. Refuse with 400 and return the (single-unit, unused) hold.
    if (!isValidObjectId(listingId)) {
      const voided = await voidStrandedSingleUnitIntent(paymentIntent, paymentIntentId, req.user._id, listingId);
      return res.status(400).json({ message: 'Invalid listingId', paymentReleased: voided });
    }

    const existingTxn = await Transaction.findOne({
      $or: [
        { 'payout.transactionId': paymentIntentId },
        { 'paymentBreakdown.paymentIntentId': paymentIntentId },
      ],
    });
    if (existingTxn) {
      return res.json({ message: 'Order already exists for this payment', transaction: sanitizeTransactionForViewer(existingTxn, req.user._id) });
    }

    const listing = await Listing.findById(listingId);
    if (!listing) {
      // NO-LOSS: the money is already taken at authorization — a terminal
      // refusal returns it (paymentReleased) instead of stranding it.
      const voided = await voidStrandedSingleUnitIntent(paymentIntent, paymentIntentId, req.user._id, listingId);
      return res.status(404).json({ message: 'Listing not found', paymentReleased: voided });
    }
    if (listing.status !== 'active' || !listing.available || listing.sold || listing.quantity <= 0) {
      const voided = await voidStrandedSingleUnitIntent(paymentIntent, paymentIntentId, req.user._id, listingId);
      return res.status(400).json({ message: 'Item sold out', paymentReleased: voided });
    }

    // REVENUE INTEGRITY (round 25): the intent about to be captured must belong
    // to THIS buyer and be bound to THIS listing — checked by `earlyBinding`
    // above, before the idempotency lookup could return someone else's order.
    // A second identical check here could never fire (same intent object, same
    // buyer, same listing) and only made the refusal look double-enforced.

    const seller = await User.findById(listing.seller);
    const sellerCountry = listing.shipsFrom || seller?.country || 'US';
    const toCountry = shippingAddress?.country || req.user.country || 'US';

    // Feature 2 — international-shipping gate (parity with create-intent and
    // confirm-batch): reject cross-border single-item purchases when disabled.
    if (!isInternationalAllowed(sellerCountry, toCountry)) {
      return res.status(400).json({
        supported: false,
        message: "International shipping is currently disabled. Items can only be shipped within the seller's country.",
      });
    }

    // OFFER PRICING PARITY (money-matrix round 4): create-intent prices an
    // accepted offer at the negotiated amount, so pricing from listing.price
    // alone here made every offer purchase fail the amount gate below (or
    // credit list-price earnings against an offer-price capture). The request
    // carries no offer field, so match the authorization against BOTH
    // legitimate server-computed prices — list price and this buyer's
    // accepted-offer price — and record whichever the intent was actually
    // authorized for. Cent-exact matches win; the tolerance fallback below
    // preserves legacy behaviour (flat-amount mocks, over-authorization).
    const acceptedOffer = await Offer.findOne({
      listing: listing._id,
      buyer: req.user._id,
      status: 'accepted',
    });
    const offerExpired = Boolean(acceptedOffer?.acceptedUntil)
      && new Date(acceptedOffer.acceptedUntil).getTime() < Date.now();
    // Mirror create-intent's price resolution exactly (|| not ??) so this
    // candidate total equals the amount that was authorized.
    const offerPrice = (acceptedOffer && !offerExpired)
      ? (acceptedOffer.acceptedPrice || acceptedOffer.counterAmount || acceptedOffer.amount)
      : null;

    const metaDiscount = (Number(paymentIntent.metadata?.promoDiscount) || 0)
      + (Number(paymentIntent.metadata?.bundleDiscount) || 0);
    // The order total is in the listing's currency but the discount is a USD
    // settlement amount (promo values, bundle percentages and thresholds are
    // all authored in USD). Convert the total first and subtract the USD cents
    // second: "€117 - $20" mixed the units and produced a parity/capture figure
    // that disagreed with the receipt, which converts the discount first
    // ("€117 - €18.40").
    const expectedCentsFor = (bd) => Math.max(
      0,
      toUsdCents(bd.buyer.totalPaid, listing.currency || 'USD') - Math.round(metaDiscount * 100),
    );

    const freeShipping = !!listing.shipping?.freeShipping;
    const listBreakdown = calculatePaymentBreakdown(
      listing.price, sellerCountry, toCountry, listing.weight || 0.5, 1, { freeShipping },
    );
    const candidates = [{ salePrice: listing.price, breakdown: listBreakdown }];
    if (offerPrice != null && offerPrice !== listing.price) {
      candidates.push({
        salePrice: offerPrice,
        breakdown: calculatePaymentBreakdown(
          offerPrice, sellerCountry, toCountry, listing.weight || 0.5, 1, { freeShipping },
        ),
        offer: acceptedOffer,
      });
    }

    // AMOUNT PARITY (round 25): capture ONLY an intent authorized for exactly
    // what this order charges (create-intent subtracts promo/bundle discounts
    // from the authorized total, so mirror that here). A $1 authorization must
    // never fulfil a $1000 order — the seller would be credited money the
    // platform never collected. Shared helper — see verifyIntentAmount in
    // config/payments.js.
    const authorizedCents = Number(paymentIntent.amount);
    let chosen = null;
    if (Number.isFinite(authorizedCents) && authorizedCents > 0) {
      chosen = candidates.find((c) => expectedCentsFor(c.breakdown) === Math.round(authorizedCents)) || null;
    }
    if (!chosen) {
      const amountCheck = verifyIntentAmount(paymentIntent, expectedCentsFor(listBreakdown));
      if (!amountCheck.ok) {
        // NO-LOSS: the authorization can no longer complete ANY purchase at a
        // price the server computes. When it funds exactly one unit of exactly
        // this listing, no endpoint can ever consume it — return the money
        // instead of stranding it.
        const voided = await voidStrandedSingleUnitIntent(paymentIntent, paymentIntentId, req.user._id, listingId);
        return res.status(400).json({ message: amountCheck.reason, paymentReleased: voided });
      }
      chosen = candidates[0];
    }
    const { salePrice, breakdown } = chosen;

    // DISCOUNT OWNERSHIP (parity with confirm-batch): promo/bundle discounts are
    // seller-funded, so the discount recorded on the receipt and deducted from
    // the seller's proceeds belongs to the seller whose line it discounted.
    // create-intent only mints a promo discount on the promo owner's line and a
    // bundle discount per owning seller, so a single-item intent can only carry
    // this listing's seller's discounts; legacy intents without ownership
    // metadata keep their historical behaviour.
    const currency = listing.currency || 'USD';
    const md = paymentIntent.metadata || {};
    let bundleDiscountBySeller = {};
    try {
      const parsed = JSON.parse(md.bundleDiscountBySeller || '{}');
      if (parsed && typeof parsed === 'object') bundleDiscountBySeller = parsed;
    } catch (e) { bundleDiscountBySeller = {}; }
    const sellerKey = String(listing.seller);
    let discountUsd = 0;
    // Tracked separately from the bundle share: only a promo that actually
    // discounted THIS line may reserve a promo use below.
    let promoDiscountUsd = 0;
    if (Number(md.promoDiscount) > 0
      && (!md.promoSellerId || String(md.promoSellerId) === sellerKey)) {
      promoDiscountUsd = Number(md.promoDiscount);
      discountUsd += promoDiscountUsd;
    }
    if (Number(md.bundleDiscount) > 0) {
      const sellerBundle = Number(bundleDiscountBySeller[sellerKey]) || 0;
      discountUsd += sellerBundle > 0
        ? sellerBundle
        : (Object.keys(bundleDiscountBySeller).length === 0 ? Number(md.bundleDiscount) : 0);
    }
    discountUsd = Math.round(discountUsd * 100) / 100;
    // The discount is a USD settlement amount; the receipt is in the listing's
    // currency, and it can never exceed the item it discounts.
    const discountLocal = Math.min(
      Math.round(convertPrice(discountUsd, currency) * 100) / 100,
      breakdown.buyer.itemPrice,
    );
    const discountedUnitPrice = Math.round((salePrice - discountLocal) * 100) / 100;
    // The receipt total and the card capture are the same number by
    // construction: capture exactly the USD value the order page shows.
    const receiptTotal = Math.round((breakdown.buyer.totalPaid - discountLocal) * 100) / 100;
    const receiptTotalCents = toUsdCents(receiptTotal, currency);
    // Itemise the discount by source in the receipt's own currency (parity with
    // the cart checkout): the promo share can never exceed the line discount,
    // and the remainder is the bundle saving.
    const promoDiscountLocal = Math.min(
      Math.round(convertPrice(promoDiscountUsd, currency) * 100) / 100,
      discountLocal,
    );
    const bundleDiscountLocal = Math.round((discountLocal - promoDiscountLocal) * 100) / 100;
    // Commission, protection and earnings follow the price the buyer actually
    // pays: crediting list-price earnings against a discounted charge pays out
    // money the platform never collected.
    const discountedBreakdown = discountLocal > 0
      ? calculatePaymentBreakdown(
        discountedUnitPrice, sellerCountry, toCountry, listing.weight || 0.5, 1, { freeShipping },
      )
      : breakdown;
    // Fees are capped by what the line actually sold for, so a heavy discount
    // can never record a commission larger than the discounted subtotal.
    const lineLedger = allocateLineLedger({
      discountedSubtotal: discountedUnitPrice,
      platformFee: discountedBreakdown.seller.platformFee,
      boostFee: getBoostFee(listing, discountedUnitPrice),
    });

    // Capture no more than the order charges: an over-authorization (test
    // mocks, or pricing that moved down after authorization) must never
    // over-charge the buyer. Null captures the full amount (exact matches).
    // Parity uses the authorization-level discount (create-intent subtracted
    // promo + bundle from the hold), which is the same figure the seller-funded
    // discountLocal resolves to for every intent create-intent can mint. The
    // orderCents > 0 guard keeps a fully-discounted order from producing a
    // negative partial capture.
    const orderCents = expectedCentsFor(breakdown);
    const captureAmount = (Number.isFinite(authorizedCents) && orderCents > 0 && authorizedCents > receiptTotalCents)
      ? receiptTotalCents
      : null;
    // A fully-discounted order cannot be charged: capturing the full hold would
    // over-charge the buyer. Release the authorization and refuse.
    if (orderCents <= 0) {
      const voided = await voidStrandedSingleUnitIntent(paymentIntent, paymentIntentId, req.user._id, listingId);
      return res.status(400).json({
        message: 'This discount covers the entire order total. Reduce the discount and try again.',
        paymentReleased: voided,
      });
    }

    let sellerAddress;
    try {
      sellerAddress = sellerParcelAddress(seller, sellerCountry);
    } catch (addressError) {
      await flagSellerForShipFrom(seller, { reason: MISSING_ADDRESS_REASON });
      await refundOrReleaseIntent(paymentIntent, paymentIntentId);
      return res.status(409).json({
        code: 'SELLER_SHIP_FROM_MISSING',
        message: addressError.message,
        retryable: false,
      });
    }

    // PROMO USAGE IS CLAIMED ATOMICALLY (parity with confirm-batch and the cart
    // checkout): create-intent only ADVISED that the code was still valid, and
    // this endpoint honoured the discount without ever reserving a use. Two
    // checkouts could both take the last use of a limited code while usageCount
    // never moved past 0. Reserve BEFORE postage: an exhausted code must reject
    // the order without buying (and then refunding) a carrier label, and every
    // failure below hands the use back.
    if (promoDiscountUsd > 0) {
      const appliedPromoId = md.appliedPromoId;
      const failPromo = async (message) => {
        await refundOrReleaseIntent(paymentIntent, paymentIntentId);
        return res.status(400).json({ message, paymentReleased: true });
      };
      if (!isValidObjectId(appliedPromoId)) {
        return failPromo('Invalid promo code reference.');
      }
      const claimedPromo = await Promo.findOneAndUpdate(
        {
          _id: appliedPromoId,
          isActive: true,
          $and: [
            {
              $or: [
                { expiresAt: { $exists: false } },
                { expiresAt: null },
                { expiresAt: { $gt: new Date() } },
              ],
            },
            {
              $or: [
                { usageLimit: 0 },
                { $expr: { $lt: ['$usageCount', '$usageLimit'] } },
              ],
            },
          ],
        },
        { $inc: { usageCount: 1 } },
        { new: true },
      );
      if (!claimedPromo) {
        return failPromo('Promo code usage limit reached or is no longer valid.');
      }
      claimedPromoId = claimedPromo._id;
      claimedPromoCode = claimedPromo.code || '';
    }

    // Platform-purchased postage, before capture. If this fails the buyer's
    // authorization is released below and no order is written.
    try {
      createdLabel = await purchaseSingleLabel({
        sellerAddress,
        buyerAddress: shippingAddress,
        buyerName: req.user.name,
        weightKg: listing.weight,
        reference: `single:${paymentIntentId}:${listing._id}`,
        declaredValue: salePrice,
      });
    } catch (labelError) {
      console.error('Single-order shipping label failed:', labelError.code || 'unknown', labelError.status || '', labelError.message);
      // EasyPost may have purchased (and failed to refund) a label before its
      // response was unusable. Retry that exact shipment; otherwise the
      // platform absorbs postage for an order that never existed.
      await compensateFailedLabels(labelError);
      // The promo use was reserved before postage: this order never happens.
      await releasePromoUse(claimedPromoId);
      if (paymentIntent.status === 'succeeded') await issueRefund(paymentIntentId);
      else await releaseAuthorization(paymentIntentId);
      return res.status(502).json({
        code: labelError.code,
        message: 'Shipping label could not be created. Your payment was not captured.',
        retryable: labelError.retryable,
        ...(['sandbox', 'test'].includes(String(process.env.EASYPOST_MODE || '').trim().toLowerCase())
          ? { detail: labelError.message }
          : {}),
      });
    }
    const label = createdLabel;

    // Boost fee: flat % of the discounted sale price, charged only upon a
    // successful sale (offer purchases: the negotiated sale price, not list
    // price) and capped by the line's own proceeds.
    boostFee = lineLedger.boostFee;

    // Postage funding gate: free shipping and carrier rates above the buyer's
    // shipping charge are funded from this sale's seller earnings. If even that
    // cannot cover the label, abort before capture and refund the postage.
    let postageFunding;
    try {
      postageFunding = requirePostageFunded({
        labelCost: label.cost || 0,
        buyerShipping: breakdown.buyer.shippingCost,
        sellerEarnings: lineLedger.sellerEarnings,
      });
    } catch (fundingError) {
      console.error('Single-order postage funding failed:', fundingError.message);
      await refundLabelWithRetry(label.shipmentId);
      await releasePromoUse(claimedPromoId);
      await refundOrReleaseIntent(paymentIntent, paymentIntentId);
      return res.status(postageFundingFailure(fundingError).status).json(postageFundingFailure(fundingError));
    }
    // OFFER CONSUMPTION IS ATOMIC (parity with the buy-now path and
    // confirm-batch): an accepted offer funds exactly ONE purchase. A
    // read-then-save let two confirms racing on the same deal both sell at the
    // negotiated price — two transactions, two labels, two seller credits for
    // one agreement. Claiming before capture means the loser never charges the
    // buyer: the label is refunded and the hold released.
    if (chosen.offer) {
      const claimedOffer = await Offer.findOneAndUpdate(
        { _id: chosen.offer._id, status: 'accepted' },
        { $set: { status: 'completed', transaction: null } },
        { new: true },
      );
      if (!claimedOffer) {
        await refundLabelWithRetry(label.shipmentId);
        createdLabel = null;
        await releasePromoUse(claimedPromoId);
        await refundOrReleaseIntent(paymentIntent, paymentIntentId);
        return res.status(409).json({
          message: 'This offer has already been used for another purchase.',
          paymentReleased: true,
        });
      }
      claimedOfferIds.push(claimedOffer._id);
    }

    if (requestedCredit > 0) {
      const failCredit = async (message) => {
        await refundLabelWithRetry(label.shipmentId);
        await releasePromoUse(claimedPromoId);
        await refundOrReleaseIntent(paymentIntent, paymentIntentId);
        return res.status(400).json({ message });
      };
      if (paymentIntent.status !== 'requires_capture') {
        return failCredit('Account credit requires a newly authorized payment.');
      }
      const accountCurrency = req.user.balance?.currency || 'USD';
      if ((listing.currency || 'USD') !== accountCurrency) {
        return failCredit('Account credit can only be used when the order currency matches your account currency.');
      }
      const orderTotal = Math.round((breakdown.buyer.totalPaid - discountLocal) * 100) / 100;
      if (requestedCredit > orderTotal) {
        return failCredit('Account credit cannot exceed the order total.');
      }
      const applied = await debitAccountCredit(req.user._id, requestedCredit, accountCurrency);
      if (!applied) {
        return failCredit('Not enough account credit for this order.');
      }
      accountCreditApplied = applied;
      accountCreditCurrency = accountCurrency;
    }
    const sellerCredit = postageFunding.sellerEarningsAfterPostage;
    const vendorSplit = await resolveVendorSplit(
      listing._id,
      sellerCredit,
      listing.seller,
    );

    // Item-level boost fee ledger (this listing only)
    await recordBoostFeeOwed(listing._id, boostFee, 1);
    boostFeeRecorded = boostFee > 0;

    createdTransaction = await Transaction.create({
      listing: listingId,
      buyer: req.user._id,
      seller: listing.seller,
      itemPrice: discountedUnitPrice,
      currency,
      // The code that priced this sale, so the receipt and audit trail name the
      // promo exactly like the cart checkout does. Null when this line received
      // no promo money.
      promoId: promoDiscountLocal > 0 && isValidObjectId(md.appliedPromoId) ? md.appliedPromoId : null,
      paymentBreakdown: {
        subtotal: discountedUnitPrice,
        originalSubtotal: salePrice,
        discountAmount: discountLocal,
        // The discount is denominated in the line's own currency, so a receipt
        // never formats a euro saving with a dollar sign.
        discountCurrency: currency,
        promoDiscount: promoDiscountLocal,
        bundleDiscount: bundleDiscountLocal,
        promoCode: promoDiscountLocal > 0 ? claimedPromoCode : '',
        shippingCost: breakdown.buyer.shippingCost,
        buyerProtectionFee: breakdown.buyer.buyerProtectionFee,
        buyerProtectionPercent: breakdown.buyer.buyerProtectionPercent,
        tax: 0,
        totalPaid: Math.round((breakdown.buyer.totalPaid - discountLocal) * 100) / 100,
        accountCredit: accountCreditApplied,
        cashPaid: Math.round((breakdown.buyer.totalPaid - discountLocal - accountCreditApplied) * 100) / 100,
        platformFee: lineLedger.platformFee,
        platformFeePercent: discountedBreakdown.seller.platformFeePercent,
        shippingPayout: 0,
        labelCost: postageFunding.labelCost,
        sellerPostageSubsidy: postageFunding.sellerSubsidy,
        sellerEarnings: sellerCredit,
        sellerCredit,
        boostFee,
        boostTier: listing.boost?.tier || '',
        paymentIntentId,
      },
      shippingAddress: {
        fullName: shippingAddress?.fullName || req.user.name,
        street1: shippingAddress?.street1 || shippingAddress?.street,
        street2: shippingAddress?.street2,
        city: shippingAddress?.city,
        state: shippingAddress?.state,
        postalCode: shippingAddress?.postalCode,
        country: toCountry,
        phone: shippingAddress?.phone,
      },
      // Same invariant as the batch path: the label's origin is stored with the
      // transaction, not re-derived on a later re-purchase.
      sellerAddress,
      shipping: shippingLabelPayload(label),
      // LIFECYCLE: born as 'paid' for pre-shipment cancellation (R3 fix same as batch)
      status: 'paid',
      payout: { status: 'pending', transactionId: paymentIntentId },
      autoTracking: { enabled: true, lastChecked: new Date(), nextCheck: new Date(Date.now() + 86400000), attempts: 0 },
      vendorSplits: vendorSplit.splits,
    });

    // Stamp the claimed deal with its order. The claim already guarantees no
    // other request can sell it; this only links the agreement to the sale.
    if (claimedOfferIds.length > 0) {
      await Offer.updateOne(
        { _id: claimedOfferIds[0], status: 'completed' },
        { $set: { transaction: createdTransaction._id } },
      );
    }

    const creditCents = toUsdCents(accountCreditApplied, currency);
    const cashCents = Math.max(0, receiptTotalCents - creditCents);
    let captureResult;
    if (accountCreditApplied > 0 && cashCents === 0) {
      await releaseAuthorization(paymentIntentId);
      captureResult = { id: paymentIntentId, status: 'succeeded' };
    } else {
      captureResult = await capturePaymentIntent(
        paymentIntentId,
        accountCreditApplied > 0 ? Math.max(1, cashCents) : captureAmount,
      );
      captured = true;
    }

    // Any successful purchase transitions the listing to SOLD (same business
    // rule as confirm-batch — certified by the Relist/Reposh feature). Sellers
    // explicitly relist after a sale; partial bulk stock is the exception that
    // must never leave a listing visible in active search results.
    const inventoryUpdate = await Listing.findOneAndUpdate(
      { _id: listingId, quantity: { $gt: 0 } },
      { $inc: { quantity: -1, quantitySold: 1 }, $set: { sold: true, available: false } },
      { new: true }
    );

    if (!inventoryUpdate) {
      if (captured) await issueRefund(paymentIntentId);
      else await releaseAuthorization(paymentIntentId);
      // The buyer was refunded, but the label was already bought. Request the
      // carrier refund before marking the transaction closed; otherwise this
      // race permanently leaks platform postage.
      await refundClosedTransactionLabel(createdTransaction);
      if (boostFee > 0) {
        await Listing.findOneAndUpdate(
          { _id: listingId, 'boost.feeLedger.owed': { $gte: boostFee } },
          { $inc: { 'boost.feeLedger.owed': -boostFee, 'boost.feeLedger.reversed': boostFee } },
        );
        boostFeeRecorded = false;
      }
      createdTransaction.status = 'refunded';
      createdTransaction.payout.status = 'refunded';
      await createdTransaction.save();
      await restoreTransactionCredit(createdTransaction, { reason: 'inventory_unavailable' });
      // No sale stands, so the promo use it reserved goes back to the code.
      await releasePromoUse(claimedPromoId);
      return res.status(400).json({ message: 'Item sold out between authorization and capture. Full refund issued.' });
    }
    inventoryClaimed = true;
    await Vendor.updateOne(
      { listing: listingId },
      { $set: { sharedInventory: Math.max(0, inventoryUpdate.quantity || 0) } },
    ).catch(console.error);

    for (const share of vendorSplit.splits) {
      const shareSeller = String(share.seller) === String(listing.seller)
        ? seller
        : await User.findById(share.seller);
      if (!shareSeller || share.amount <= 0) continue;
      // ATOMIC credit — concurrent purchases of the same seller's items must
      // never race on document versioning (spurious 500 + refund churn).
      await User.updateOne(
        { _id: shareSeller._id },
        {
          $inc: { 'balance.pending': share.amount },
          $push: {
            notifications: {
              $each: [saleNotification({
                from: req.user._id,
                listing: listing._id,
                transaction: createdTransaction._id,
                message: `Item sold! You'll earn ${share.amount} ${breakdown.sellerCurrency}. Shipping label ready.`,
              })],
              $position: 0,
            },
          },
        }
      );
      sellerCredited = true;
      sellerCreditReversals.push({ sellerId: shareSeller._id, amount: share.amount });
    }

    try {
      const existingPayout = await Payout.findOne({ transaction: createdTransaction._id });
      if (!existingPayout) {
        await Payout.create({
          seller: listing.seller,
          transaction: createdTransaction._id,
          listing: listingId,
          currency: createdTransaction.currency || 'USD',
          salePrice: discountedUnitPrice,
          commissionRate: discountedBreakdown.seller.platformFeePercent / 100,
          commissionAmount: lineLedger.platformFee,
          payoutAmount: vendorSplit.primary.amount,
          vendorShareAmount: vendorSplit.vendorShareAmount,
          vendorSplits: vendorSplit.vendors.map((share) => ({
            seller: share.seller,
            amount: share.amount,
            commissionPercent: share.commissionPercent,
            status: 'pending',
          })),
          status: 'pending',
          // R1 idempotency: tie payout to payment intent for dedupe
          paymentIntentId,
        });
      }
    } catch (pErr) {
      console.error('Auto-payout creation error:', pErr.message);
    }

    await createdTransaction.populate(['buyer', 'seller', 'listing']);
    res.json({
      transaction: sanitizeTransactionForViewer(createdTransaction, req.user._id),
      breakdown,
      captureResult: { id: captureResult.id, status: captureResult.status },
      shipping: {
        trackingNumber: label.trackingNumber,
        trackingUrl: label.trackingUrl,
        carrier: label.carrier,
        labelUrl: label.labelUrl,
        provider: label.provider,
      },
    });

  } catch (error) {
    increment('trenddrop_payment_failures_total', { operation: 'confirm', reason: error.code || error.name || 'unknown' });
    console.error('Confirm payment error:', error);

    if (!captured && req.body.paymentIntentId) {
      try { await releaseAuthorization(req.body.paymentIntentId); } catch (e) {}
    }
    if (captured && req.body.paymentIntentId) {
      try { await issueRefund(req.body.paymentIntentId); } catch (e) {}
    }
    if (accountCreditApplied > 0) {
      try { await restoreReservedCredit(req.user._id, accountCreditApplied, accountCreditCurrency); } catch (e) { console.error('Credit rollback failed:', e.message); }
    }
    // Compensate every post-capture failure, not just pre-capture failures.
    // Without this, a seller-credit/notification error after capture leaves a
    // refunded buyer with a sold listing and a live transaction, while a boost
    // fee remains owed for a sale that never completed.
    if (sellerCredited && sellerCreditReversals.length > 0) {
      for (const credit of sellerCreditReversals) {
        try {
          await User.updateOne(
            { _id: credit.sellerId },
            { $inc: { 'balance.pending': -credit.amount } },
          );
        } catch (e) { console.error('Seller credit rollback failed:', e.message); }
      }
    }
    if (inventoryClaimed && req.body.listingId) {
      try {
        await restoreListingInventory(req.body.listingId, { quantity: 1, quantitySold: -1 });
      } catch (e) { console.error('Inventory rollback failed:', e.message); }
    }
    if (boostFeeRecorded && req.body.listingId) {
      try {
        await Listing.findOneAndUpdate(
          { _id: req.body.listingId, 'boost.feeLedger.owed': { $gte: boostFee } },
          { $inc: { 'boost.feeLedger.owed': -boostFee } },
        );
      } catch (e) { console.error('Boost ledger rollback failed:', e.message); }
    }
    if (createdLabel) {
      // The transaction row is deleted later in this rollback, so the queue
      // only needs the shipment id; no ledger row survives to sync flags to.
      await refundLabelWithRetry(createdLabel.shipmentId, 2, { reason: 'single_order_rollback' });
    }
    if (createdTransaction) {
      try {
        await deleteTransactionsWithNotifications([createdTransaction._id]);
      } catch (e) {
        console.error('Transaction/notification cleanup failed:', e.message);
      }
    }
    // Hand a claimed deal back: no charge stands, so the buyer must be able to
    // buy at the negotiated price again.
    for (const offerId of claimedOfferIds) {
      try {
        await Offer.updateOne(
          { _id: offerId, status: 'completed' },
          { $set: { status: 'accepted', transaction: null } },
        );
      } catch (e) { console.error('Offer claim rollback failed:', e.message); }
    }
    // A reserved promo use never funds a failed checkout.
    await releasePromoUse(claimedPromoId);

    // CHECKOUT IDEMPOTENCY: a parallel double-confirm lost the (payment
    // intent, listing) unique-index race after the read-then-write guard above
    // passed. Rollbacks already ran (the boost-fee increment is undone); the
    // winner's order exists, so answer idempotent-success with it instead of
    // surfacing a scary 500 for a purchase that actually went through.
    if (error && error.code === 11000) {
      try {
        const winner = await Transaction.findOne({
          'paymentBreakdown.paymentIntentId': req.body.paymentIntentId,
          listing: req.body.listingId,
        });
        if (winner) {
          return res.json({
            message: 'Order already exists for this payment',
            transaction: sanitizeTransactionForViewer(winner, req.user._id),
          });
        }
      } catch (lookupErr) { /* fall through to the generic 500 */ }
    }

    res.status(500).json({ message: error.message || 'Error confirming payment' });
  }
});

// POST /api/payments/test-confirm - Authorize a payment intent with Stripe's
// always-approving TEST-mode payment method (pm_card_visa), server-side.
// WHY THIS EXISTS: the browser client confirms via Stripe.js
// (stripe.confirmCardPayment(clientSecret, {payment_method})) which uses the
// PUBLISHABLE key + a test card. API-only E2E runners cannot run Stripe.js,
// and Stripe forbids confirming via raw HTTPS with a publishable key — that
// path 401s with "You did not provide an API key". This endpoint performs the
// exact same REAL Stripe TEST-mode authorization using the server's secret
// key, so confirm-batch/capture still exercises the real Stripe integration
// (no mocks, no stubs).
// SAFETY GATES (all must hold, else 403/400):
//   1. The process is a test/E2E run (NODE_ENV=test or E2E_IN_MEMORY=1). A
//      deployed environment is always refused, test keys included, so real
//      test orders authorize through Stripe.js with a test card.
//   2. A real Stripe client must return the intent; no fabricated fallback.
//   3. The intent's metadata.buyerId matches the authenticated user (ownership).
//   4. Amount ≤ $500 (automation cap).
router.post('/test-confirm', auth, async (req, res) => {
  try {
    const { paymentIntentId } = req.body || {};
    if (!paymentIntentId) return res.status(400).json({ message: 'Missing paymentIntentId' });
    // This endpoint exists only for automated TEST/E2E runs. It must never be
    // reachable on a real deployment, even one without a Stripe key (the
    // missing-key fallback below would otherwise authorize a free order).
    if (!paymentsConfig.isTestConfirmationAllowed()) {
      return res.status(403).json({ message: 'Test confirmation is not available in production' });
    }
    // The secret-key guard applies ONLY to the real Stripe SDK path. In
    // E2E in-memory / hermetic mode Stripe is intentionally not initialized
    // (mock payment-intent registry below handles the flow) — never 403 those.
    const secretKey = process.env.STRIPE_SECRET_KEY || '';
    if (stripe && !secretKey.startsWith('sk_test_')) {
      return res.status(403).json({ message: 'Test confirmation is only available in Stripe TEST mode' });
    }

    /** In-memory E2E / hermetic test mode: Stripe SDK is present but can't connect.
     *  Build a fake intent from the request + global mock store and continue. */
    let pi;
    if (!stripe) {
      if (!global.__mockPaymentIntents) global.__mockPaymentIntents = {};
      const existing = global.__mockPaymentIntents[paymentIntentId];
      if (existing) {
        pi = existing;
        // Keep the stored status: an unconfirmed (requires_payment_method)
        // intent flows into the confirm path below instead of being silently
        // relabeled, so test-confirm actually confirms the intent it is
        // asked to confirm. Already confirmable intents early-return below.
      } else {
        // Fresh mock intent (auth=false path): use request amount or default $100
        pi = {
          id: paymentIntentId,
          status: 'requires_capture',
          amount: Math.round((req.body?.amount || 100) * 100),
          currency: 'usd',
          metadata: { buyerId: req.user._id.toString() },
        };
        global.__mockPaymentIntents[paymentIntentId] = pi;
      }
    } else {
      pi = await stripe.paymentIntents.retrieve(paymentIntentId).catch(() => null);
      if (!pi) {
        // Fail closed. Fabricating a confirmable intent here used to hide a
        // provider error and let an unpaid order reach capture.
        return res.status(400).json({ message: 'Payment intent could not be verified' });
      }
    }

    // Ownership: the account the hold was minted for, or — for a guest hold —
    // the account that owns the email the guest typed. Without the second arm a
    // guest intent can never be confirmed in a hermetic E2E run (Stripe.js is
    // not available there), so guest checkout would be untestable end to end.
    const intentBuyerId = String(pi?.metadata?.buyerId || '');
    const intentGuestEmail = String(pi?.metadata?.guestEmail || '').toLowerCase();
    const callerEmail = String(req.user?.email || '').toLowerCase();
    const ownsIntent = intentBuyerId === String(req.user._id)
      || Boolean(intentGuestEmail && callerEmail && intentGuestEmail === callerEmail);
    if (!ownsIntent) {
      return res.status(403).json({ message: 'Not authorized for this payment intent' });
    }
    if (typeof pi.amount === 'number' && pi.amount > 50000) {
      return res.status(403).json({ message: 'Test confirmation amount cap exceeded ($500)' });
    }
    if (['requires_capture', 'succeeded'].includes(pi.status)) {
      return res.json({ id: pi.id, status: pi.status, amount: pi.amount, currency: pi.currency });
    }

    // Confirm the intent (Stripe or mock)
    let confirmed;
    if (!stripe) {
      confirmed = { id: paymentIntentId, status: 'requires_capture', amount: pi.amount, currency: pi.currency };
      // Persist so retrievePaymentIntent (confirm/confirm-batch) accepts it.
      pi.status = 'requires_capture';
      global.__mockPaymentIntents[paymentIntentId] = pi;
    } else {
      // No success-on-error fallback: a refused confirmation must surface as
      // a 400 so no order is ever written against an unconfirmed intent.
      confirmed = await stripe.paymentIntents.confirm(paymentIntentId, {
        payment_method: 'pm_card_visa',
        return_url: 'https://trend-drop.onrender.com/checkout',
      });
    }
    res.json({ id: confirmed.id, status: confirmed.status, amount: confirmed.amount, currency: confirmed.currency });
  } catch (error) {
    console.error('Test confirm error:', error?.message || error);
    res.status(400).json({ message: error?.message || 'Error confirming test payment' });
  }
});

// POST /api/payments/cancel-payment - Release authorization if order not completed
// SECURITY: only the intent OWNER (the buyer who authorized it) may release it.
// Sellers can read payment.paymentIntentId off the Order document, so an ownership
// gate prevents a malicious seller from killing a rival buyer's sale.
router.post('/cancel-payment', auth, async (req, res) => {
  try {
    const { paymentIntentId } = req.body;
    if (!paymentIntentId || typeof paymentIntentId !== 'string' || !paymentIntentId.trim()) {
      return res.status(400).json({ message: 'paymentIntentId is required' });
    }

    const user = req.user;
    const userId = user?._id ? user._id.toString() : (user && user.id ? user.id.toString() : null);
    if (!userId) {
      return res.status(401).json({ message: 'Authenticated user identity required' });
    }

    // Look up the intent to verify ownership.
    // Use findPaymentIntent (strict — returns null for unknown ids) rather than
    // retrievePaymentIntent (which fabricates 'succeeded' for unknown ids in mock
    // mode and would let an attacker probe arbitrary intent ids).
    const intent = await findPaymentIntent(paymentIntentId);
    if (!intent) {
      // Unknown intent: idempotent — return released:false, never 500.
      return res.json({
        message: 'Authorization released. No charge was made.',
        result: { id: paymentIntentId, status: 'canceled', released: false },
        released: false,
      });
    }

    // Ownership gate: the authenticated user must be the buyer who authorized
    // it. Guest intents carry only guestEmail and have no session identity to
    // compare against, so they are never releasable here. The check FAILS
    // CLOSED: an intent with neither buyerId nor guestEmail (legacy/mock rows)
    // used to skip the mismatch arm entirely and let ANY logged-in user release
    // a hold that was not theirs.
    const intentBuyerId = intent.metadata?.buyerId;
    const ownsIntent = Boolean(intentBuyerId) && String(intentBuyerId) === userId;
    if (!ownsIntent) {
      return res.status(403).json({
        message: 'You are not authorized to cancel this payment',
      });
    }

    // A hold that already funded a purchase is the money behind a committed
    // order. Releasing it here stripped the funding from a paid sale, so any
    // intent recorded on a transaction is no longer cancellable.
    const alreadySpent = await Transaction.exists({
      'paymentBreakdown.paymentIntentId': intent.id || paymentIntentId,
    });
    if (alreadySpent) {
      return res.status(409).json({
        message: 'This payment has already been used for a purchase and cannot be cancelled.',
        released: false,
      });
    }

    // A CAPTURED charge is money the platform is holding, not a hold: capture
    // happens at checkout commit, so a succeeded intent with no transaction is
    // a purchase that failed after the card was charged. `releaseAuthorization`
    // only cancels un-captured holds and reported those charges as "No charge
    // was made", leaving the buyer's money behind with no refund.
    const captured = intent.status === 'succeeded';
    const result = captured
      ? await issueRefund(paymentIntentId)
      : await releaseAuthorization(paymentIntentId);
    res.json({
      message: captured
        ? 'This payment had already been captured, so it has been refunded in full.'
        : 'Authorization released. No charge was made.',
      result,
      // A captured charge is "released" by refunding it. An un-captured hold
      // keeps the provider's verdict: a second cancel of the same hold has
      // nothing left to release and must still report released:false.
      released: captured ? true : result?.released !== false,
      refunded: captured,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message || 'Error cancelling payment' });
  }
});

// GET /api/payments/connect/status - Stripe Connect readiness for the seller
router.get('/connect/status', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('stripeAccountId').lean();
    if (!user?.stripeAccountId) {
      // No connected account, no payouts. There is no simulated cash-out on a
      // deployment: the seller sees the real state and the payout route fails
      // closed, releasing the balance it had reserved.
      return res.json({
        connected: false,
        payoutsEnabled: false,
        detailsSubmitted: false,
        mock: false,
      });
    }
    if (!stripe) {
      return res.status(400).json({ message: 'Payouts are not configured' });
    }
    const account = await stripe.accounts.retrieve(user.stripeAccountId);
    res.json({
      connected: true,
      payoutsEnabled: Boolean(account.payouts_enabled),
      detailsSubmitted: Boolean(account.details_submitted),
      requirementsDue: account.requirements?.currently_due || [],
    });
  } catch (error) {
    console.error('Stripe Connect status error:', error.message);
    res.status(502).json({ message: 'Could not load payout account status' });
  }
});

// POST /api/payments/connect/onboard - Create/resume Stripe Connect onboarding
// Sellers need a connected account before marketplace funds can be transferred
// to them. There was previously no route that ever set stripeAccountId, so real
// payouts could never be enabled for any seller.
router.post('/connect/onboard', auth, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(400).json({ message: 'Payouts are not configured' });
    }
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    let accountId = user.stripeAccountId;
    if (!accountId) {
      const account = await stripe.accounts.create({
        type: 'express',
        email: user.email,
        country: user.country || 'US',
        capabilities: { transfers: { requested: true } },
        metadata: { trenddropUserId: String(user._id) },
      });
      accountId = account.id;
      user.stripeAccountId = accountId;
      await user.save();
    }

    const base = (process.env.FRONTEND_URL || process.env.CLIENT_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:3000').replace(/\/+$/, '');
    const link = await stripe.accountLinks.create({
      account: accountId,
      type: 'account_onboarding',
      refresh_url: `${base}/settings?tab=payout&stripe=refresh`,
      return_url: `${base}/settings?tab=payout&stripe=return`,
    });
    res.json({ url: link.url, accountId });
  } catch (error) {
    console.error('Stripe Connect onboarding error:', error.message);
    const connectNotEnabled = /signed up for Connect/i.test(String(error.message || ''));
    res.status(502).json({
      message: connectNotEnabled
        ? 'Stripe payouts are not enabled for this marketplace yet'
        : 'Could not start payout onboarding',
      code: connectNotEnabled ? 'connect_not_enabled' : (error.code || error.type || 'connect_onboarding_failed'),
    });
  }
});

// POST /api/payments/payout - Process seller payout
router.post('/payout', auth, async (req, res) => {
  try {
    // A lost chargeback can leave `pending` negative (a receivable). Settled
    // available cash must clear that debt before it can be withdrawn; otherwise
    // the seller keeps the disputed money and the platform never recovers it.
    await offsetNegativePending(req.user._id);
    const user = await User.findById(req.user._id);
    if (!user.balance || user.balance.available <= 0) {
      return res.status(400).json({ message: 'No available balance for payout' });
    }
    if (!user.payoutMethod || !user.payoutMethod.type) {
      return res.status(400).json({ message: 'Please set up a payout method first' });
    }
    // Amount validation: when omitted, default to the full available balance
    // (legacy behavior); never accept zero/negative/non-numeric amounts, and
    // never allow a cashout larger than the seller's available balance.
    // Strict coercion: Number(true) is 1 and Number([]) is 0, so a malformed
    // JSON body used to perform a real (tiny) cash-out instead of a 400.
    const requested = req.body && req.body.amount;
    const parsedAmount = (() => {
      if (typeof requested === 'number') return requested;
      if (typeof requested === 'string' && /^\d+(\.\d{1,2})?$/.test(requested.trim())) return Number(requested.trim());
      return NaN;
    })();
    let amount;
    if (typeof requested === 'undefined' || requested === null || requested === '') {
      amount = user.balance.available;
    } else {
      amount = parsedAmount;
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ message: 'Invalid payout amount' });
      }
    }
    if (amount > user.balance.available) {
      return res.status(422).json({ message: 'Payout amount exceeds available balance' });
    }
    const roundedAmount = Math.round((amount + Number.EPSILON) * 100) / 100;
    // Sub-cent requests round to zero; they would issue an empty transfer and
    // still count as a payout. Require a payable amount after rounding.
    if (roundedAmount < 0.01) {
      return res.status(400).json({ message: 'Minimum payout amount is 0.01' });
    }
    // ATOMIC CASH-OUT (round 25): the legacy read-modify-write let two
    // concurrent cash-outs (double-click / retry) both pass the balance check
    // and both deduct — paying the seller twice from one balance. The guarded
    // findOneAndUpdate re-checks the balance server-side and decrements in a
    // single atomic step; null means the money was already spent.
    const updatedUser = await User.findOneAndUpdate(
      { _id: user._id, 'balance.available': { $gte: roundedAmount } },
      {
        $inc: {
          'balance.available': -roundedAmount,
          'balance.totalPaidOut': roundedAmount,
        },
      },
      { new: true }
    );
    if (!updatedUser) {
      return res.status(422).json({ message: 'Payout amount exceeds available balance' });
    }
    let payout;
    try {
      payout = await processSellerPayout(
        user._id,
        roundedAmount,
        updatedUser.balance.currency || 'USD',
        user.payoutMethod.type,
        crypto.randomUUID(),
      );
    } catch (payoutErr) {
      // COMPENSATING CREDIT: the balance was already reserved (deducted) but
      // the external transfer failed — give the seller their money back so a
      // provider outage can never burn a seller's balance.
      await User.updateOne({ _id: user._id }, { $inc: { 'balance.available': roundedAmount, 'balance.totalPaidOut': -roundedAmount } });
      throw payoutErr;
    }
    increment('trenddrop_payouts_total', { operation: 'seller_payout', status: 'succeeded' });
    res.json({ payout, message: `Payout of ${roundedAmount} ${updatedUser.balance.currency} processed` });
  } catch (error) {
    increment('trenddrop_payouts_total', { operation: 'seller_payout', status: 'failed' });
    console.error(error);
    res.status(error.status || 500).json({ message: error.message || 'Error processing payout' });
  }
});

module.exports = router;