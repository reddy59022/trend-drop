const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const User = require('../models/User');
const SellerVerification = require('../models/SellerVerification');
const SellerReinstatementRequest = require('../models/SellerReinstatementRequest');
const { uploadKycDocuments, validateKycDocuments, KYC_FIELD_KINDS } = require('../middleware/kycUpload');
const {
  MAX_KYC_PDF_PAGES,
  uploadVerificationDocument,
  deleteVerificationDocument,
} = require('../services/verificationDocuments');
const { isUnderReview } = require('../utils/sellerModeration');

const REQUIRED_DOCUMENT_KINDS = ['government_id', 'selfie'];
const OPTIONAL_DOCUMENT_KINDS = ['proof_of_address', 'business_registration'];
const DOCUMENT_TYPES = ['passport', 'drivers_license', 'national_id'];

const cleanString = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

const isAdult = (date) => {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return false;
  const now = new Date();
  let age = now.getUTCFullYear() - date.getUTCFullYear();
  const month = now.getUTCMonth() - date.getUTCMonth();
  if (month < 0 || (month === 0 && now.getUTCDate() < date.getUTCDate())) age -= 1;
  return age >= 18 && age <= 120;
};

/** Seller-facing shape. No storage ids, no URLs, no reviewer identity. */
const serializeVerification = (verification) => {
  if (!verification) {
    return {
      status: 'not_submitted',
      submittedAt: null,
      reviewedAt: null,
      rejectionReason: '',
      reviewNote: '',
      documentKinds: [],
      requiredDocuments: REQUIRED_DOCUMENT_KINDS,
    };
  }
  return {
    status: verification.status,
    submittedAt: verification.submittedAt,
    reviewedAt: verification.reviewedAt,
    rejectionReason: verification.rejectionReason || '',
    reviewNote: verification.reviewNote || '',
    documentKinds: (verification.documents || []).map((doc) => doc.kind),
    requiredDocuments: REQUIRED_DOCUMENT_KINDS,
  };
};

const serializeRequest = (request) => (request ? {
  _id: request._id,
  status: request.status,
  message: request.message,
  createdAt: request.createdAt,
  reviewedAt: request.reviewedAt,
  decisionNote: request.decisionNote || '',
} : null);

// GET /api/verification/me - current verification + reinstatement state
router.get('/me', auth, async (req, res) => {
  try {
    const [verification, request, user] = await Promise.all([
      SellerVerification.findOne({ seller: req.user._id }),
      SellerReinstatementRequest.findOne({ seller: req.user._id }).sort({ createdAt: -1 }),
      User.findById(req.user._id).select('moderation onboarding'),
    ]);

    const flagged = isUnderReview(user);
    const hasUsableVerification = ['pending', 'approved'].includes(verification?.status);
    let requestBlockedReason = '';
    if (flagged && request?.status !== 'pending' && !hasUsableVerification) {
      requestBlockedReason = ['rejected', 'needs_more_info'].includes(verification?.status)
        ? 'Resubmit corrected identity documents before requesting reinstatement.'
        : 'Upload your identity documents before requesting reinstatement.';
    }
    res.json({
      verification: serializeVerification(verification),
      reinstatement: serializeRequest(request),
      flagged,
      requiresAdminReview: Boolean(user?.moderation?.requiresAdminReview),
      canRequestReenable: flagged && hasUsableVerification && request?.status !== 'pending',
      canCancelReinstatement: request?.status === 'pending',
      requestBlockedReason,
      documents: {
        required: REQUIRED_DOCUMENT_KINDS,
        optional: OPTIONAL_DOCUMENT_KINDS,
        acceptedKinds: KYC_FIELD_KINDS,
        maxFileBytes: 8 * 1024 * 1024,
        maxPdfPages: MAX_KYC_PDF_PAGES,
        acceptedTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'],
      },
    });
  } catch (error) {
    console.error('Get verification error:', error);
    res.status(500).json({ message: 'Could not load verification status' });
  }
});

