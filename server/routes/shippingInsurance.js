const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const ShippingInsurance = require('../models/ShippingInsurance');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const { isValidObjectId } = require('../utils/validators');
const { toUsdAmount, currencies, convertPrice } = require('../config/currencies');
const { adminAuth } = require('../middleware/admin');

// ===================== SELLER SHIPPING INSURANCE =====================
// Optional insurance for sellers to protect against shipping loss/damage

// GET /api/shipping-insurance/settings - Get insurance settings (public)
router.get('/settings', (req, res) => {
  res.json({
    enabled: true,
    coverageTypes: {
      basic: { limit: 100, rate: 0.03, description: 'Up to $100 coverage' },
      standard: { limit: 500, rate: 0.02, description: 'Up to $500 coverage' },
      premium: { limit: 2000, rate: 0.015, description: 'Up to $2000 coverage' },
    },
    minPremium: 2,
    expirationDays: 7,
  });
});

// POST /api/shipping-insurance/calculate - Calculate premium
router.post('/calculate', async (req, res) => {
  try {
    const { itemValue, coverageType = 'standard', currency } = req.body;
    const requestedCurrency = String(currency || 'USD').toUpperCase();
    if (!currencies[requestedCurrency]) {
      return res.status(400).json({ message: 'Unsupported currency code' });
    }
    const validCoverageTypes = ['basic', 'standard', 'premium'];
    const numericItemValue = typeof itemValue === 'number' ? itemValue : NaN;

    if (!Number.isFinite(numericItemValue) || numericItemValue <= 0) {
      return res.status(400).json({ message: 'Valid item value is required' });
    }
    if (!validCoverageTypes.includes(coverageType)) {
      return res.status(400).json({ message: 'Unsupported coverage type' });
    }

    // Premium and coverage limits are USD charges; the item value arrives in
    // the seller's listing currency, so the premium is computed on its USD
    // value (2% of ¥60000 was ¥1200 "dollars" before this).
    const itemValueUsd = toUsdAmount(numericItemValue, requestedCurrency);
    const premium = ShippingInsurance.calculatePremium(itemValueUsd, coverageType);
    const limit = ShippingInsurance.getCoverageLimit(coverageType);

    res.json({
      itemValue: numericItemValue,
      itemValueCurrency: requestedCurrency,
      coverageType,
      premium,
      limit,
      // Premium and limit are always charged in the platform's USD wallet.
      currency: 'USD',
    });
  } catch (error) {
    console.error('Calculate insurance error:', error);
    res.status(500).json({ message: 'Failed to calculate insurance' });
  }
});

// POST /api/shipping-insurance/purchase - Purchase insurance for a transaction
router.post('/purchase', auth, async (req, res) => {
  try {
    const { transactionId, coverageType = 'standard' } = req.body;
    const validCoverageTypes = ['basic', 'standard', 'premium'];

    if (!transactionId || !isValidObjectId(transactionId)) {
      return res.status(400).json({ message: 'Transaction ID is required' });
    }

    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      return res.status(404).json({ message: 'Transaction not found' });
    }
    if (!validCoverageTypes.includes(coverageType)) {
      return res.status(400).json({ message: 'Unsupported coverage type' });
    }

    // Only seller can purchase insurance
    if (String(transaction.seller) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only seller can purchase insurance' });
    }

    // Insurance must be bought before the parcel leaves the seller. Allowing
    // it after shipment (or on a completed/cancelled/refunded/disputed sale)
    // let a seller insure a loss that had already happened and claim against
    // it. Only an active, pre-shipment sale is insurable.
    const INSURABLE_STATUSES = ['paid', 'processing'];
    if (!INSURABLE_STATUSES.includes(transaction.status)) {
      return res.status(400).json({ message: 'This transaction can no longer be insured' });
    }

    // Check if insurance already exists
    const existing = await ShippingInsurance.findOne({ transaction: transactionId });
    if (existing) {
      return res.status(400).json({ message: 'Insurance already purchased for this transaction' });
    }

    const itemValue = transaction.paymentBreakdown?.subtotal || transaction.itemPrice || 0;
    const policyCurrency = transaction.currency || 'USD';
    // The stored item value stays in the sale's currency; the premium and the
    // coverage limit are USD amounts, so they are derived from its USD value.
    const premium = ShippingInsurance.calculatePremium(toUsdAmount(itemValue, policyCurrency), coverageType);
    const limit = ShippingInsurance.getCoverageLimit(coverageType);

    let insurance;
    try {
      insurance = await ShippingInsurance.create({
        transaction: transactionId,
        seller: req.user._id,
        itemValue,
        premium,
        currency: policyCurrency,
        coverageType,
        coverageLimit: limit,
        // Premium/limit are USD: record the value they were computed from.
        itemValueUsd: toUsdAmount(itemValue, policyCurrency),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
      });
    } catch (createError) {
      // The unique transaction index serializes concurrent purchases. The
      // loser gets the same user-facing result as the pre-check duplicate.
      if (createError?.code === 11000) {
        return res.status(400).json({ message: 'Insurance already purchased for this transaction' });
      }
      throw createError;
    }

    res.status(201).json({ insurance });
  } catch (error) {
    console.error('Purchase insurance error:', error);
    res.status(500).json({ message: 'Failed to purchase insurance' });
  }
});

