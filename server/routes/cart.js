const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const Cart = require('../models/Cart');
const Listing = require('../models/Listing');
const Offer = require('../models/Offer');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const Promo = require('../models/Promo');
const { calculatePaymentBreakdown, releaseAuthorization, issueRefund } = require('../config/payments');
const { convertPrice, toUsdCents, toUsdAmount } = require('../config/currencies');
const { formatMoney } = require('../utils/money');
const {
  createShippingLabel,
  shippingLabelPayload,
} = require('../services/easypostService');
const { isValidObjectId } = require('../utils/validators');
const { allocateLineLedger } = require('../criticalRules');
const { refundLabelOrQueue } = require('../services/labelRefunds');
const { createPurchaseRollback } = require('../utils/purchaseRollback');
const { releasePromoUse } = require('../utils/promoUsage');
const { saleNotification } = require('../utils/saleNotification');
const { requirePostageFunded } = require('../utils/postageFunding');
// config/boost exports { boostConfig, ... }; requiring the module itself made
// BOOST_FEE_TIERS undefined, so every cart checkout of a boosted listing threw
// "Cannot read properties of undefined (reading 'elite')" and answered 500.
const { boostConfig } = require('../config/boost');
const { sellerParcelAddress } = require('../services/shippingPurchase');
const { buildShippingGroups, applyGroupShipping, quoteShippingGroup } = require('../utils/shippingGroups');
const { flagSellerForShipFrom, MISSING_ADDRESS_REASON } = require('../utils/sellerModeration');
// Viewer-aware transaction shaping: a cart receipt is a BUYER payload.
const { sanitizeTransactionForViewer, sanitizeTransactionsForViewer } = require('../utils/transactionView');
const { resolveVendorSplit } = require('../services/vendorPayouts');
const Vendor = require('../models/Vendor');

// Shared per-line pricing for cart checkout (TDD R26). The amount-parity
// gate and the commit loop MUST use identical math, so it lives in ONE
// function. Mirrors create-intent's authorization math (routes/payments.js):
// item subtotal and buyer protection scale linearly with qty; shipping is
// charged per label on the COMBINED weight. `price` is the resolved price
// basis (list price, or the accepted-offer price the buyer actually paid for)
// — see the PRICE BASIS section in POST /checkout.
// Flat per-sale boost fee: price × tier.feePercent / 100. Charged only on a
// successful sale and always deducted from THAT line's seller earnings.
const BOOST_FEE_TIERS = boostConfig.tiers;
const getBoostFee = (listing, salePrice = 0) => {
  if (!listing?.boost?.active) return 0;
  const tier = BOOST_FEE_TIERS[listing.boost.tier] || BOOST_FEE_TIERS.standard;
  return Math.round(salePrice * (tier.feePercent / 100) * 100) / 100;
};

const recordBoostFeeOwed = async (listingId, boostFee, saleQuantity = 1) => {
  if (!boostFee || boostFee <= 0) return null;
  const totalFee = Math.round(boostFee * saleQuantity * 100) / 100;
  return Listing.findByIdAndUpdate(
    listingId,
    { $inc: { 'boost.feeLedger.owed': totalFee } },
    { new: true },
  );
};

// `shippingOverride` is the line's share of its PARCEL quote (same seller +
// ship-from origin). create-intent and confirm-batch quote one combined-weight
// charge per parcel and put it on the group's lead line, so the cart must use
// that same share: charging each line its own rate made the checkout total
// exceed the authorization and the parity gate rejected the purchase.
const computeCartLineFinancials = (listing, seller, sellerCountry, toCountry, qty, price, discountAmount = 0, shippingOverride = null) => {
  const salePrice = price != null ? price : listing.price;
  const combinedWeight = Math.round(((listing.weight || 0.5) * qty) * 1000) / 1000;
  const breakdown = calculatePaymentBreakdown(
    salePrice,
    sellerCountry,
    toCountry,
    combinedWeight,
    1,
    { freeShipping: !!listing.shipping?.freeShipping },
  );
  const applyShippingOverride = (bd) => {
    if (shippingOverride == null || !bd) return;
    const charge = Math.round(Math.max(0, Number(shippingOverride) || 0) * 100) / 100;
    if (bd.buyer) {
      bd.buyer.shippingCost = charge;
      bd.buyer.totalPaid = Math.round(
        ((Number(bd.buyer.itemPrice) || 0) + charge + (Number(bd.buyer.buyerProtectionFee) || 0)) * 100,
      ) / 100;
    }
    if (bd.platform) bd.platform.shippingRevenue = charge;
  };
  applyShippingOverride(breakdown);
  const itemSubtotal = Math.round(salePrice * qty * 100) / 100;
  const protectionTotal = Math.round(breakdown.buyer.buyerProtectionFee * qty * 100) / 100;
  const lineTotal = Math.round((itemSubtotal + breakdown.buyer.shippingCost + protectionTotal) * 100) / 100;

  // Seller-funded promos/bundles lower this line's item price in the LINE'S
  // OWN currency. Shipping and buyer protection were authorized on the listed
  // price and stay untouched; the fee and boost are recomputed on the amount
  // actually charged, then capped by the line's proceeds (allocateLineLedger).
  const discount = Math.round(Math.min(Math.max(Number(discountAmount) || 0, 0), itemSubtotal) * 100) / 100;
  const discountedSubtotal = Math.round((itemSubtotal - discount) * 100) / 100;
  const discountedUnitPrice = qty > 0 ? Math.round((discountedSubtotal / qty) * 100) / 100 : 0;
  const discountedBreakdown = discount > 0
    ? calculatePaymentBreakdown(
      discountedUnitPrice, sellerCountry, toCountry, combinedWeight, 1,
      {
        freeShipping: !!listing.shipping?.freeShipping,
        platformFeePercent: breakdown.seller.platformFeePercent,
      },
    )
    : breakdown;
  applyShippingOverride(discountedBreakdown);
  const ledger = allocateLineLedger({
    discountedSubtotal,
    platformFee: Math.round(discountedBreakdown.seller.platformFee * qty * 100) / 100,
    boostFee: Math.round(getBoostFee(listing, discountedUnitPrice) * qty * 100) / 100,
  });
  const platformTotal = ledger.platformFee;
  const boostFee = ledger.boostFee;
  const netEarnings = ledger.sellerEarnings;
  const earningsTotal = Math.round((netEarnings + boostFee) * 100) / 100;
  return {
    combinedWeight, breakdown, itemSubtotal, protectionTotal, lineTotal,
    platformTotal, earningsTotal, boostFee, netEarnings,
    discountAmount: discount,
    discountedSubtotal,
    discountedUnitPrice,
    discountedBreakdown,
  };
};

