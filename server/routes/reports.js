const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const Report = require('../models/Report');
const { auth } = require('../middleware/auth');
const { adminAuth } = require('../middleware/admin');
const { isValidObjectId } = require('../utils/validators');

// POST /api/reports/client-error - crash telemetry from the client
// ErrorBoundary. Public by necessity (a render crash can happen before or
// without a session), rate limited per IP and size capped; the report is
// written to the server log and never stored, so it cannot become an
// unbounded write endpoint.
const CLIENT_ERROR_MESSAGE_MAX = 2000;
const CLIENT_ERROR_STACK_MAX = 8000;
const CLIENT_ERROR_URL_MAX = 500;

const clientErrorLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: false,
  legacyHeaders: false,
});

router.post('/client-error', clientErrorLimiter, (req, res) => {
  const { message, stack, componentStack, url, timestamp } = req.body || {};
  if (typeof message !== 'string' || message.trim().length === 0) {
    return res.status(400).json({ message: 'message is required' });
  }
  if (message.length > CLIENT_ERROR_MESSAGE_MAX
    || (stack && String(stack).length > CLIENT_ERROR_STACK_MAX)
    || (url && String(url).length > CLIENT_ERROR_URL_MAX)) {
    return res.status(400).json({ message: 'Crash report is too large' });
  }
  console.error('[client-error]', JSON.stringify({
    message: message.slice(0, CLIENT_ERROR_MESSAGE_MAX),
    stack: String(stack || '').slice(0, CLIENT_ERROR_STACK_MAX),
    componentStack: String(componentStack || '').slice(0, CLIENT_ERROR_STACK_MAX),
    url: String(url || '').slice(0, CLIENT_ERROR_URL_MAX),
    timestamp: timestamp || new Date().toISOString(),
  }));
  return res.status(204).end();
});

// POST /api/reports - Report a listing (validated: the listing must exist and
// the reason must be one of the moderation categories, so no orphan reports
// and no 500s from enum validation).
router.post('/', auth, async (req, res) => {
  try {
    const { listingId, reason, description } = req.body;
    // Must cover every category ReportModal offers, plus the legacy values
    // already stored on earlier reports.
    const VALID_REASONS = ['Inappropriate', 'Counterfeit', 'Misleading', 'Prohibited', 'Spam', 'Wrong category', 'Other'];
    if (!VALID_REASONS.includes(reason)) {
      return res.status(400).json({ message: 'Invalid report reason' });
    }
    if (!listingId || !isValidObjectId(listingId)) {
      return res.status(400).json({ message: 'Invalid listing ID' });
    }
    const Listing = require('../models/Listing');
    const listing = await Listing.findById(listingId);
    if (!listing) {
      return res.status(404).json({ message: 'Listing not found' });
    }
    const report = await Report.create({
      reporter: req.user._id,
      listing: listingId,
      reason,
      description,
    });
    res.status(201).json({ message: 'Report submitted', report });
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: error.message });
    }
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/reports - Moderation queue (admin only: contains reporter PII)
router.get('/', auth, adminAuth, async (req, res) => {
  try {
    // The queue grows forever; without a bounded page size one admin request
    // materialised (and populated) every report ever filed. `page` makes the
    // older rows reachable at all: the endpoint had no skip, so everything
    // past the first `limit` could never be reviewed.
    //
    // `status` must be a plain string: `?status[$ne]=pending` arrives as an
    // object, and copying that into the filter is a NoSQL operator injection.
    const { status } = req.query;
    if (status !== undefined && typeof status !== 'string') {
      return res.status(400).json({ message: 'Invalid status filter' });
    }
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 100, 200));
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const query = {};
    if (status) {
      if (!['pending', 'resolved', 'dismissed'].includes(status)) {
        return res.status(400).json({ message: 'Invalid report status' });
      }
      query.status = status;
    }
    const reports = await Report.find(query)
      .populate('reporter', 'name email')
      .populate('listing', 'title')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);
    res.json(reports);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PATCH /api/reports/:id/status - Update report status (admin only)
router.patch('/:id/status', auth, adminAuth, async (req, res) => {
  try {
    // A malformed id used to reach findByIdAndUpdate and throw a CastError (500).
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: 'Invalid report ID' });
    }
    const { status } = req.body;
    // `findByIdAndUpdate` does NOT run schema validators, so an arbitrary
    // status used to be persisted silently. Validate against the model enum
    // explicitly (and only then ask Mongoose to run validators too).
    const VALID_STATUSES = ['pending', 'resolved', 'dismissed'];
    if (!VALID_STATUSES.includes(status)) {
      return res.status(400).json({ message: 'Invalid report status' });
    }
    const report = await Report.findByIdAndUpdate(
      req.params.id,
      { status },
      { new: true, runValidators: true }
    );
    if (!report) return res.status(404).json({ message: 'Report not found' });
    res.json(report);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;