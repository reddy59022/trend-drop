const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { adminAuth } = require('../middleware/admin');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const Listing = require('../models/Listing');
const { isValidObjectId } = require('../utils/validators');
const velocityTracker = require('../utils/velocityTracker');

// ===================== FRAUD DETECTION CHECK =====================
// POST /api/fraud/check - Check transaction for fraud risk
router.post('/check', auth, async (req, res) => {
  try {
    const { listingId, amount, ipAddress, userAgent } = req.body;
    
    if (!listingId || amount === undefined || amount === null || amount === '') {
      return res.status(400).json({ message: 'listingId and amount are required' });
    }
    if (!isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listingId' });
    }
    const numericAmount = typeof amount === 'number' ? amount : NaN;
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ message: 'Amount must be greater than zero' });
    }
    
    const risks = [];
    let riskScore = 0;
    
    // Get user info
    const user = await User.findById(req.user._id);
    const listing = await Listing.findById(listingId);
    
    if (!listing) {
      risks.push({ type: 'invalid_listing', severity: 'high' });
      riskScore += 50;
    }
    
    // Check 1: Velocity - Too many transactions in short time
    const userId = req.user._id.toString();
    const recentCount = velocityTracker.count(userId, Date.now());
    
    if (recentCount > 5) {
      risks.push({ type: 'high_velocity', severity: 'medium', count: recentCount });
      riskScore += 20;
    }
    
    // Check 2: Multiple accounts from same IP (tracked in production)
    // In production, query database for other users with same IP
    
    // Check 3: Suspicious amount patterns
    if (numericAmount > 500) {
      risks.push({ type: 'high_value', severity: 'low', amount: numericAmount });
      riskScore += 15;
    }
    
    // Check 4: New account + high value
    const accountAge = Date.now() - new Date(user.createdAt).getTime();
    const accountAgeDays = Math.floor(accountAge / (1000 * 60 * 60 * 24));
    
    if (accountAgeDays < 7 && numericAmount > 100) {
      risks.push({ type: 'new_account_high_value', severity: 'medium', days: accountAgeDays });
      riskScore += 25;
    }
    
    // Check 5: Unusual location (if IP tracking enabled)
    if (ipAddress) {
      // In production: call IP geolocation API
      // For now, flag if IP is from high-risk country
      const highRiskCountries = ['KP', 'IR', 'SY', 'CU']; // Example high-risk countries
      // Mock check - in production use real IP geolocation
      risks.push({ type: 'ip_check', severity: 'info', ipAddress });
    }
    
    // Determine risk level
    let riskLevel = 'low';
    if (riskScore >= 50) riskLevel = 'high';
    else if (riskScore >= 25) riskLevel = 'medium';
    
    // Record this check for velocity tracking (bounded window + cap).
    velocityTracker.record(userId);
    
    res.json({
      riskScore,
      riskLevel,
      risks,
      recommendations: {
        manualReview: riskScore >= 25,
        additionalVerification: riskScore >= 50,
        decline: riskScore >= 75,
      },
    });
  } catch (error) {
    console.error('Fraud check error:', error);
    res.status(500).json({ message: 'Fraud check failed' });
  }
});

// ===================== GET RISK SETTINGS =====================
// GET /api/fraud/settings - Get platform risk settings
// Admin-only: these thresholds are the fraud model's trigger points (velocity,
// manual review, decline) and naming the high-risk countries tells an attacker
// exactly what to stay under. The only consumer is the admin console.
router.get('/settings', auth, adminAuth, (req, res) => {
  res.json({
    highValueThreshold: 500, // USD
    velocityThreshold: 5, // transactions per hour
    newAccountThresholdDays: 7,
    newAccountHighValueThreshold: 100,
    highRiskCountries: ['KP', 'IR', 'SY', 'CU'],
    manualReviewThreshold: 25,
    declineThreshold: 75,
  });
});

// ===================== FLAG TRANSACTION =====================
// POST /api/fraud/flag - Flag a transaction for manual review
router.post('/flag', auth, async (req, res) => {
  try {
    const { transactionId, reason, notes } = req.body;
    
    if (!transactionId || !isValidObjectId(transactionId)) {
      return res.status(400).json({ message: 'transactionId is required' });
    }

    // The flag is stored on the transaction document, so unvalidated input
    // bloat the ledger: a reason object was coerced to "[object Object]" and a
    // multi-kilobyte note was persisted verbatim. Both are admin-facing free
    // text with a fixed budget.
    if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.trim().length > 200)) {
      return res.status(400).json({ message: 'reason must be a string of at most 200 characters' });
    }
    if (notes !== undefined && notes !== null && (typeof notes !== 'string' || notes.trim().length > 2000)) {
      return res.status(400).json({ message: 'notes must be a string of at most 2000 characters' });
    }
    
    const transaction = await Transaction.findById(transactionId);
    if (!transaction) {
      return res.status(404).json({ message: 'Transaction not found' });
    }
    
    // Only allow flagging own transactions or admin flagging any
    if (String(transaction.buyer) !== String(req.user._id)) {
      // Check if admin
      const user = await User.findById(req.user._id);
      if (user.role !== 'admin') {
        return res.status(403).json({ message: 'Not authorized to flag this transaction' });
      }
    }
    
    transaction.fraudFlag = {
      flagged: true,
      reason: (typeof reason === 'string' && reason.trim()) || 'manual_review',
      notes: typeof notes === 'string' ? notes.trim() : undefined,
      flaggedAt: new Date(),
      flaggedBy: req.user._id,
    };
    await transaction.save();
    
    res.json({ flagged: true, transaction });
  } catch (error) {
    console.error('Fraud flag error:', error);
    res.status(500).json({ message: 'Failed to flag transaction' });
  }
});

module.exports = router;