// Share a USD promo/bundle discount across the cart lines it applies to, by
// USD value, in each line's own currency. Mirrors the confirm-batch allocator:
// integer USD cents for the split, the remainder to the last eligible line, and
// each share capped by the line's own remaining subtotal so a discount can
// never exceed the money it discounts.
const allocateCartDiscounts = (lines, metadata) => {
  const result = new Map();
  const entryFor = (line) => {
    const key = String(line.listing._id);
    if (!result.has(key)) {
      result.set(key, {
        promoDiscount: 0,
        bundleDiscount: 0,
        discountAmount: 0,
        currency: line.currency,
      });
    }
    return result.get(key);
  };

  let bundleDiscountBySeller = {};
  try {
    bundleDiscountBySeller = JSON.parse(metadata?.bundleDiscountBySeller || '{}') || {};
  } catch (e) { bundleDiscountBySeller = {}; }

  const promoDiscount = Math.max(0, Number(metadata?.promoDiscount) || 0);
  const promoSellerId = metadata?.promoSellerId;
  const sources = [];
  if (promoDiscount > 0) {
    sources.push({ kind: 'promo', amount: promoDiscount, sellerId: promoSellerId || null });
  }
  for (const [sellerId, amount] of Object.entries(bundleDiscountBySeller)) {
    if (Number(amount) > 0) {
      sources.push({ kind: 'bundle', amount: Number(amount), sellerId });
    }
  }

  for (const source of sources) {
    const candidates = lines.filter((line) => !source.sellerId
      || String(line.listing.seller) === String(source.sellerId));
    if (candidates.length === 0) continue;

    const usdCents = candidates.map((line) => toUsdCents(line.subtotal, line.currency));
    const totalUsdCents = usdCents.reduce((sum, cents) => sum + cents, 0);
    if (totalUsdCents <= 0) continue;
    const capacityUsdCents = (line, index) => Math.max(0,
      usdCents[index] - toUsdCents(entryFor(line).discountAmount, line.currency));
    const sourceCents = Math.round(source.amount * 100);
    let remaining = Math.min(sourceCents, candidates.reduce(
      (sum, line, index) => sum + capacityUsdCents(line, index), 0,
    ));

    candidates.forEach((line, index) => {
      if (remaining <= 0) return;
      const capacity = capacityUsdCents(line, index);
      const shareUsdCents = index === candidates.length - 1
        ? Math.min(remaining, capacity)
        : Math.min(remaining, Math.round((sourceCents * usdCents[index]) / totalUsdCents), capacity);
      if (shareUsdCents <= 0) return;
      const entry = entryFor(line);
      const shareLocal = Math.min(
        convertPrice(shareUsdCents / 100, line.currency),
        Math.max(0, Math.round((line.subtotal - entry.discountAmount) * 100) / 100),
      );
      if (shareLocal <= 0) return;
      entry[source.kind === 'promo' ? 'promoDiscount' : 'bundleDiscount'] = Math.round(
        (entry[source.kind === 'promo' ? 'promoDiscount' : 'bundleDiscount'] + shareLocal) * 100,
      ) / 100;
      entry.discountAmount = Math.round((entry.discountAmount + shareLocal) * 100) / 100;
      remaining -= shareUsdCents;
    });
  }

  return result;
};

// Decide whether a promo still APPLIES to the bag being checked out.
//
// create-intent's metadata records what the code was worth when the hold was
// authorized; it is not proof the bag still qualifies. The minimum spend,
// category restriction and seller scope are re-decided here from the persisted
// lines, so a cart that changed (or an intent whose metadata never reflected
// the promo's conditions) cannot take a seller-funded discount it does not earn.
const promoEligibilityForCart = (promo, pricedLines) => {
  const categories = Array.isArray(promo.applicableCategories) ? promo.applicableCategories : [];
  const eligible = (pricedLines || []).filter((line) => (
    String(line.listing.seller) === String(promo.seller)
    && (categories.length === 0 || categories.includes(line.listing.category))
  ));
  if (eligible.length === 0) {
    return { ok: false, reason: 'This promo code does not apply to the items in your cart' };
  }
  const eligibleUsd = eligible.reduce(
    (sum, line) => sum + toUsdAmount(line.subtotal, line.currency || 'USD'),
    0,
  );
  const minimum = Number(promo.minPurchaseAmount) || 0;
  if (Math.round(eligibleUsd * 100) / 100 + 1e-9 < minimum) {
    return {
      ok: false,
      reason: `Minimum purchase amount ${formatMoney(minimum, 'USD')} required for this promo code`,
    };
  }
  return { ok: true };
};

// The only thing that may legitimately lower a cart line's charge is an
// ACCEPTED offer, and it is always resolved SERVER-SIDE for THIS buyer (never
// from client-supplied price data). Mirrors create-intent / confirm-batch.
const resolveAcceptedOffer = async (listing, buyerId) => {
  const offer = await Offer.findOne({
    listing: listing._id,
    buyer: buyerId,
    status: 'accepted',
  }).select('acceptedPrice counterAmount amount');
  if (!offer) return null;
  const raw = offer.acceptedPrice != null
    ? offer.acceptedPrice
    : (offer.counterAmount != null ? offer.counterAmount : offer.amount);
  const price = Number(raw);
  if (!Number.isFinite(price) || price <= 0) return null;
  // The offer id travels with the price so the commit loop can CONSUME it:
  // leaving it 'accepted' let the agreed price be reused forever.
  return { price, offerId: offer._id };
};

// ===================== ABANDONED CART RECOVERY =====================
// Cart management with automatic expiration and email/SMS reminders

// One cart document per user (the model enforces it). After checkout the cart
// is `purchased`; the next cart request must RESET that row instead of trying
// to insert a second one, which hit the unique user index and returned 500.
const getOrCreateActiveCart = async (userId) => {
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  let cart = await Cart.findOneAndUpdate(
    { user: userId, status: { $ne: 'active' } },
    {
      $set: { items: [], status: 'active', expiresAt, reminderSent: false },
      $unset: { reminderSentAt: 1 },
    },
    { new: true },
  );
  if (cart) return cart;

  cart = await Cart.findOne({ user: userId, status: 'active' });
  if (cart) return cart;

  try {
    return await Cart.create({ user: userId, items: [], status: 'active', expiresAt });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    // A concurrent first request created it; reuse the winner.
    return Cart.findOne({ user: userId, status: 'active' });
  }
};

// GET /api/cart - Get user cart
router.get('/', auth, async (req, res) => {
  try {
    const cart = await getOrCreateActiveCart(req.user._id);

    // Filter out items for listings that are no longer available.
    // IMPORTANT: filter on RAW listing ids BEFORE populating — saving a
    // populated cart embeds the listing objects into items.listing, which
    // breaks subsequent populate() calls and silently empties the cart
    // (found by E2E: add-to-cart then refresh lost the item).
    if (cart.items && cart.items.length > 0) {
      const rawIds = cart.items.map(item => item.listing).filter(Boolean);
      const validListings = await Listing.find({
        _id: { $in: rawIds },
        available: true,
        sold: false,
        status: { $nin: ['draft', 'deleted'] },
      }).select('_id');
      const validIds = new Set(validListings.map(l => l._id.toString()));
      const kept = cart.items.filter(item => item.listing && validIds.has(item.listing.toString()));
      if (kept.length !== cart.items.length) {
        // ATOMIC PRUNE: two tabs loading the bag at once both saw the stale
        // line and both replaced the items array with save(), so the loser
        // died with a VersionError 500 ("Failed to fetch cart"). $pull removes
        // exactly the unavailable lines in one update, and lines with no
        // listing at all are dropped by the same $nin.
        await Cart.updateOne(
          { _id: cart._id },
          { $pull: { items: { listing: { $nin: validListings.map(l => l._id) } } } },
        );
        cart.items = kept;
      }
    }

    // `quantity` is the stock count (the cart's quantity cap) and `currency` /
    // `shipsFrom` keep a non-USD line priced and shipped for its own market.
    // The seller's shop name is what the bag groups packages by, so it ships
    // with the line instead of the client falling back to "Seller".
    await cart.populate({
      path: 'items.listing',
      select: 'title price currency images available sold quantity category weight shipsFrom seller',
      populate: { path: 'seller', select: 'name closetName' },
    });
    res.json({ cart });
  } catch (error) {
    console.error('Get cart error:', error);
    res.status(500).json({ message: 'Failed to fetch cart' });
  }
});

