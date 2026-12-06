const express = require('express');
const router = express.Router();
const Promo = require('../models/Promo');
const Listing = require('../models/Listing');
const Transaction = require('../models/Transaction');
const { auth } = require('../middleware/auth');
const { formatMoney } = require('../utils/money');
const { toUsdAmount } = require('../config/currencies');
// Middleware modules export named handlers; destructure if a promo route ever
// needs an admin gate (the bare object is not a middleware function).
const { adminAuth } = require('../middleware/admin');
const { isValidObjectId } = require('../utils/validators');
const { findPromoForCart } = require('../utils/promoScope');
const {
  reservePromoCode,
  bindPromoCode,
  releasePromoCode,
  releasePromoCodeOwnership,
} = require('../utils/promoCodeRegistry');

// POST /api/promos - Create promo code
router.post('/', auth, async (req, res) => {
  try {
    const { code, discountType, discountValue, minPurchaseAmount, maxDiscountAmount, expiresAt, usageLimit, applicableCategories, description } = req.body;

    if (!code || !discountType || !discountValue) {
      return res.status(400).json({ message: 'Code, discountType, and discountValue are required' });
    }

    // `code.toUpperCase()` below would throw on a number/object input.
    if (typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ message: 'Code must be a non-empty string' });
    }
    if (code.trim().length > 50) {
      return res.status(400).json({ message: 'Code must be at most 50 characters' });
    }
    if (description !== undefined && description !== null && typeof description !== 'string') {
      return res.status(400).json({ message: 'description must be a string' });
    }
    if (expiresAt !== undefined && expiresAt !== null && Number.isNaN(new Date(expiresAt).getTime())) {
      return res.status(400).json({ message: 'expiresAt must be a valid date' });
    }
    // A campaign that expires in the past is a dead code from the first second;
    // the seller gets no signal and every buyer is refused.
    if (expiresAt !== undefined && expiresAt !== null && new Date(expiresAt).getTime() <= Date.now()) {
      return res.status(400).json({ message: 'expiresAt must be in the future' });
    }
    if (applicableCategories !== undefined && applicableCategories !== null
        && (!Array.isArray(applicableCategories) || applicableCategories.some((c) => typeof c !== 'string'))) {
      return res.status(400).json({ message: 'applicableCategories must be an array of strings' });
    }

    if (!['percentage', 'fixed'].includes(discountType)) {
      return res.status(400).json({ message: 'discountType must be "percentage" or "fixed"' });
    }

    // discountValue sanity: a negative/zero discount would INCREASE what the
    // buyer pays, and a percentage above 100 would exceed the order total.
    if (typeof discountValue !== 'number' || !Number.isFinite(discountValue) || discountValue <= 0) {
      return res.status(400).json({ message: 'discountValue must be a positive number' });
    }
    if (discountType === 'percentage' && discountValue > 100) {
      return res.status(400).json({ message: 'percentage discount cannot exceed 100' });
    }

    // Money/limit fields must be non-negative: negative minPurchase makes
    // every cart eligible, negative maxDiscount corrupts caps, negative
    // usageLimit breaks limit math (0 = unlimited is the only sentinel).
    for (const [field, value] of [['minPurchaseAmount', minPurchaseAmount], ['maxDiscountAmount', maxDiscountAmount], ['usageLimit', usageLimit]]) {
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        return res.status(400).json({ message: `${field} must be a non-negative number` });
      }
    }
    // A fractional usage limit silently rounds in comparisons while the counter
    // only takes whole increments, so a "2.5 uses" campaign could serve 2 or 3.
    if (usageLimit !== undefined && !Number.isInteger(usageLimit)) {
      return res.status(400).json({ message: 'usageLimit must be a whole number' });
    }

    // A buyer types one code at a combined, multi-seller checkout, so a code
    // can only ever map to one seller. Per-seller uniqueness let two sellers
    // both own "SAVE10" and the lookup then discounted (or rejected) whichever
    // row the database returned first.
    //
    // The check MUST be atomic: a `findOne` followed by `create` is a
    // read-then-write window two concurrent creates both pass, and the per-seller
    // index does not catch them. The claim document below serialises creation of
    // one code platform-wide (see utils/promoCodeRegistry.js), so the loser of a
    // race is rejected here rather than after it has already inserted a row.
    const reservation = await reservePromoCode(code, req.user._id);
    if (!reservation.ok) {
      if (reservation.reason === 'invalid') {
        return res.status(400).json({ message: 'Code must be a non-empty string' });
      }
      return res.status(400).json({ message: 'A promo code with this name already exists' });
    }

    let promo;
    try {
      promo = await Promo.create({
        code: reservation.code,
        seller: req.user._id,
        discountType,
        discountValue,
        minPurchaseAmount: minPurchaseAmount || 0,
        maxDiscountAmount: maxDiscountAmount || 0,
        expiresAt: expiresAt || null,
        usageLimit: usageLimit || 0,
        applicableCategories: applicableCategories || [],
        description: description || '',
      });
    } catch (error) {
      // Hand the code back, otherwise a failed create (validation error, a
      // duplicate that raced us, a DB blip) would own the name for good.
      await releasePromoCode(reservation.code, req.user._id, reservation.token);
      // Defence in depth: if a unique index on `code` exists (fresh databases),
      // a duplicate is a 400 for this seller — never a 500.
      if (error && error.code === 11000) {
        return res.status(400).json({ message: 'A promo code with this name already exists' });
      }
      throw error;
    }
    // The promo already owns the code; the reservation only records that fact.
    // If the bind cannot happen (its reservation vanished under a takeover) the
    // claim must be freed rather than left looking like an abandoned create.
    const bound = await bindPromoCode(reservation.code, req.user._id, reservation.token, promo._id);
    if (!bound) {
      await releasePromoCode(reservation.code, req.user._id, reservation.token);
      console.error(`[promos] Could not bind code ${reservation.code} to promo ${promo._id}; reservation released.`);
    }

    res.status(201).json(promo);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/promos - List seller's promo codes