// GET /api/shipping-insurance/my - Get seller's insurance policies
router.get('/my', auth, async (req, res) => {
  try {
    // A long-running seller accumulates policies forever; honour the page size
    // and keep the populated transaction lookups bounded.
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 100, 200));
    const policies = await ShippingInsurance.find({ seller: req.user._id })
      .populate('transaction', 'status itemPrice')
      .sort({ createdAt: -1 })
      .limit(limit);

    res.json({ policies });
  } catch (error) {
    console.error('Get insurance policies error:', error);
    res.status(500).json({ message: 'Failed to fetch insurance policies' });
  }
});

// GET /api/shipping-insurance/admin/claims - Admin queue of insurance claims
router.get('/admin/claims', auth, adminAuth, async (req, res) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
    if (!['pending', 'approved', 'denied', 'all'].includes(status)) {
      return res.status(400).json({ message: 'status must be pending, approved, denied or all' });
    }
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 100));
    // `all` used to query `{}`, so the claim queue listed every policy ever
    // sold — including policies nobody had claimed — as if it were a claim.
    const query = status === 'all'
      ? { 'claim.status': { $in: ['pending', 'approved', 'denied'] } }
      : { 'claim.status': status };
    const claims = await ShippingInsurance.find(query)
      .populate('seller', 'name email')
      .populate('transaction', 'status itemPrice currency')
      .sort({ createdAt: -1 })
      .limit(limit);
    res.json({ claims });
  } catch (error) {
    console.error('List insurance claims error:', error);
    res.status(500).json({ message: 'Failed to list insurance claims' });
  }
});