// POST /api/cart/items - Add item to cart
router.post('/items', auth, async (req, res) => {
  try {
    const { listingId, quantity = 1 } = req.body;

    if (!listingId || !isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'listingId is required' });
    }

    // Quantity must be a positive whole unit: zero/negative/fractional values
    // would otherwise corrupt line totals and stock accounting downstream.
    // Type-check before coercion: Number(true) is 1 and Number('') is 0, so a
    // JSON boolean used to add a unit to the bag as if it were quantity 1.
    const validQuantityType = typeof quantity === 'number'
      || (typeof quantity === 'string' && /^\d+$/.test(quantity.trim()));
    const numericQuantity = validQuantityType ? Number(quantity) : NaN;
    if (!Number.isInteger(numericQuantity) || numericQuantity <= 0) {
      return res.status(400).json({ message: 'Quantity must be a positive integer' });
    }

    const listing = await Listing.findById(listingId);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }

    // TDD-B2: cannot add your own listing to cart (parity with purchase gates).
    if (listing.seller && listing.seller.toString() === req.user._id.toString()) {
      return res.status(400).json({ message: 'Cannot add your own listing to cart' });
    }

    // Check if item is available. Draft/deleted listings are not publicly
    // retrievable, so their existence and price must not leak through a cart.
    if (['draft', 'deleted'].includes(listing.status)) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    if (listing.status !== 'active' || !listing.available || listing.sold) {
      return res.status(400).json({ message: 'Item is no longer available' });
    }

    // Check if quantity requested is available
    if (listing.quantity < numericQuantity) {
      return res.status(400).json({ message: `Only ${listing.quantity} available in stock` });
    }

    const cart = await getOrCreateActiveCart(req.user._id);
    const cartItemFields = 'items.listing';

    // ATOMIC LINE WRITE: a double-tapped Add to Bag (or two tabs) used to read
    // the same cart document and save() it back, so the loser died on
    // Mongoose's optimistic concurrency (VersionError → 500) and could even
    // leave a duplicate line. Every write below is one atomic update: set the
    // quantity when the line exists, otherwise push it only while it still
    // does not, then fall back to the quantity set if the other request won
    // the race.
    let updatedCart = await Cart.findOneAndUpdate(
      { _id: cart._id, 'items.listing': listingId },
      { $set: { 'items.$.quantity': numericQuantity } },
      { new: true },
    ).populate(cartItemFields);

    if (!updatedCart) {
      updatedCart = await Cart.findOneAndUpdate(
        { _id: cart._id, 'items.listing': { $ne: listingId } },
        { $push: { items: { listing: listingId, quantity: numericQuantity, addedAt: new Date() } } },
        { new: true },
      ).populate(cartItemFields);
    }

    if (!updatedCart) {
      updatedCart = await Cart.findOneAndUpdate(
        { _id: cart._id, 'items.listing': listingId },
        { $set: { 'items.$.quantity': numericQuantity } },
        { new: true },
      ).populate(cartItemFields);
    }

    if (!updatedCart) {
      return res.status(404).json({ message: 'Cart not found' });
    }

    res.json({ cart: updatedCart });
  } catch (error) {
    console.error('Add to cart error:', error);
    res.status(500).json({ message: 'Failed to add item to cart' });
  }
});

// DELETE /api/cart/items/:id - Remove item from cart
router.delete('/items/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;

    // ATOMIC REMOVAL: the bag is cleared from the client by one DELETE per
    // line fired together after checkout, and a read-modify-save here made
    // the loser of that race fail with a VersionError 500 — the second
    // removal never happened, so the bag came back half-cleared. $pull is a
    // single atomic update, so every concurrent removal wins and legacy
    // entries with no listing are left alone.
    if (!isValidObjectId(id)) {
      // Same contract as before: an id that cannot match removes nothing.
      const unchanged = await Cart.findOne({ user: req.user._id, status: 'active' })
        .populate('items.listing', 'title price images');
      if (!unchanged) {
        return res.status(404).json({ message: 'Cart not found' });
      }
      return res.json({ cart: unchanged });
    }

    const cart = await Cart.findOneAndUpdate(
      { user: req.user._id, status: 'active' },
      { $pull: { items: { listing: id } } },
      { new: true },
    ).populate('items.listing', 'title price images');

    if (!cart) {
      return res.status(404).json({ message: 'Cart not found' });
    }

    res.json({ cart });
  } catch (error) {
    console.error('Remove from cart error:', error);
    res.status(500).json({ message: 'Failed to remove item from cart' });
  }
});