// POST /api/verification - submit identity documents for review
router.post('/', auth, uploadKycDocuments, validateKycDocuments, async (req, res) => {
  try {
    const body = req.body || {};
    const files = req.files && !Array.isArray(req.files) ? req.files : {};

    const legalName = cleanString(body.legalName, 120);
    const businessName = cleanString(body.businessName, 120);
    const documentType = cleanString(body.documentType, 30);
    const country = cleanString(body.country, 2).toUpperCase();
    const street1 = cleanString(body.street1, 120);
    const city = cleanString(body.city, 80);
    const state = cleanString(body.state, 80);
    const postalCode = cleanString(body.postalCode, 20);
    const addressCountry = cleanString(body.addressCountry || country, 2).toUpperCase();
    const dateOfBirth = body.dateOfBirth ? new Date(body.dateOfBirth) : null;

    if (legalName.length < 2) {
      return res.status(400).json({ message: 'Enter your full legal name as it appears on the document' });
    }
    if (!isAdult(dateOfBirth)) {
      return res.status(400).json({ message: 'You must be at least 18 years old and provide a valid date of birth' });
    }
    const { getCountry } = require('../config/countries');
    if (!/^[A-Z]{2}$/.test(country) || !/^[A-Z]{2}$/.test(addressCountry)
      || !getCountry(country) || !getCountry(addressCountry)) {
      // A syntactically valid but unreal market ('ZZ') was stored and then
      // failed every downstream check that resolves the reviewer's market.
      return res.status(400).json({ message: 'Provide a supported country code' });
    }
    if (!DOCUMENT_TYPES.includes(documentType)) {
      return res.status(400).json({ message: 'Choose passport, drivers license or national ID' });
    }
    if (!street1 || !city || !postalCode) {
      return res.status(400).json({ message: 'A complete address is required for identity verification' });
    }
    for (const kind of REQUIRED_DOCUMENT_KINDS) {
      if (!files[kind]?.length) {
        return res.status(400).json({
          message: kind === 'government_id'
            ? 'Upload a government-issued photo ID'
            : 'Upload a selfie holding your ID',
        });
      }
    }

    const existing = await SellerVerification.findOne({ seller: req.user._id });
    if (existing?.status === 'approved') {
      return res.status(409).json({ message: 'Your identity is already verified' });
    }
    if (existing?.status === 'pending') {
      return res.status(409).json({ message: 'Your documents are already under review' });
    }

    const uploaded = [];
    try {
      for (const kind of KYC_FIELD_KINDS) {
        const file = files[kind]?.[0];
        if (!file) continue;
        const stored = await uploadVerificationDocument(file);
        const pageCount = Math.max(1, Number(stored.pages) || 1);
        const isPdfDocument = stored.mimeType === 'application/pdf' || stored.format === 'pdf';
        if (isPdfDocument && pageCount > MAX_KYC_PDF_PAGES) {
          // The asset is already stored to learn its page count; remove it so a
          // rejected submission leaves no orphaned identity file.
          await deleteVerificationDocument(stored);
          const limitError = new Error(
            `PDF documents can have at most ${MAX_KYC_PDF_PAGES} pages. This file has ${pageCount}. Split it into smaller PDFs and upload again.`,
          );
          limitError.code = 'PDF_TOO_MANY_PAGES';
          throw limitError;
        }
        // A multi-page PDF is one stored asset but one reviewable page per
        // record, so a reviewer can open every page through its own signed URL.
        for (let page = 1; page <= pageCount; page += 1) {
          uploaded.push({ kind, ...stored, page });
        }
      }
    } catch (uploadError) {
      // Do not leave orphaned identity files behind if a later upload fails.
      await Promise.all(uploaded.map((doc) => deleteVerificationDocument(doc)));
      if (uploadError.code === 'PDF_TOO_MANY_PAGES') {
        return res.status(400).json({
          code: 'PDF_TOO_MANY_PAGES',
          message: uploadError.message,
        });
      }
      console.error('KYC upload failed:', uploadError.message);
      return res.status(502).json({ message: 'Could not store your documents. Please try again.' });
    }

    const verification = existing || new SellerVerification({ seller: req.user._id });
    // Replace previous documents only after the new ones are stored. Several
    // page records can share one Cloudinary asset, so destroy each asset once.
    const previousAssets = new Map();
    for (const doc of verification.documents || []) {
      if (doc.publicId) previousAssets.set(`${doc.resourceType}:${doc.publicId}`, doc);
    }
    await Promise.all([...previousAssets.values()].map((doc) => deleteVerificationDocument(doc)));

    verification.set({
      status: 'pending',
      legalName,
      businessName,
      documentType,
      dateOfBirth,
      country,
      address: { street1, city, state, postalCode, country: addressCountry },
      documents: uploaded,
      submittedAt: new Date(),
      reviewedAt: null,
      reviewedBy: null,
      reviewNote: '',
      rejectionReason: '',
      submissionCount: (verification.submissionCount || 0) + 1,
    });
    await verification.save();

    // Onboarding tracks that the seller supplied identity proof. Review status
    // remains separate (pending/approved/rejected) and is shown on the page.
    const seller = await User.findById(req.user._id).select('onboarding');
    if (seller) {
      if (!seller.onboarding) seller.onboarding = { completed: false, currentStep: 0 };
      seller.onboarding.steps = seller.onboarding.steps || {};
      seller.onboarding.steps.identityVerification = { completed: true, completedAt: new Date() };
      seller.markModified('onboarding');
      await seller.save();
    }

    res.status(201).json({
      message: 'Identity documents submitted. A reviewer will check them.',
      verification: serializeVerification(verification),
    });
  } catch (error) {
    console.error('Submit verification error:', error);
    res.status(500).json({ message: 'Could not submit identity documents' });
  }
});