// POST /api/shipping-insurance/:id/claim - File a claim
router.post('/:id/claim', auth, async (req, res) => {
  try {
    const { reason, description, evidence } = req.body;
    const insuranceId = req.params.id;
    if (!isValidObjectId(insuranceId)) {
      return res.status(400).json({ message: 'Invalid insurance ID' });
    }
    // A claim is a money movement: it must say why the parcel was lost or
    // damaged, and the free-text/evidence fields are storage the buyer and
    // seller control, so they are bounded and shape-checked.
    if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 200) {
      return res.status(400).json({ message: 'reason is required and must be at most 200 characters' });
    }
    if (description !== undefined && description !== null && typeof description !== 'string') {
      return res.status(400).json({ message: 'description must be a string' });
    }
    if (typeof description === 'string' && description.length > 2000) {
      return res.status(400).json({ message: 'description must be at most 2000 characters' });
    }
    // The admin queue renders evidence as links, so only real http(s) URLs may
    // be stored: a `javascript:` value became a script in a reviewer's browser.
    if (evidence !== undefined && evidence !== null
        && (!Array.isArray(evidence) || evidence.length > 10
          || evidence.some((url) => typeof url !== 'string' || url.length > 1000
            || !/^https?:\/\//i.test(url.trim())))) {
      return res.status(400).json({ message: 'evidence must be an array of at most 10 http(s) URLs' });
    }

    const insurance = await ShippingInsurance.findById(insuranceId);
    if (!insurance) {
      return res.status(404).json({ message: 'Insurance not found' });
    }

    // Only seller can file claim
    if (String(insurance.seller) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only seller can file claim' });
    }

    // Check insurance is active and not expired
    if (insurance.status !== 'active') {
      return res.status(400).json({ message: 'Insurance is not active' });
    }

    // A cancelled or fully refunded sale has already been unwound by the
    // platform; paying a loss claim against it would reimburse coverage for
    // money that was never actually at risk.
    const insuredTransaction = await Transaction.findById(insurance.transaction).select('status');
    const UNINSURABLE_AFTER_SALE = [
      'cancelled', 'cancelled_by_buyer', 'cancelled_by_seller', 'auto_cancelled',
      'refunded', 'chargeback_lost',
    ];
    if (insuredTransaction && UNINSURABLE_AFTER_SALE.includes(insuredTransaction.status)) {
      return res.status(400).json({ message: 'This transaction can no longer be insured' });
    }

    if (insurance.expiresAt < new Date()) {
      insurance.status = 'expired';
      await insurance.save();
      return res.status(400).json({ message: 'Insurance has expired' });
    }

    // Check if claim already filed
    if (insurance.claim?.status) {
      return res.status(400).json({ message: 'Claim already filed' });
    }

    const reasonText = reason.trim();
    // CLAIM ATOMICALLY. `insurance.save()` threw VersionError whenever anything
    // else touched the policy, answering 500 with no claim recorded — and two
    // concurrent requests could otherwise both file one.
    const claimedPolicy = await ShippingInsurance.findOneAndUpdate(
      {
        _id: insurance._id,
        seller: req.user._id,
        status: 'active',
        $or: [
          { claim: { $exists: false } },
          { claim: null },
          { 'claim.status': { $exists: false } },
          { 'claim.status': null },
        ],
      },
      {
        $set: {
          claim: {
            filedAt: new Date(),
            reason: reasonText,
            description,
            evidence: evidence || [],
            status: 'pending',
          },
          status: 'claimed',
        },
      },
      { new: true },
    );
    if (!claimedPolicy) {
      return res.status(400).json({ message: 'Claim already filed' });
    }

    // The claim queue is the ADMIN'S work list: the notice went onto the
    // seller's own notifications, so no administrator ever learned a claim had
    // been filed. Both writes are atomic — a concurrent account write used to
    // throw VersionError and answer 500 after the claim was recorded.
    await Promise.all([
      User.updateMany(
        { role: 'admin' },
        {
          $push: {
            notifications: {
              $each: [{
                type: 'system',
                transaction: claimedPolicy.transaction,
                message: `Insurance claim filed for transaction ${claimedPolicy.transaction}. Reason: ${reasonText}`,
              }],
              $position: 0,
            },
          },
        },
      ),
      User.updateOne(
        { _id: req.user._id },
        {
          $push: {
            notifications: {
              $each: [{
                type: 'system',
                transaction: claimedPolicy.transaction,
                message: `Your insurance claim for transaction ${claimedPolicy.transaction} has been filed and is awaiting review.`,
              }],
              $position: 0,
            },
          },
        },
      ),
    ]).catch((notifyError) => {
      // The claim itself is recorded; a notification failure must not turn it
      // into an error the seller retries.
      console.error('Insurance claim notification failed:', notifyError.message);
    });

    res.json({ insurance: claimedPolicy });
  } catch (error) {
    console.error('File claim error:', error);
    res.status(500).json({ message: 'Failed to file claim' });
  }
});

// PUT /api/shipping-insurance/:id/claim/review - Admin approves or denies a claim.
// Without this route every filed claim stayed 'pending' forever, so an approved
// refund could never be reached. The payout is credited net of the premium so
// coverage is not free.
router.put('/:id/claim/review', auth, adminAuth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid insurance ID' });
    }
    const { status, payoutAmount, notes } = req.body;
    if (!['approved', 'denied'].includes(status)) {
      return res.status(400).json({ message: 'status must be approved or denied' });
    }
    // The note is stored on the policy and shown to the seller; an unbounded
    // body was persisted verbatim.
    if (notes !== undefined && notes !== null
        && (typeof notes !== 'string' || notes.length > 2000)) {
      return res.status(400).json({ message: 'notes must be a string of at most 2000 characters' });
    }

    const insurance = await ShippingInsurance.findById(req.params.id);
    if (!insurance) {
      return res.status(404).json({ message: 'Insurance not found' });
    }
    if (insurance.status !== 'claimed' || insurance.claim?.status !== 'pending') {
      return res.status(400).json({ message: 'No pending claim to review' });
    }

    insurance.claim = {
      ...(insurance.claim || {}),
      reviewedAt: new Date(),
      reviewedBy: req.user._id,
      reviewNotes: typeof notes === 'string' ? notes : '',
    };

    if (status === 'denied') {
      insurance.claim.status = 'denied';
      await insurance.save();
      return res.json({ insurance });
    }

    // Coverage limits are USD platform amounts; the payout is credited to a
    // local-currency balance, so the limit and premium are converted into the
    // policy currency first. Without this a €1000 parcel with $100 of basic
    // cover paid out €100 (≈$109) and deducted a USD premium as euros.
    const policyCurrency = String(insurance.currency || 'USD').toUpperCase();
    const limitLocal = convertPrice(
      ShippingInsurance.getCoverageLimit(insurance.coverageType),
      policyCurrency,
    );
    const maxPayout = Math.min(Number(insurance.itemValue) || 0, limitLocal);
    const grossPayout = payoutAmount === undefined || payoutAmount === null
      ? maxPayout
      : Number(payoutAmount);
    if (!Number.isFinite(grossPayout) || grossPayout < 0 || grossPayout > maxPayout) {
      return res.status(400).json({ message: `payoutAmount must be between 0 and ${maxPayout}` });
    }

    // Collect the premium from the payout (never below zero). `premiumDeducted`
    // makes the later refund idempotent and avoids deducting it twice.
    const premiumLocal = convertPrice(insurance.premium || 0, policyCurrency);
    const netPayout = Math.max(0, Math.round((grossPayout - premiumLocal) * 100) / 100);
    insurance.claim.status = 'approved';
    insurance.claim.payoutAmount = netPayout;
    insurance.claim.premiumDeducted = true;
    insurance.claim.payoutCurrency = policyCurrency;
    await insurance.save();

    res.json({ insurance });
  } catch (error) {
    console.error('Review insurance claim error:', error);
    res.status(500).json({ message: 'Failed to review insurance claim' });
  }
});