// POST /api/cart/checkout - Convert cart to order (creates transaction)
router.post('/checkout', auth, async (req, res) => {
  // Declared outside try so the catch can compensate a partially-committed
  // multi-item cart (the tracker is populated after the payment gate passes).
  const rollback = createPurchaseRollback();
  // A promo use reserved by this request. Every failure after the claim hands
  // it back, or a failed checkout permanently burns a limited code.
  let claimedPromoId = null;
  try {
    const { paymentIntentId } = req.body;
    const shippingAddress = req.body.shippingAddress || req.user.shippingAddress || {};
    // A truthy non-object (a string was spread character-by-character into
    // the label address) used to reach the carrier and the order document.
    if (shippingAddress === null || typeof shippingAddress !== 'object' || Array.isArray(shippingAddress)) {
      return res.status(400).json({ message: 'A valid shipping address is required' });
    }

    // ACCOUNT CREDIT: this legacy route silently ignored creditAmount, so a
    // client that sent it got the FULL total authorized/captured on the card
    // and no credit spent — a surprise charge. Credit is applied by
    // /api/payments/confirm-batch, which owns the balance debit, the reduced
    // capture and the ledger fields. Refuse it loudly here instead.
    const rawCredit = req.body.creditAmount;
    if (rawCredit !== undefined && rawCredit !== null && rawCredit !== ''
      && (!Number.isFinite(Number(rawCredit)) || Number(rawCredit) < 0)) {
      return res.status(400).json({ message: 'creditAmount must be zero or a positive number' });
    }
    if (Number(rawCredit) > 0) {
      return res.status(400).json({
        code: 'ACCOUNT_CREDIT_UNSUPPORTED',
        message: 'Account credit is not supported on the legacy cart checkout route. Use /api/payments/confirm-batch (the cart checkout page) to pay with credit.',
      });
    }

    // ============================================================
    // PAYMENT GATE (Bug B2): a cart must never be fulfilled without a real,
    // authorized payment. Before this gate the endpoint created transactions,
    // marked listings sold and credited sellers with NO charge at all — an
    // authenticated buyer could "checkout" a cart and never pay.
    // Never trust a client-supplied id: verify the intent against the payment
    // backend so only genuinely authorized payments proceed.
    // ============================================================
    if (!paymentIntentId) {
      return res.status(400).json({
        message: 'A confirmed paymentIntentId is required. Use /api/payments/create-intent + /api/payments/confirm-batch instead.',
      });
    }
    const { findPaymentIntent } = require('../config/payments');
    const { verifyIntentBinding } = require('../config/payments');
    const { verifyIntentAmount } = require('../config/payments');
    let pi;
    try {
      pi = await findPaymentIntent(paymentIntentId);
    } catch (piErr) {
      console.error('Cart checkout intent lookup error:', piErr.message);
      return res.status(400).json({ message: 'Payment intent could not be verified' });
    }
    if (!pi || !['requires_capture', 'succeeded'].includes(pi.status)) {
      return res.status(400).json({
        message: `Payment not authorized. Status: ${pi?.status || 'unknown'}`,
      });
    }

    // TDD-B1: one authorization funds exactly ONE checkout. Without this the
    // same intent id could be replayed against every cart for free.
    const intentAlreadyUsed = await Transaction.findOne({
      'paymentBreakdown.paymentIntentId': pi.id,
    }).select('_id');
    if (intentAlreadyUsed) {
      return res.status(400).json({
        message: 'This payment has already been used for another purchase.',
      });
    }

    const cart = await Cart.findOne({ user: req.user._id, status: 'active' })
      .populate('items.listing');

    if (!cart || cart.items.length === 0) {
      return res.status(400).json({ message: 'Cart is empty' });
    }

    // A failed checkout must leave the cart usable ('active'), never stuck.
    rollback.track.addCart(cart._id);

    // ============================================================
    // INTENT BINDING (TDD-B1): the intent must have been authorized for THIS
    // buyer and THIS cart's items. create-intent stores buyerId + itemIds in
    // the intent metadata, so an intent authorized for a $1 decoy item can
    // never fulfil a cart full of other listings.
    // ============================================================
    const binding = verifyIntentBinding(pi, {
      buyerId: req.user._id,
      listingIds: cart.items.map((it) => it.listing?._id || it.listing),
    });
    if (!binding.ok) {
      return res.status(400).json({ message: binding.reason });
    }

    // Compensating-transaction tracker: one bad line must not leave the rest
    // of the cart committed (money held, items sold, cart stuck purchased).
    rollback.track.setIntent(pi.id);

    // Validate all items are still available
    for (const item of cart.items) {
      const listing = await Listing.findById(item.listing._id || item.listing);
      if (!listing || ['draft', 'deleted'].includes(listing.status)) {
        return res.status(400).json({ message: 'An item in your cart is no longer available' });
      }
      if (listing.status !== 'active' || !listing.available || listing.sold) {
        return res.status(400).json({ message: `"${listing.title}" is no longer available` });
      }
      // TDD-B2 (defense in depth): cart-add blocks self-listings, but a cart
      // written before that guard — or seeded directly — must not be
      // redeemable at checkout either, or the purchase gates are bypassable.
      if (listing.seller && listing.seller.toString() === req.user._id.toString()) {
        return res.status(400).json({ message: 'Cannot purchase your own listing' });
      }
      // TDD-B3: validate EVERY line quantity up-front so a multi-item cart
      // never partially commits when one line is short on stock.
      const qty = Math.max(1, Math.floor(item.quantity || 1));
      if (listing.quantity < qty) {
        return res.status(400).json({ message: `Only ${listing.quantity} left of "${listing.title}"` });
      }
    }

    // Get buyer info
    const buyer = await User.findById(req.user._id);
    if (!buyer) {
      return res.status(404).json({ message: 'Buyer not found' });
    }

    const toCountry = shippingAddress?.country || buyer.country || 'US';

    // ============================================================
    // Feature 2 — International shipping flag.
    // When disabled, every item in the cart may only ship WITHIN the
    // seller's own country. Validated for ALL items before anything is
    // created so a mixed cart never partially commits.
    // ============================================================
    const { isInternationalAllowed } = require('../config/shipping');
    for (const item of cart.items) {
      const l = await Listing.findById(item.listing._id || item.listing);
      if (!l) continue;
      const s = await User.findById(l.seller).select('country');
      // Origin country first, matching catalog visibility and the other
      // checkout gates; profile country is the legacy fallback.
      const sellerCountry = l.shipsFrom || s?.country || 'US';
      if (!isInternationalAllowed(sellerCountry, toCountry)) {
        return res.status(400).json({
          supported: false,
          message: "International shipping is currently disabled. Items can only be shipped within the seller's country.",
        });
      }
    }

    // ============================================================
    // REVENUE INTEGRITY (TDD R26): AMOUNT PARITY + PRICE BASIS.
    //
    // AMOUNT PARITY: the binding gate above proves the intent was authorized
    // by THIS buyer for THESE items, but binding metadata carries only
    // itemIds — NOT quantities. Without an amount check, a buyer can authorize
    // ONE unit, inflate the cart line to N units, and checkout: the seller
    // would be credited N× earnings (plus N-unit shipping/protection) that
    // were never authorized, and the platform funds the gap. Buy-now
    // (routes/transactions.js), offers and confirm-batch (routes/payments.js)
    // already enforce this via verifyIntentAmount — the cart was the only
    // money path missing it. Planned totals use the SAME math as the commit
    // loop below (shared computeCartLineFinancials) and mirror create-intent's
    // authorization (its line totals minus the promo/bundle discounts it
    // already subtracted from the authorized amount).
    //
    // PRICE BASIS: an accepted offer is the only thing that may legitimately
    // lower a line's charge. The client's Cart page sends `negotiatedPrice` to
    // create-intent, which resolves the accepted offer SERVER-SIDE and
    // authorizes the OFFER total; but this endpoint priced every line at
    // listing.price and ignored offers entirely — so an offer-priced
    // authorization was billed/credited at list price (the platform funds the
    // gap), and with an amount gate it would dead-end forever. The basis is
    // resolved here, server-side, from the AUTHORIZATION: use the list basis
    // when it is covered, else the offer basis. Nothing client-supplied is
    // trusted, and whatever the buyer paid for is what gets recorded.
    // Authoritative-only semantics live inside verifyIntentAmount: intents
    // without a real amount + binding metadata (legacy test mocks) pass and
    // keep the list-price behaviour.
    // ============================================================
    const plannedLines = [];
    const plannedPriceByListing = new Map();
    const offerIdByListing = new Map();
    // USD cents: the intent holds USD, each line is priced in its listing currency.
    let listCents = 0;
    let offerCents = 0;
    let hasOfferBasis = false;
    for (const item of cart.items) {
      const plannedListing = await Listing.findById(item.listing?._id || item.listing);
      if (!plannedListing) continue; // availability was already rejected above
      const plannedQty = Math.max(1, Math.floor(item.quantity || 1));
      const plannedSeller = await User.findById(plannedListing.seller);
      const plannedSellerCountry = plannedSeller?.country || plannedListing.shipsFrom || 'US';
      const acceptedOffer = await resolveAcceptedOffer(plannedListing, req.user._id);
      const offerPrice = acceptedOffer ? acceptedOffer.price : null;
      if (acceptedOffer) offerIdByListing.set(String(plannedListing._id), acceptedOffer.offerId);

      const listLine = computeCartLineFinancials(
        plannedListing, plannedSeller, plannedSellerCountry, toCountry, plannedQty, plannedListing.price
      );
      const offerLine = offerPrice != null
        ? computeCartLineFinancials(
          plannedListing, plannedSeller, plannedSellerCountry, toCountry, plannedQty, offerPrice
        )
        : null;
      if (offerLine) hasOfferBasis = true;
      plannedLines.push({
        listing: plannedListing,
        offerPrice,
        sellerCountry: plannedSellerCountry,
        qty: plannedQty,
        listLine,
        offerLine,
      });
    }

    // ============================================================
    // ONE PARCEL PER SELLER + SHIP-FROM ORIGIN. create-intent quotes the
    // combined weight once and confirm-batch captures against those exact
    // persisted quotes. This route priced every line on its own shipping leg
    // instead, so a same-seller cart was authorized at the combined rate and
    // then re-priced higher — the amount-parity gate refused it, and without
    // the gate the buyer would have paid twice for one parcel.
    // ============================================================
    const shippingGroups = buildShippingGroups(plannedLines.map((line) => {
      const authLine = line.offerLine || line.listLine;
      return {
        sellerId: line.listing.seller,
        shipFrom: line.listing.shipsFrom || line.sellerCountry,
        toCountry,
        currency: line.listing.currency || 'USD',
        weightKg: line.listLine.combinedWeight,
        itemSubtotal: authLine.itemSubtotal,
        unitPrice: line.offerPrice != null ? line.offerPrice : line.listing.price,
        freeShipping: !!line.listing.shipping?.freeShipping,
        ref: line,
      };
    }));
    // Capture reuses the amounts the buyer actually authorized (persisted one
    // key per parcel); re-quoting at a later carrier price would change the
    // order total after authorization.
    const authorizedQuotes = new Map();
    const authorizedQuoteCount = Math.min(50, Math.max(0, Number(pi.metadata?.shippingGroupCount) || 0));
    for (let index = 0; index < authorizedQuoteCount; index += 1) {
      try {
        const quote = JSON.parse(pi.metadata[`shippingQuote_${index}`]);
        if (quote && typeof quote.key === 'string'
          && Number.isFinite(Number(quote.amount)) && Number(quote.amount) >= 0) {
          authorizedQuotes.set(quote.key, { ...quote, amount: Math.round(Number(quote.amount) * 100) / 100 });
        }
      } catch (e) {
        // Legacy or malformed metadata falls back to the deterministic quote.
      }
    }
    for (const group of shippingGroups) {
      const quote = authorizedQuotes.get(group.key) || {
        amount: quoteShippingGroup(group),
        currency: group.lines[0]?.currency || 'USD',
        source: 'fallback',
        carrier: '',
        service: '',
        quotedAt: new Date().toISOString(),
      };
      group.quote = quote;
      applyGroupShipping(group, quote.amount);
    }

    // Expected totals now carry the grouped shipping share, so they equal the
    // authorization for any number of same-seller lines.
    for (const line of plannedLines) {
      const currency = line.listing.currency || 'USD';
      const shipping = Math.round((Number(line.shippingCostTotal) || 0) * 100) / 100;
      line.shippingCost = shipping;
      const listTotal = Math.round((line.listLine.itemSubtotal + line.listLine.protectionTotal + shipping) * 100) / 100;
      const authLine = line.offerLine || line.listLine;
      const authTotal = Math.round((authLine.itemSubtotal + authLine.protectionTotal + shipping) * 100) / 100;
      listCents += toUsdCents(listTotal, currency);
      offerCents += toUsdCents(authTotal, currency);
    }

    // Intent metadata carries both discounts in USD (the settlement currency),
    // so they convert as USD rather than as the first line's currency.
    const metaDiscount = (Number(pi.metadata?.promoDiscount) || 0) + (Number(pi.metadata?.bundleDiscount) || 0);
    const metaDiscountCents = Math.round(metaDiscount * 100);

    // create-intent only subtracts the discount from the HOLD when the whole
    // cart is priced in USD (a listing-currency discount cannot come off a USD
    // authorization). Comparing an undiscounted non-USD hold against
    // discounted expectations made an offer look like a list-price purchase:
    // a €99 offer against a €100 listing with a $20 promo authorizes €99, which
    // is above €100 − $20, so the sale was recorded at the list price.
    const discountInHoldCents = plannedLines.every((l) => (l.listing.currency || 'USD') === 'USD')
      ? metaDiscountCents
      : 0;
    const expectedListCents = Math.max(0, listCents - discountInHoldCents);
    const expectedOfferCents = Math.max(0, offerCents - discountInHoldCents);

    const authorizedCents = Number(pi.amount);
    const authorizedIsReal = Number.isFinite(authorizedCents) && authorizedCents > 0
      && (pi.metadata?.buyerId || pi.metadata?.itemIds);
    let priceBasis = 'list';
    if (authorizedIsReal && hasOfferBasis) {
      // An exact match against one of the two totals decides the basis; the
      // one-cent tolerance absorbs per-currency conversion rounding.
      const near = (a, b) => Math.abs(a - b) <= 1;
      const matchesOffer = near(authorizedCents, expectedOfferCents);
      const matchesList = near(authorizedCents, expectedListCents);
      if (matchesOffer && !matchesList) {
        priceBasis = 'offer';
      } else if (!matchesList && authorizedCents < expectedListCents
        && authorizedCents >= expectedOfferCents) {
        priceBasis = 'offer';
      }
    }

    const expectedCents = priceBasis === 'offer' ? expectedOfferCents : expectedListCents;
    const plannedByListing = new Map(plannedLines.map((p) => [String(p.listing._id), p]));
    for (const planned of plannedLines) {
      plannedPriceByListing.set(
        String(planned.listing._id),
        priceBasis === 'offer' && planned.offerPrice != null ? planned.offerPrice : planned.listing.price
      );
    }

    const amountCheck = verifyIntentAmount(pi, expectedCents);
    if (!amountCheck.ok) {
      return res.status(400).json({ message: amountCheck.reason });
    }

    // Seller-funded discounts are recorded on the receipt and taken off the
    // seller's credit, not only off the authorization. The intent carries USD
    // amounts (promo values are authored in USD); each line receives its share
    // in its own currency so a euro or yen sale shows a matching discount.
    const linePricing = cart.items
      .map((item, index) => {
        const planned = plannedLines[index];
        if (!planned) return null;
        const qty = Math.max(1, Math.floor(item.quantity || 1));
        const price = plannedPriceByListing.has(String(planned.listing._id))
          ? plannedPriceByListing.get(String(planned.listing._id))
          : planned.listing.price;
        return {
          listing: planned.listing,
          currency: planned.listing.currency || 'USD',
          subtotal: Math.round(price * qty * 100) / 100,
        };
      })
      .filter(Boolean);
    const discountByListing = allocateCartDiscounts(linePricing, pi.metadata);
    const promoDiscountTotal = [...discountByListing.values()]
      .reduce((sum, entry) => sum + entry.promoDiscount, 0);

    // Reserve the promo use exactly once, before any money moves. create-intent
    // only advised that the code was still valid; without this claim two carts
    // could both take the last use of a limited promo.
    const appliedPromoId = pi.metadata?.appliedPromoId;
    let appliedPromo = null;
    if (promoDiscountTotal > 0 && appliedPromoId) {
      if (!isValidObjectId(appliedPromoId)) {
        try {
          if (pi.status === 'succeeded') await issueRefund(pi.id);
          else await releaseAuthorization(pi.id);
        } catch (e) { console.error('Cart payment release failed:', e.message); }
        return res.status(400).json({ message: 'Invalid promo code reference.' });
      }
      // Revalidate the code against the bag being checked out, not against the
      // intent's metadata. The conditions (seller scope, category, minimum
      // spend) decide entitlement; without this an intent whose discount did
      // not actually apply still completed with the seller funding it.
      const promoDoc = await Promo.findById(appliedPromoId);
      const eligibility = promoDoc
        ? promoEligibilityForCart(promoDoc, linePricing)
        : { ok: false, reason: 'This promo code is no longer valid' };
      if (!eligibility.ok) {
        try {
          if (pi.status === 'succeeded') await issueRefund(pi.id);
          else await releaseAuthorization(pi.id);
        } catch (e) { console.error('Cart payment release failed:', e.message); }
        return res.status(400).json({ message: eligibility.reason });
      }
      appliedPromo = await Promo.findOneAndUpdate(
        {
          _id: appliedPromoId,
          isActive: true,
          $and: [
            { $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: new Date() } }] },
            { $or: [{ usageLimit: 0 }, { $expr: { $lt: ['$usageCount', '$usageLimit'] } }] },
          ],
        },
        { $inc: { usageCount: 1 } },
        { new: true },
      );
      if (!appliedPromo) {
        try {
          if (pi.status === 'succeeded') await issueRefund(pi.id);
          else await releaseAuthorization(pi.id);
        } catch (e) { console.error('Cart payment release failed:', e.message); }
        return res.status(400).json({ message: 'Promo code usage limit reached or is no longer valid.' });
      }
      claimedPromoId = appliedPromo._id;
    }

    // BUY PLATFORM POSTAGE BEFORE ANY ORDER STATE. All labels are purchased
    // first so a single failure aborts the whole cart with no partial orders.
    // Preflight every seller's ship-from address BEFORE buying anything: an
    // addressless seller must not get as far as a provider label attempt.
    const sellerByListing = new Map();
    const sellerAddressByListing = new Map();
    for (const planned of plannedLines) {
      const seller = await User.findById(planned.listing.seller);
      sellerByListing.set(String(planned.listing._id), seller);
      const sellerCountry = seller?.country || planned.listing.shipsFrom || 'US';
      try {
        sellerAddressByListing.set(
          String(planned.listing._id),
          sellerParcelAddress(seller, sellerCountry),
        );
      } catch (addressError) {
        if (seller) await flagSellerForShipFrom(seller, { reason: MISSING_ADDRESS_REASON });
        try {
          if (pi.status === 'succeeded') await issueRefund(pi.id);
          else await releaseAuthorization(pi.id);
        } catch (e) { console.error('Cart payment release failed:', e.message); }
        return res.status(409).json({
          code: 'SELLER_SHIP_FROM_MISSING',
          message: addressError.message,
          retryable: false,
        });
      }
    }

    // ONE LABEL PER PARCEL: lines from the same seller at one origin travel in
    // one shipment, which is exactly how create-intent quoted them. Buying a
    // label per listing overpaid postage and charged the buyer twice for one
    // parcel. Each line still gets its own Transaction.
    const labelByListing = new Map();
    const purchasedLabels = new Map();
    for (const group of shippingGroups) {
      const lead = group.lines[0]?.ref;
      if (!lead) continue;
      const sellerAddress = sellerAddressByListing.get(String(lead.listing._id));
      // Declare the whole parcel's weight and value so the carrier never bills
      // an overweight/short-declared adjustment the platform never collected.
      const groupWeight = Math.round(group.lines.reduce(
        (sum, line) => sum + (Number(line.ref.listLine.combinedWeight) || 0), 0,
      ) * 1000) / 1000;
      const declaredValue = Math.round(group.lines.reduce((sum, line) => {
        const ref = line.ref;
        const price = plannedPriceByListing.get(String(ref.listing._id)) || ref.listing.price;
        const share = discountByListing.get(String(ref.listing._id)) || { discountAmount: 0 };
        return sum + Math.max(0, price * ref.qty - (share.discountAmount || 0));
      }, 0) * 100) / 100;
      try {
        const label = await createShippingLabel({
          fromAddress: sellerAddress,
          toAddress: { fullName: shippingAddress?.fullName || buyer.name, ...shippingAddress },
          weightKg: groupWeight,
          reference: `cart:${pi.id}:${group.key}`,
          declaredValue,
        });
        for (const line of group.lines) {
          labelByListing.set(String(line.ref.listing._id), label);
        }
        purchasedLabels.set(group.key, label);
        rollback.track.addLabel(label.shipmentId);
      } catch (labelError) {
        // Keep the provider's message: logging only the code hid the actual
        // EasyPost rejection reason during production checkout failures.
        console.error('Cart shipping label failed:', labelError.code || 'unknown', labelError.status || '', labelError.message);
        for (const purchased of purchasedLabels.values()) {
          await refundLabelOrQueue(purchased.shipmentId, { reason: 'cart_label_failed' });
        }
        if (labelError.shipmentId && !labelError.labelRefunded) {
          await refundLabelOrQueue(labelError.shipmentId, { reason: 'cart_incomplete_label' });
        }
        await releasePromoUse(claimedPromoId);
        claimedPromoId = null;
        try {
          if (pi.status === 'succeeded') await issueRefund(pi.id);
          else await releaseAuthorization(pi.id);
        } catch (e) { console.error('Cart payment release failed:', e.message); }
        return res.status(502).json({
          code: labelError.code || 'SHIPPING_LABEL_FAILED',
          message: 'Shipping label could not be created. Your payment was not captured.',
          retryable: labelError.retryable !== false,
          // Sandbox acceptance testing only: surface the provider's reason so a
          // misconfigured test key/account is diagnosable. Live deployments keep
          // the generic message and never expose provider internals.
          ...(['sandbox', 'test'].includes(String(process.env.EASYPOST_MODE || '').trim().toLowerCase()) && labelError.message
            ? { detail: labelError.message, providerStatus: labelError.status || null }
            : {}),
        });
      }
    }

    // ============================================================
    // FUND EACH PARCEL ONCE. A same-seller group's postage is one label cost
    // against the group's combined buyer shipping and seller earnings (parity
    // with confirm-batch). Making only the lead line responsible meant a cheap
    // lead item blocked a parcel the group could easily fund, and the subsidy
    // was capped by that one line's earnings.
    // ============================================================
    const postageFundingByListing = new Map();
    for (const group of shippingGroups) {
      const groupLabel = labelByListing.get(String(group.lines[0]?.ref?.listing?._id));
      if (!groupLabel) continue;
      const plans = group.lines.map((line) => {
        const ref = line.ref;
        const listing = ref.listing;
        const seller = sellerByListing.get(String(listing._id));
        const sellerCountry = seller?.country || listing.shipsFrom || 'US';
        const qty = Math.max(1, Math.floor(ref.qty || 1));
        const salePrice = plannedPriceByListing.get(String(listing._id)) || listing.price;
        const lineDiscount = discountByListing.get(String(listing._id)) || { discountAmount: 0 };
        const math = computeCartLineFinancials(
          listing, seller, sellerCountry, toCountry, qty, salePrice, lineDiscount.discountAmount, ref.shippingCost,
        );
        return { listing, math };
      });
      let groupFunding;
      try {
        groupFunding = requirePostageFunded({
          labelCost: groupLabel.cost || 0,
          buyerShipping: plans.reduce((sum, p) => sum + (p.math.breakdown.buyer.shippingCost || 0), 0),
          // Boost fees are platform revenue and never fund postage.
          sellerEarnings: plans.reduce((sum, p) => sum + (p.math.netEarnings || 0), 0),
        });
      } catch (fundingError) {
        await releasePromoUse(claimedPromoId);
        claimedPromoId = null;
        await rollback.run();
        return res.status(fundingError.status || 502).json({
          code: fundingError.code || 'SHIPPING_BUDGET_INSUFFICIENT',
          message: 'Shipping for this cart could not be funded. Your payment was not captured.',
          retryable: false,
        });
      }
      // Share the uncovered subsidy across the group's lines by earnings, so a
      // line never contributes more than it actually earns.
      const subsidyCents = Math.round(groupFunding.sellerSubsidy * 100);
      const earningsCents = plans.map((p) => Math.max(0, Math.round((p.math.netEarnings || 0) * 100)));
      const totalEarningsCents = earningsCents.reduce((sum, cents) => sum + cents, 0) || 1;
      let remainingSubsidy = subsidyCents;
      plans.forEach((p, index) => {
        const proportional = Math.round((subsidyCents * earningsCents[index]) / totalEarningsCents);
        const share = Math.max(0, Math.min(remainingSubsidy, earningsCents[index], proportional));
        remainingSubsidy -= share;
        const subsidy = share / 100;
        postageFundingByListing.set(String(p.listing._id), {
          ...groupFunding,
          labelCost: index === 0 ? groupFunding.labelCost : 0,
          buyerShipping: p.math.breakdown.buyer.shippingCost,
          sellerSubsidy: subsidy,
          sellerEarningsAfterPostage: Math.round((p.math.netEarnings - subsidy) * 100) / 100,
        });
      });
    }

    // Process each item in cart
    const createdTransactions = [];

    for (const item of cart.items) {
      const listing = await Listing.findById(item.listing._id || item.listing);
      // TDD-B3: honor cart line quantity (validate stock, scale totals).
      const qty = Math.max(1, Math.floor(item.quantity || 1));
      if (listing.quantity < qty) {
        // The stock race: another checkout took the unit after the preflight
        // gate. Lines already committed above must be undone, or the buyer's
        // hold stays live against a purchase that never completed and the
        // retry dies on "payment already used".
        await releasePromoUse(claimedPromoId);
        claimedPromoId = null;
        await rollback.run();
        return res.status(400).json({ message: `Only ${listing.quantity} left of "${listing.title}"` });
      }
      const seller = sellerByListing.get(String(listing._id)) || await User.findById(listing.seller);
      const sellerCountry = seller?.country || listing.shipsFrom || 'US';

      // Same price basis the amount gate just validated (never re-derived, so
      // authorization and recorded money can never drift apart).
      const salePrice = plannedPriceByListing.has(String(listing._id))
        ? plannedPriceByListing.get(String(listing._id))
        : listing.price;

      const lineDiscount = discountByListing.get(String(listing._id)) || {
        promoDiscount: 0, bundleDiscount: 0, discountAmount: 0,
        currency: listing.currency || 'USD',
      };
      // The line's share of its parcel quote (the lead line carries the whole
      // combined-weight charge; the other lines in the group carry zero).
      const plannedLine = plannedByListing.get(String(listing._id));
      const lineShipping = plannedLine ? plannedLine.shippingCost : null;

      const {
        combinedWeight, breakdown, itemSubtotal, protectionTotal, lineTotal,
        platformTotal, earningsTotal, boostFee, netEarnings,
        discountAmount, discountedSubtotal, discountedBreakdown,
      } = computeCartLineFinancials(
        listing, seller, sellerCountry, toCountry, qty, salePrice, lineDiscount.discountAmount,
        lineShipping,
      );

      const label = labelByListing.get(String(listing._id));
      if (!label) {
        await releasePromoUse(claimedPromoId);
        claimedPromoId = null;
        await rollback.run();
        return res.status(502).json({ code: 'SHIPPING_LABEL_FAILED', message: 'Shipping label missing for an item in your cart.' });
      }

      const postageFunding = postageFundingByListing.get(String(listing._id));
      if (!postageFunding) {
        await releasePromoUse(claimedPromoId);
        claimedPromoId = null;
        await rollback.run();
        return res.status(502).json({
          code: 'SHIPPING_BUDGET_INSUFFICIENT',
          message: 'Shipping for this cart could not be funded. Your payment was not captured.',
          retryable: false,
        });
      }
      const sellerCredit = postageFunding.sellerEarningsAfterPostage;
      const vendorSplit = await resolveVendorSplit(listing._id, sellerCredit, listing.seller);

      // Reserve the item's boost fee before the transaction. The rollback below
      // reverses it if any later step fails; without it a cart sale would be
      // the one checkout path that never charges the listing's boost fee.
      // Record the fee the sale actually charged. `boostFee` is already the
      // line total and already capped by the line's proceeds; recording
      // getBoostFee(preDiscountPrice) × qty made the ledger demand money the
      // seller's credit never withheld.
      await recordBoostFeeOwed(listing._id, boostFee, 1);
      rollback.track.addBoostFee(listing._id, boostFee);

      const transaction = await Transaction.create({
        listing: listing._id,
        buyer: req.user._id,
        seller: listing.seller,
        quantity: qty,
        itemPrice: itemSubtotal,
        currency: listing.currency || 'USD',
        // A promo is attributed ONLY to the lines it actually discounted. A
        // multi-seller cart used to stamp the code on every receipt, crediting
        // (and reporting) promotions on sales the seller never discounted.
        promoId: lineDiscount.promoDiscount > 0 ? (appliedPromo?._id || null) : null,
        paymentBreakdown: {
          subtotal: discountedSubtotal,
          originalSubtotal: itemSubtotal,
          discountAmount,
          promoDiscount: lineDiscount.promoDiscount,
          bundleDiscount: lineDiscount.bundleDiscount,
          // The discount is denominated in the line's own currency.
          discountCurrency: listing.currency || 'USD',
          promoCode: lineDiscount.promoDiscount > 0 ? (appliedPromo?.code || '') : '',
          shippingCost: breakdown.buyer.shippingCost,
          buyerProtectionFee: protectionTotal,
          buyerProtectionPercent: breakdown.buyer.buyerProtectionPercent,
          tax: 0,
          totalPaid: Math.round((lineTotal - discountAmount) * 100) / 100,
          cashPaid: Math.round((lineTotal - discountAmount) * 100) / 100,
          platformFee: platformTotal,
          platformFeePercent: discountedBreakdown.seller.platformFeePercent,
          shippingPayout: 0,
          labelCost: postageFunding.labelCost,
          sellerPostageSubsidy: postageFunding.sellerSubsidy,
          sellerEarnings: sellerCredit,
          sellerCredit,
          boostFee,
          boostTier: listing.boost?.tier || '',
          // TDD-B1: canonical provider id (never the raw client string) so one
          // authorization can never fund a second purchase / confirm-batch replay.
          paymentIntentId: pi.id,
        },
        shippingAddress: {
          fullName: shippingAddress?.fullName || buyer.name,
          street1: shippingAddress?.street1 || shippingAddress?.street,
          street2: shippingAddress?.street2,
          city: shippingAddress?.city,
          state: shippingAddress?.state,
          postalCode: shippingAddress?.postalCode,
          country: toCountry,
          phone: shippingAddress?.phone,
        },
        shipping: { ...shippingLabelPayload(label), weight: combinedWeight },
        // Born 'paid', like every other checkout: the label exists but the
        // seller has not dispatched, so the buyer keeps the cancel window.
        status: 'paid',
        payout: { status: 'pending', transactionId: pi.id },
        vendorSplits: vendorSplit.splits,
      });

      createdTransactions.push(transaction);
      rollback.track.addTransaction(transaction._id, pi.id);

      // Update listing inventory (TDD-B3: decrement by qty, sold when depleted).
      // The conditional update is the stock authority: if it matches nothing
      // another checkout won the last unit, so this purchase must be rolled
      // back (no credit, no payout, no transaction) exactly like
      // POST /api/transactions does.
      const depleted = listing.quantity <= qty;
      const inventoryUpdate = await Listing.findOneAndUpdate(
        { _id: listing._id, quantity: { $gte: qty } },
        { $inc: { quantity: -qty, quantitySold: qty }, $set: depleted ? { sold: true, available: false } : {} },
        { new: true }
      );

      if (!inventoryUpdate) {
        await releasePromoUse(claimedPromoId);
        claimedPromoId = null;
        await rollback.run();
        return res.status(400).json({ message: `Sorry, "${listing.title}" just went out of stock` });
      }
      rollback.track.addInventory(listing._id, qty);

      // Consume an accepted offer ATOMICALLY with the sale, exactly like
      // buy-now and confirm-batch. The conditional update means only one
      // checkout can spend the agreed price, and a rollback hands it back.
      const offeredId = offerIdByListing.get(String(listing._id));
      if (offeredId) {
        const claimedOffer = await Offer.findOneAndUpdate(
          { _id: offeredId, status: 'accepted' },
          { $set: { status: 'completed', transaction: transaction._id } },
          { new: true },
        );
        if (!claimedOffer) {
          await releasePromoUse(claimedPromoId);
          claimedPromoId = null;
          await rollback.run();
          return res.status(409).json({ message: 'This offer has already been used for another purchase' });
        }
        rollback.track.restoreOffer(offeredId, 'accepted', transaction._id);
      }
      await Vendor.updateOne(
        { listing: listing._id },
        { $set: { sharedInventory: Math.max(0, inventoryUpdate.quantity || 0) } },
      ).catch(console.error);

      // Update seller balance and send notification — ATOMICALLY ($inc +
      // prepend), so concurrent checkouts touching the same seller never
      // race on document versioning.
      for (const share of vendorSplit.splits) {
        const shareSeller = String(share.seller) === String(listing.seller)
          ? seller
          : await User.findById(share.seller);
        if (!shareSeller || share.amount <= 0) continue;
        await User.updateOne(
          { _id: shareSeller._id },
          {
            $inc: { 'balance.pending': share.amount },
            $push: {
              notifications: {
                $each: [saleNotification({
                  from: req.user._id,
                  listing: listing._id,
                  transaction: transaction._id,
                  message: `Item sold from cart! You'll earn ${share.amount} ${breakdown.sellerCurrency}. Shipping label ready.`,
                })],
                $position: 0,
              },
            },
          }
        );
        // Only revertible once persisted — no phantom pending earnings.
        rollback.track.addSellerCredit(shareSeller._id, share.amount);
      }

      // Create payout record
      const payout = await Payout.create({
        seller: listing.seller,
        transaction: transaction._id,
        listing: listing._id,
        currency: transaction.currency || 'USD',
        salePrice: itemSubtotal,
        commissionRate: breakdown.seller.platformFeePercent / 100,
        commissionAmount: platformTotal,
        payoutAmount: vendorSplit.primary.amount,
        vendorShareAmount: vendorSplit.vendorShareAmount,
        vendorSplits: vendorSplit.vendors.map((share) => ({
          seller: share.seller,
          amount: share.amount,
          commissionPercent: share.commissionPercent,
          status: 'pending',
        })),
        status: 'pending',
      });
      rollback.track.addPayout(payout._id);
    }

    // Mark cart as purchased.
    // This runs after capture, inventory, seller credits and payouts are
    // committed, so it must never be able to undo the sale. A read-modify-save
    // threw VersionError when the buyer edited the bag in another tab and sent
    // the whole paid order through the compensating rollback. The atomic
    // update cannot lose a version race, and even a failed status write is not
    // worth refunding a completed purchase over.
    try {
      const marked = await Cart.updateOne(
        { _id: cart._id },
        { $set: { status: 'purchased' } },
        { runValidators: false },
      );
      if (!marked.matchedCount) {
        console.error('Cart status update matched no cart after checkout:', String(cart._id));
      }
    } catch (statusError) {
      console.error('Cart status update failed after checkout:', statusError.message);
    }

    res.json({
      // Buyer-facing receipt: shaped through the same viewer rule as the
      // transaction endpoints (seller-only boost data is never serialised).
      transaction: sanitizeTransactionForViewer(createdTransactions[0], req.user._id), // Return first transaction for simplicity
      transactions: sanitizeTransactionsForViewer(createdTransactions, req.user._id),
      message: 'Cart checkout completed successfully',
    });
  } catch (error) {
    console.error('Cart checkout error:', error);
    // Money-only-upon-success: a partially-committed multi-item checkout must
    // be undone entirely — no transactions, no depleted inventory, no phantom
    // seller earnings/payouts, no live payment hold, no consumed promo use,
    // and the cart stays usable.
    await releasePromoUse(claimedPromoId);
    claimedPromoId = null;
    await rollback.run();
    res.status(500).json({ message: 'Failed to checkout cart' });
  }
});