// POST /api/verification/reinstate - flagged seller asks to reopen the business
router.post('/reinstate', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('moderation');
    if (!isUnderReview(user)) {
      return res.status(409).json({ message: 'Your account is not under review' });
    }

    const verification = await SellerVerification.findOne({ seller: req.user._id });
    if (!verification || !['pending', 'approved'].includes(verification.status)) {
      return res.status(428).json({
        code: 'VERIFICATION_REQUIRED',
        message: 'Upload your identity documents before requesting to reopen your business',
      });
    }

    const existing = await SellerReinstatementRequest.findOne({ seller: req.user._id, status: 'pending' });
    if (existing) {
      return res.json({
        message: 'Your reinstatement request is already under review',
        reinstatement: serializeRequest(existing),
      });
    }

    const message = cleanString(req.body?.message, 1000);
    const request = await SellerReinstatementRequest.create({
      seller: req.user._id,
      verification: verification._id,
      status: 'pending',
      message,
    });

    res.status(201).json({
      message: 'Reinstatement request submitted. A reviewer will check your identity and account.',
      reinstatement: serializeRequest(request),
    });
  } catch (error) {
    // The partial unique index is the concurrency guard for double-clicks.
    if (error.code === 11000) {
      return res.status(409).json({ message: 'A reinstatement request is already pending' });
    }
    console.error('Reinstatement request error:', error);
    res.status(500).json({ message: 'Could not submit the reinstatement request' });
  }
});

// POST /api/verification/reinstate/cancel - seller withdraws a pending appeal
router.post('/reinstate/cancel', auth, async (req, res) => {
  try {
    // findOneAndUpdate is the atomic guard: a double-click or a race with an
    // admin decision can only move the request out of pending once.
    const cancelled = await SellerReinstatementRequest.findOneAndUpdate(
      { seller: req.user._id, status: 'pending' },
      {
        $set: {
          status: 'cancelled',
          reviewedAt: new Date(),
          decisionNote: 'Withdrawn by seller',
        },
      },
      { new: true },
    );

    if (!cancelled) {
      return res.status(409).json({
        code: 'NO_PENDING_REINSTATEMENT',
        message: 'No reinstatement request is awaiting review',
      });
    }

    return res.json({
      message: 'Reinstatement request withdrawn. You can submit a new request when ready.',
      reinstatement: serializeRequest(cancelled),
    });
  } catch (error) {
    console.error('Cancel reinstatement request error:', error);
    return res.status(500).json({ message: 'Could not withdraw the reinstatement request' });
  }
});

module.exports = router;
module.exports.serializeVerification = serializeVerification;