router.get('/', auth, async (req, res) => {
  try {
    // A seller with years of campaigns must not receive every document in one
    // response; honour the caller's page size up to a hard cap.
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 100, 200));
    const promos = await Promo.find({ seller: req.user._id }).sort({ createdAt: -1 }).limit(limit);
    res.json(promos);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /api/promos/:id - Update promo code
router.put('/:id', auth, async (req, res) => {
  try {
    // A malformed id is a client error, not a server fault: findById would throw
    // a CastError and the route answer 500 for a bad request.
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid promo code ID' });
    const promo = await Promo.findById(req.params.id);
    if (!promo) return res.status(404).json({ message: 'Promo code not found' });
    if (promo.seller.toString() !== req.user._id.toString()) return res.status(403).json({ message: 'Not authorized' });

    const { discountType, discountValue, minPurchaseAmount, maxDiscountAmount, expiresAt, usageLimit, isActive, applicableCategories, description } = req.body;
    // Validate discount fields up-front (same rules as creation): without
    // this, invalid values fell through to save() -> ValidationError -> 500
    // (or worse, silently persisted). Must be 400, never 500.
    if (discountType !== undefined && !['percentage', 'fixed'].includes(discountType)) {
      return res.status(400).json({ message: 'discountType must be "percentage" or "fixed"' });
    }
    if (discountValue !== undefined) {
      if (typeof discountValue !== 'number' || !Number.isFinite(discountValue) || discountValue <= 0) {
        return res.status(400).json({ message: 'discountValue must be a positive number' });
      }
    }
    // Check the EFFECTIVE pair, not only when discountValue is supplied: a
    // fixed 150 promo switched to percentage without a new value used to
    // persist a 150% discount.
    const effectiveType = discountType || promo.discountType;
    const effectiveValue = discountValue !== undefined ? discountValue : promo.discountValue;
    if (effectiveType === 'percentage' && effectiveValue > 100) {
      return res.status(400).json({ message: 'percentage discount cannot exceed 100' });
    }
    if (expiresAt !== undefined && expiresAt !== null && Number.isNaN(new Date(expiresAt).getTime())) {
      return res.status(400).json({ message: 'expiresAt must be a valid date' });
    }
    if (isActive !== undefined && typeof isActive !== 'boolean') {
      return res.status(400).json({ message: 'isActive must be a boolean' });
    }
    if (applicableCategories !== undefined && applicableCategories !== null
        && (!Array.isArray(applicableCategories) || applicableCategories.some((c) => typeof c !== 'string'))) {
      return res.status(400).json({ message: 'applicableCategories must be an array of strings' });
    }
    if (description !== undefined && typeof description !== 'string') {
      return res.status(400).json({ message: 'description must be a string' });
    }
    if (discountType) promo.discountType = discountType;
    if (discountValue !== undefined) promo.discountValue = discountValue;
    if (minPurchaseAmount !== undefined) {
      if (typeof minPurchaseAmount !== 'number' || !Number.isFinite(minPurchaseAmount) || minPurchaseAmount < 0) {
        return res.status(400).json({ message: 'minPurchaseAmount must be a non-negative number' });
      }
      promo.minPurchaseAmount = minPurchaseAmount;
    }
    if (maxDiscountAmount !== undefined) {
      if (typeof maxDiscountAmount !== 'number' || !Number.isFinite(maxDiscountAmount) || maxDiscountAmount < 0) {
        return res.status(400).json({ message: 'maxDiscountAmount must be a non-negative number' });
      }
      promo.maxDiscountAmount = maxDiscountAmount;
    }
    if (expiresAt !== undefined) promo.expiresAt = expiresAt;
    if (usageLimit !== undefined) {
      // Creation rejects a fractional limit, because a counter only takes whole
      // increments and "2.5 uses" silently serves 2 or 3. Update must match.
      if (typeof usageLimit !== 'number' || !Number.isFinite(usageLimit) || usageLimit < 0
        || !Number.isInteger(usageLimit)) {
        return res.status(400).json({ message: 'usageLimit must be a whole number' });
      }
      promo.usageLimit = usageLimit;
    }
    if (isActive !== undefined) promo.isActive = isActive;
    if (applicableCategories) promo.applicableCategories = applicableCategories;
    if (description !== undefined) promo.description = description;

    await promo.save();
    res.json(promo);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /api/promos/:id - Delete promo code
router.delete('/:id', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid promo code ID' });
    const promo = await Promo.findById(req.params.id);
    if (!promo) return res.status(404).json({ message: 'Promo code not found' });
    if (promo.seller.toString() !== req.user._id.toString()) return res.status(403).json({ message: 'Not authorized' });

    await Promo.deleteOne({ _id: req.params.id });
    // The name becomes available again, exactly as it was before codes were
    // platform-owned (a deleted code could always be recreated).
    await releasePromoCodeOwnership(promo);
    res.json({ message: 'Promo code deleted' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/promos/validate - Validate promo code at checkout
router.post('/validate', auth, async (req, res) => {
  try {
    const { code, items } = req.body; // items: array of { listingId, price, quantity, category }
    // `code` must be a string: a number/object would reach `.toUpperCase()`
    // and throw a TypeError -> 500. Reject non-strings outright.
    if (!code || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ message: 'Promo code is required' });
    }

    // Resolve against this cart's sellers: a code issued by another seller must
    // not apply, and legacy duplicate codes must never pick a seller by chance.
    // Every line costs a listing lookup, so an unbounded array let one public
    // request force an arbitrary fan-out against the database.
    const MAX_CART_LINES = 100;
    if (Array.isArray(items) && items.length > MAX_CART_LINES) {
      return res.status(400).json({
        message: `Cart has too many lines for promo validation (max ${MAX_CART_LINES})`,
        code: 'TOO_MANY_ITEMS',
      });
    }
    const cartListingIds = (items && Array.isArray(items) ? items : [])
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item) && isValidObjectId(item.listingId))
      .map((item) => item.listingId);
    const cartListings = cartListingIds.length > 0
      ? await Listing.find({ _id: { $in: cartListingIds } }).select('seller')
      : [];
    const cartSellerIds = [...new Set(cartListings.map((listing) => String(listing.seller)))];
    const resolved = await findPromoForCart(code, cartSellerIds);
    if (resolved.ambiguous) {
      return res.status(409).json({
        message: 'This promo code belongs to more than one seller in your cart. Please contact support.',
      });
    }
    const promo = resolved.promo;
    if (!promo) return res.status(400).json({ message: 'Invalid promo code' });

    // A deactivated campaign must stop discounting immediately. The `use`
    // endpoint already refuses inactive codes; validation used to keep telling
    // the buyer the code was valid, so a seller could only switch a campaign
    // off by deleting it.
    if (promo.isActive === false) {
      return res.status(400).json({ message: 'Promo code is not active' });
    }

    // Check expiration
    if (promo.expiresAt && promo.expiresAt < new Date()) {
      return res.status(400).json({ message: 'Promo code has expired' });
    }

    // Check usage limit
    if (promo.usageLimit > 0 && promo.usageCount >= promo.usageLimit) {
      return res.status(400).json({ message: 'Promo code usage limit reached' });
    }

    // Calculate total — restricted to items that belong to the promo's own
    // seller. Promo documents are seller-scoped (creation enforces per-seller
    // uniqueness), so honouring a code against ANOTHER seller's items (or
    // counting their items toward minPurchase) is wrong. If none of the cart
    // items belong to the promo's seller, the code does not apply.
    let total = 0;
    let eligibleTotal = 0;
    // A cart can repeat the same listing on several lines, but the item (and
    // its price) exists once. Counting each repeat added its full price toward
    // minPurchase, so sending one $100 item twice unlocked a $150-minimum code.
    const countedListings = new Set();
    // Promo thresholds are authored in USD (the seller dashboard shows them as
    // "$X"), so every eligible line counts at its USD value rather than at face
    // value in whatever currency the listing happens to use.
    let eligibleUsd = 0;
    if (items && Array.isArray(items)) {
      for (const item of items) {
        // Hostile-input guards: a non-object entry (e.g. `[null]`) would throw
        // on property access, and a malformed listingId would CastError inside
        // findById. Skip such lines instead of crashing.
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        if (!isValidObjectId(item.listingId)) continue;
        if (countedListings.has(String(item.listingId))) continue;
        countedListings.add(String(item.listingId));
        const listing = await Listing.findById(item.listingId);
        // Never trust client-supplied price or allow missing listings to count
        // toward a discount. Promo validation is a pricing decision and must
        // use the current server-side listing price.
        if (!listing) continue;
        // A promo is a discount on something the buyer can actually buy: a
        // sold/paused listing used to quote a discount, and count toward the
        // minimum spend, on an item nobody could check out.
        // `status` is absent on legacy/seeded rows, which checkout still sells;
        // only an explicitly non-active listing is unbuyable.
        if ((listing.status && listing.status !== 'active')
          || listing.available === false || listing.sold) continue;
        // Seller scoping: only the promo owner's items are eligible.
        if (String(listing.seller) !== String(promo.seller)) continue;
        // Category restriction (unchanged).
        if (promo.applicableCategories && promo.applicableCategories.length > 0
            && !promo.applicableCategories.includes(listing.category)) continue;
        // Never count more units than the listing has in stock: an unbounded
        // client quantity unlocked the discount on an impossible cart.
        const requested = Number.isInteger(item.quantity) && item.quantity > 0 ? item.quantity : 1;
        const stock = Number.isInteger(listing.quantity) ? Math.max(1, listing.quantity) : 1;
        const quantity = Math.min(requested, stock);
        const lineTotal = listing.price * quantity;
        eligibleUsd += toUsdAmount(lineTotal, listing.currency);
        total += lineTotal;
        eligibleTotal += lineTotal;
      }
    }

    if (items && Array.isArray(items) && items.length > 0 && eligibleTotal === 0) {
      return res.status(400).json({
        message: 'This promo code does not apply to the items in your cart',
      });
    }

    // Check minimum purchase
    if (Math.round(eligibleUsd * 100) / 100 + 1e-9 < promo.minPurchaseAmount) {
      return res.status(400).json({
        message: `Minimum purchase amount of ${formatMoney(promo.minPurchaseAmount, 'USD')} required for this promo code`,
      });
    }

    // Calculate discount
    // Promo values are USD (a fixed discount is subtracted from a USD charge),
    // so the discount is computed on the USD value of the eligible lines: 10%
    // of a €100 cart is 10% of $108.70, not 10% of 100.
    let discountAmount;
    if (promo.discountType === 'percentage') {
      discountAmount = (eligibleUsd * promo.discountValue) / 100;
    } else {
      discountAmount = promo.discountValue;
    }
    // The cap is the seller's own ceiling on what a campaign can cost them and
    // applies to fixed codes too: a "$50 off, max $20" code used to grant $50.
    if (promo.maxDiscountAmount > 0 && discountAmount > promo.maxDiscountAmount) {
      discountAmount = promo.maxDiscountAmount;
    }

    // CAP: a discount can never exceed what the buyer is paying, otherwise
    // checkout totals go NEGATIVE (a $100-off code on a $40 cart must
    // discount $40, not $100).
    discountAmount = Math.max(0, Math.min(discountAmount, eligibleUsd));

    res.json({
      valid: true,
      promo: {
        _id: promo._id,
        code: promo.code,
        discountType: promo.discountType,
        discountValue: promo.discountValue,
        // Both amounts are USD values of the eligible lines.
        discountAmount: Math.round(discountAmount * 100) / 100,
        discountCurrency: 'USD',
        eligibleTotal: Math.round(eligibleUsd * 100) / 100,
        description: promo.description,
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/promos/:id/use - Mark promo code as used.
// GUARDS: a code that is inactive, expired, or past its usageLimit must not
// consume another use — the client calls this at checkout, so without the
// limit check a "limited" code kept working forever.
//
// SINGLE-USE-PER-ORDER (round 32): confirm-batch already consumes one use
// server-side when an order is placed with this promo. Legacy/other clients
// ALSO call this endpoint right after the order is created, which burned a
// SECOND use per order — a usageLimit:10 campaign died after 5 orders (sellers
// lost campaign reach, buyers lost the discount). When an order already
// recorded this promo for this buyer, this endpoint is a no-op that reports
// the current count instead of charging the budget again.
router.post('/:id/use', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid promo code ID' });
    const promo = await Promo.findById(req.params.id);
    if (!promo) return res.status(404).json({ message: 'Promo code not found' });

    if (!promo.isActive) {
      return res.status(400).json({ message: 'Promo code is not active' });
    }
    if (promo.expiresAt && promo.expiresAt < new Date()) {
      return res.status(400).json({ message: 'Promo code has expired' });
    }

    // Already consumed by a placed order? Nothing to count.
    const alreadyCounted = await Transaction.exists({
      buyer: req.user._id,
      promoId: promo._id,
    });
    if (alreadyCounted) {
      return res.json({
        message: 'Promo code already counted for this order',
        usageCount: promo.usageCount || 0,
        alreadyCounted: true,
      });
    }

    // A standalone redemption (no order behind it) is allowed once per
    // customer, atomically. Unbounded increments let any authenticated caller
    // holding a promo id loop this endpoint and drain the seller's usageLimit,
    // locking real buyers out of the campaign; a per-customer record keeps a
    // legitimate checkout-flow redemption while making the attack bounded.
    // Order-backed uses never reach here (the alreadyCounted branch above).
    const usageFilter = { _id: promo._id, usedBy: { $ne: req.user._id } };
    if (promo.usageLimit > 0) usageFilter.usageCount = { $lt: promo.usageLimit };
    const claimed = await Promo.findOneAndUpdate(
      usageFilter,
      { $inc: { usageCount: 1 }, $addToSet: { usedBy: req.user._id } },
      { new: true }
    );
    if (!claimed) {
      const fresh = await Promo.findById(promo._id).lean();
      const alreadyRedeemed = (fresh?.usedBy || []).some((id) => String(id) === String(req.user._id));
      if (alreadyRedeemed) {
        return res.status(400).json({ message: 'You have already used this promo code' });
      }
      return res.status(400).json({ message: 'Promo code usage limit reached' });
    }

    res.json({ message: 'Promo code used', usageCount: claimed.usageCount });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;