// GET /api/cart/recovery/settings - Get cart recovery settings
router.get('/recovery/settings', (req, res) => {
  res.json({
    enabled: true,
    reminderHours: 24, // Hours before sending reminder
    maxReminders: 3, // Max reminders per cart
    expirationDays: 7, // Cart expires after days
    escalationEnabled: true, // Send additional reminders for high-value carts
  });
});

// POST /api/cart/expired - Mark cart as expired (for cron jobs)
router.post('/expired', auth, async (req, res) => {
  try {
    // ATOMIC TRANSITION: a read-modify-save threw VersionError (500) whenever
    // the buyer touched the cart at the same moment the cron expired it.
    const cart = await Cart.findOneAndUpdate(
      { user: req.user._id, status: 'active', expiresAt: { $lt: new Date() } },
      { $set: { status: 'expired' } },
      { new: true },
    );
    if (cart) return res.json({ cart });

    const active = await Cart.findOne({ user: req.user._id, status: 'active' });
    if (!active) {
      return res.status(404).json({ message: 'No active cart found' });
    }
    // Not due yet: answer the unchanged cart exactly like before.
    res.json({ cart: active });
  } catch (error) {
    console.error('Expire cart error:', error);
    res.status(500).json({ message: 'Failed to expire cart' });
  }
});

