const mongoose = require('mongoose');

/**
 * Seller identity verification (KYC).
 *
 * Stores only what a reviewer needs. Identity numbers are NOT typed into the
 * platform: the government document image itself carries them, and the file is
 * stored in Cloudinary as an authenticated asset (never a public URL). Admin
 * views receive short-lived signed URLs generated on demand.
 *
 * One document per seller; a resubmission replaces the stored documents and
 * increments submissionCount so review history stays visible.
 */
const verificationDocumentSchema = new mongoose.Schema({
  kind: {
    type: String,
    enum: ['government_id', 'selfie', 'proof_of_address', 'business_registration'],
    required: true,
  },
  // Mock/test URL only. Production files are reached through signed URLs built
  // from publicId; this field is never a public Cloudinary delivery URL.
  url: { type: String, default: '' },
  publicId: { type: String, default: '' },
  resourceType: { type: String, default: 'image' },
  format: { type: String, default: '' },
  mimeType: { type: String, default: '' },
  size: { type: Number, default: 0 },
  // PDFs are stored once and reviewed page by page; images use page 1 of 1.
  page: { type: Number, default: 1 },
  pages: { type: Number, default: 1 },
  uploadedAt: { type: Date, default: Date.now },
}, { _id: true });

const sellerVerificationSchema = new mongoose.Schema({
  seller: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true,
    index: true,
  },
  status: {
    type: String,
    enum: ['not_submitted', 'pending', 'approved', 'rejected', 'needs_more_info'],
    default: 'not_submitted',
    index: true,
  },
  legalName: { type: String, default: '', maxlength: 120 },
  dateOfBirth: { type: Date, default: null },
  country: { type: String, default: '', maxlength: 2 },
  address: {
    street1: { type: String, default: '', maxlength: 120 },
    city: { type: String, default: '', maxlength: 80 },
    state: { type: String, default: '', maxlength: 80 },
    postalCode: { type: String, default: '', maxlength: 20 },
    country: { type: String, default: '', maxlength: 2 },
  },
  businessName: { type: String, default: '', maxlength: 120 },
  documentType: {
    type: String,
    enum: ['passport', 'drivers_license', 'national_id', ''],
    default: '',
  },
  documents: { type: [verificationDocumentSchema], default: [] },
  submittedAt: { type: Date, default: null },
  reviewedAt: { type: Date, default: null },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  reviewNote: { type: String, default: '', maxlength: 1000 },
  rejectionReason: { type: String, default: '', maxlength: 500 },
  submissionCount: { type: Number, default: 0 },
}, { timestamps: true });

sellerVerificationSchema.index({ status: 1, submittedAt: -1 });

module.exports = mongoose.model('SellerVerification', sellerVerificationSchema);
