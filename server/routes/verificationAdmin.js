const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { adminAuth } = require('../middleware/admin');
const User = require('../models/User');
const SellerVerification = require('../models/SellerVerification');
const SellerReinstatementRequest = require('../models/SellerReinstatementRequest');
const { isValidObjectId } = require('../utils/validators');
const { signedVerificationDocumentUrl } = require('../services/verificationDocuments');
const { reinstateSeller } = require('../utils/sellerProbation');
const { isUnderReview } = require('../utils/sellerModeration');

router.use(auth, adminAuth);

const notifySeller = async (sellerId, message) => {
  try {
    const user = await User.findById(sellerId);
    if (!user) return;
    user.notifications = user.notifications || [];
    user.notifications.unshift({ type: 'system', message, read: false, createdAt: new Date() });
    if (user.notifications.length > 200) user.notifications.length = 200;
    await user.save();
  } catch (error) {
    console.error('Could not notify seller:', error.message);
  }
};

// GET /api/admin/verifications - identity submissions awaiting review
router.get('/', async (req, res) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
    const allowed = ['pending', 'approved', 'rejected', 'needs_more_info'];
    if (!allowed.includes(status)) {
      return res.status(400).json({ message: 'Invalid verification status filter' });
    }
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));

    const filter = { status };
    const [items, total] = await Promise.all([
      SellerVerification.find(filter)
        .sort({ submittedAt: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('seller', 'name email createdAt moderation')
        .lean(),
      SellerVerification.countDocuments(filter),
    ]);

    res.json({
      verifications: items.map((item) => ({
        _id: item._id,
        status: item.status,
        legalName: item.legalName,
        documentType: item.documentType,
        country: item.country,
        submittedAt: item.submittedAt,
        documentCount: (item.documents || []).length,
        submissionCount: item.submissionCount,
        seller: item.seller,
      })),
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error('Admin verification list error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/admin/verifications/reinstatements - re-enable requests
router.get('/reinstatements', async (req, res) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
    if (!['pending', 'approved', 'rejected', 'cancelled'].includes(status)) {
      return res.status(400).json({ message: 'Invalid reinstatement status filter' });
    }
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));

    const [items, total] = await Promise.all([
      SellerReinstatementRequest.find({ status })
        .sort({ createdAt: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('seller', 'name email role createdAt moderation')
        .populate('verification', 'status legalName submittedAt')
        .lean(),
      SellerReinstatementRequest.countDocuments({ status }),
    ]);

    // The decision is only safe when identity is approved, the account is
    // still on hold and it is not suspended. Surface the reason so the UI can
    // disable the button instead of letting an admin hit a guaranteed 409.
    res.json({
      requests: items.map((item) => {
        const seller = item.seller;
        let reinstateBlockedReason = '';
        if (item.status === 'pending') {
          if (!seller) reinstateBlockedReason = 'Seller account is unavailable.';
          else if (item.verification?.status !== 'approved') {
            reinstateBlockedReason = 'Approve the seller identity verification before reinstating.';
          } else if (seller.role === 'suspended') {
            reinstateBlockedReason = 'Unsuspend the account before reinstating the business.';
          } else if (!isUnderReview(seller)) {
            reinstateBlockedReason = 'Seller is no longer under review.';
          }
        }
        return {
          ...item,
          canReinstate: item.status === 'pending' && !reinstateBlockedReason,
          reinstateBlockedReason,
        };
      }),
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error('Admin reinstatement list error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/admin/verifications/reinstatements/:id/review
router.post('/reinstatements/:id/review', async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid request ID' });
    const decision = req.body?.decision;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 1000) : '';
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ message: 'decision must be approve or reject' });
    }

    const request = await SellerReinstatementRequest.findById(req.params.id);
    if (!request) return res.status(404).json({ message: 'Reinstatement request not found' });
    if (request.status !== 'pending') {
      return res.status(409).json({ message: 'This request has already been decided' });
    }

    const [seller, verification] = await Promise.all([
      User.findById(request.seller),
      SellerVerification.findById(request.verification),
    ]);
    if (!seller || seller.deletedAt) return res.status(404).json({ message: 'Seller not found' });

    if (decision === 'reject') {
      request.status = 'rejected';
      request.reviewedAt = new Date();
      request.reviewedBy = req.user._id;
      request.decisionNote = note;
      await request.save();
      await notifySeller(
        seller._id,
        `Your request to reopen your business was declined.${note ? ` Reason: ${note}` : ''}`,
      );
      return res.json({ message: 'Reinstatement request rejected', request });
    }

    // Identity must be verified before the business is reopened.
    if (verification?.status !== 'approved') {
      return res.status(409).json({
        message: 'Approve the seller identity verification before reinstating the business',
        code: 'VERIFICATION_NOT_APPROVED',
      });
    }
    if (!isUnderReview(seller)) {
      request.status = 'cancelled';
      request.reviewedAt = new Date();
      request.reviewedBy = req.user._id;
      request.decisionNote = note;
      await request.save();
      return res.status(409).json({ message: 'Seller is no longer under review' });
    }
    if (seller.role === 'suspended') {
      return res.status(409).json({ message: 'Unsuspend the account before reinstating the business' });
    }

    const result = await reinstateSeller(seller, req.user._id, note || 'Identity verified, reinstatement approved');
    request.status = 'approved';
    request.reviewedAt = new Date();
    request.reviewedBy = req.user._id;
    request.decisionNote = note;
    await request.save();

    console.log(`[admin] ${req.user.email} approved reinstatement for seller ${seller._id}`);
    return res.json({
      message: result.shipFromIncomplete
        ? 'Seller verified and reinstated. Listings stay hidden until a valid ship-from address is saved.'
        : `Seller reinstated and ${result.restoredListings} listing(s) restored.`,
      restoredListings: result.restoredListings,
      shipFromIncomplete: Boolean(result.shipFromIncomplete),
      request,
    });
  } catch (error) {
    console.error('Admin reinstatement review error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/admin/verifications/:id - full detail with short-lived document URLs
router.get('/:id', async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid verification ID' });
    const verification = await SellerVerification.findById(req.params.id)
      .populate('seller', 'name email createdAt moderation shippingAddress');
    if (!verification) return res.status(404).json({ message: 'Verification not found' });

    const request = await SellerReinstatementRequest.findOne({
      seller: verification.seller._id,
    }).sort({ createdAt: -1 });

    res.json({
      verification: {
        _id: verification._id,
        status: verification.status,
        legalName: verification.legalName,
        businessName: verification.businessName,
        dateOfBirth: verification.dateOfBirth,
        documentType: verification.documentType,
        country: verification.country,
        address: verification.address,
        submittedAt: verification.submittedAt,
        reviewedAt: verification.reviewedAt,
        reviewNote: verification.reviewNote,
        rejectionReason: verification.rejectionReason,
        submissionCount: verification.submissionCount,
        seller: verification.seller,
        documents: (verification.documents || []).map((doc) => ({
          _id: doc._id,
          kind: doc.kind,
          mimeType: doc.mimeType,
          size: doc.size,
          page: doc.page || 1,
          pages: doc.pages || 1,
          uploadedAt: doc.uploadedAt,
          // Short-lived signed URL; the asset itself is authenticated.
          url: signedVerificationDocumentUrl(doc),
        })),
      },
      reinstatement: request,
    });
  } catch (error) {
    console.error('Admin verification detail error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/admin/verifications/:id/review
router.post('/:id/review', async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid verification ID' });
    const decision = req.body?.decision;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 1000) : '';
    if (!['approve', 'reject', 'needs_more_info'].includes(decision)) {
      return res.status(400).json({ message: 'decision must be approve, reject or needs_more_info' });
    }
    if (decision === 'reject' && !note) {
      return res.status(400).json({ message: 'A rejection reason is required' });
    }

    const verification = await SellerVerification.findById(req.params.id);
    if (!verification) return res.status(404).json({ message: 'Verification not found' });
    if (verification.status !== 'pending' && verification.status !== 'needs_more_info') {
      return res.status(409).json({ message: 'This verification has already been decided' });
    }

    // An identity decision is a trust grant on a live account. Approving one for
    // an anonymized seller blesses a seller that no longer exists (and the
    // notification below would silently no-op against the deleted row).
    const sellerAccount = await User.findById(verification.seller).select('deletedAt');
    if (!sellerAccount || sellerAccount.deletedAt) {
      return res.status(404).json({ message: 'Seller not found' });
    }

    verification.status = decision === 'approve'
      ? 'approved'
      : decision === 'reject' ? 'rejected' : 'needs_more_info';
    verification.reviewedAt = new Date();
    verification.reviewedBy = req.user._id;
    verification.reviewNote = note;
    verification.rejectionReason = decision === 'reject' ? note : '';
    await verification.save();

    const message = decision === 'approve'
      ? 'Your identity verification was approved.'
      : decision === 'reject'
        ? `Your identity verification was rejected.${note ? ` Reason: ${note}` : ''} You can resubmit corrected documents.`
        : `More information is needed for your identity verification.${note ? ` ${note}` : ''}`;
    await notifySeller(verification.seller, message);

    console.log(`[admin] ${req.user.email} ${decision} verification ${verification._id}`);
    return res.json({ message: 'Verification updated', verification });
  } catch (error) {
    console.error('Admin verification review error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;