// POST /api/cart/abandon - Mark cart as abandoned (for reminder system)
router.post('/abandon', auth, async (req, res) => {
  try {
    // Only carts older than the reminder threshold are abandoned. The check
    // and the transition are ONE atomic update: the old read-modify-save threw
    // VersionError (500) when the buyer edited the bag concurrently.
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const cart = await Cart.findOneAndUpdate(
      { user: req.user._id, status: 'active', createdAt: { $lte: cutoff } },
      { $set: { status: 'abandoned', reminderSent: true, reminderSentAt: new Date() } },
      { new: true },
    );

    if (!cart) {
      const active = await Cart.findOne({ user: req.user._id, status: 'active' });
      if (!active) {
        return res.status(404).json({ message: 'No active cart found' });
      }
      // Too new to abandon: answer the unchanged cart exactly like before.
      return res.json({ cart: active });
    }

    // Notify user via in-app notification. Atomic prepend: unshift+save()
    // failed on a version bump and could clobber a concurrent notification.
    await User.updateOne(
      { _id: req.user._id },
      {
        $push: {
          notifications: {
            $each: [{
              type: 'shipping',
              message: 'Your cart is waiting! Complete your purchase before items sell out.',
            }],
            $position: 0,
          },
        },
      },
    );

    res.json({ cart });
  } catch (error) {
    console.error('Abandon cart error:', error);
    res.status(500).json({ message: 'Failed to abandon cart' });
  }
});

module.exports = router;