// POST /api/shipping-insurance/:id/refund - Process insurance refund
router.post('/:id/refund', auth, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid insurance ID' });
    }
    const insurance = await ShippingInsurance.findById(req.params.id);
    if (!insurance) {
      return res.status(404).json({ message: 'Insurance not found' });
    }

    // Only seller can request refund
    if (String(insurance.seller) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only seller can request refund' });
    }

    // Check insurance is active and shipping lost
    if (insurance.refunded || insurance.claim?.paidAt) {
      return res.status(400).json({ message: 'Insurance refund already processed' });
    }
    if (insurance.status !== 'claimed' || insurance.claim?.status !== 'approved') {
      return res.status(400).json({ message: 'Insurance claim not approved for refund' });
    }

    // Claim the insurance payout atomically. The previous read/check/save
    // sequence allowed two concurrent requests to both credit the seller.
    const paidAt = new Date();
    const settlementCurrency = String(insurance.currency || 'USD').toUpperCase();
    const claimed = await ShippingInsurance.findOneAndUpdate(
      {
        _id: insurance._id,
        seller: req.user._id,
        status: 'claimed',
        'claim.status': 'approved',
        refunded: false,
      },
      {
        $set: {
          refunded: true,
          status: 'claimed',
          'claim.paidAt': paidAt,
          // Normalised, like every amount computed below: storing the raw
          // lower-case code made the ledger disagree with the payout itself.
          'claim.payoutCurrency': settlementCurrency,
        },
      },
      { new: true }
    );
    if (!claimed) {
      return res.status(400).json({ message: 'Insurance refund already processed' });
    }

    // New approvals store the net (premium-deducted) amount. Legacy approvals
    // stored the gross coverage, so deduct the premium unless already done.
    let payoutAmount = claimed.claim?.payoutAmount;
    if (payoutAmount === undefined || payoutAmount === null) {
      // Legacy approvals stored no payout; rebuild it in the policy currency.
      payoutAmount = Math.min(
        claimed.itemValue,
        convertPrice(ShippingInsurance.getCoverageLimit(claimed.coverageType), settlementCurrency),
      );
    }
    if (!claimed.claim?.premiumDeducted) {
      payoutAmount = Math.max(0, Math.round((payoutAmount - convertPrice(claimed.premium || 0, settlementCurrency)) * 100) / 100);
    }
    const seller = await User.findOneAndUpdate(
      { _id: req.user._id },
      {
        $inc: {
          'balance.available': payoutAmount,
          'balance.totalEarned': payoutAmount,
        },
      },
      { new: true }
    );
    if (!seller) {
      // Restore the claim if the seller disappeared between authentication and
      // crediting. This keeps the payout retryable rather than losing money.
      await ShippingInsurance.updateOne(
        { _id: claimed._id, refunded: true, 'claim.paidAt': paidAt },
        { $set: { refunded: false }, $unset: { 'claim.paidAt': '', 'claim.payoutCurrency': '' } }
      );
      return res.status(404).json({ message: 'Seller not found' });
    }

    const insuranceAfterPayment = await ShippingInsurance.findById(claimed._id);

    res.json({
      message: 'Insurance refund processed',
      insurance: insuranceAfterPayment,
    });
  } catch (error) {
    console.error('Insurance refund error:', error);
    res.status(500).json({ message: 'Failed to process insurance refund' });
  }
});

module.exports = router;