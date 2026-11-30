const multer = require('multer');
const { isSupportedImageBuffer } = require('./upload');

/**
 * Identity-document uploads.
 *
 * Documents are more sensitive than listing photos, so they get their own
 * limits and content checks:
 *   - 8 MB per file, at most one file per document kind, 4 kinds total;
 *   - images must have a real raster signature (no SVG/HTML), and
 *   - PDFs must start with %PDF-.
 * The declared MIME type alone is never trusted.
 */

const KYC_FIELD_KINDS = ['government_id', 'selfie', 'proof_of_address', 'business_registration'];
const MAX_KYC_FILE_BYTES = 8 * 1024 * 1024;

const isPdfBuffer = (buffer) => Buffer.isBuffer(buffer)
  && buffer.length >= 5
  && buffer.slice(0, 5).toString('ascii') === '%PDF-';

const isAcceptedKycBuffer = (buffer) => isSupportedImageBuffer(buffer) || isPdfBuffer(buffer);

const storage = multer.memoryStorage();

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_KYC_FILE_BYTES,
    files: KYC_FIELD_KINDS.length,
  },
  fileFilter: (req, file, cb) => {
    const accepted = /^image\//i.test(file.mimetype) || file.mimetype === 'application/pdf';
    if (!accepted) {
      const error = new Error('Only image files or PDF documents are accepted');
      error.statusCode = 400;
      return cb(error);
    }
    return cb(null, true);
  },
});

const fieldsMiddleware = upload.fields(
  KYC_FIELD_KINDS.map((name) => ({ name, maxCount: 1 })),
);

// Multer errors (file too large, too many files, bad field) must never surface
// as an HTML 500: they are client errors with an actionable JSON message.
const uploadKycDocuments = (req, res, next) => {
  fieldsMiddleware(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ message: 'Each document must be 8 MB or smaller' });
    }
    if (error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE') {
      return res.status(400).json({ message: 'Upload one file per document type, at most four files' });
    }
    return res.status(error.statusCode || 400).json({
      message: error.message || 'Could not read the uploaded documents',
    });
  });
};

const validateKycDocuments = (req, res, next) => {
  const files = req.files && !Array.isArray(req.files) ? req.files : {};
  const kinds = Object.keys(files);

  for (const kind of kinds) {
    if (!KYC_FIELD_KINDS.includes(kind)) {
      return res.status(400).json({ message: 'Unknown document type' });
    }
    for (const file of files[kind]) {
      if (!isAcceptedKycBuffer(file.buffer)) {
        return res.status(400).json({
          message: 'Identity documents must be a real image (JPEG, PNG, WebP, HEIC) or a PDF',
        });
      }
      // A selfie must be an image; PDFs are only meaningful for paper evidence.
      if (kind === 'selfie' && !isSupportedImageBuffer(file.buffer)) {
        return res.status(400).json({ message: 'The selfie must be an image file' });
      }
    }
  }
  return next();
};

module.exports = {
  KYC_FIELD_KINDS,
  MAX_KYC_FILE_BYTES,
  isPdfBuffer,
  isAcceptedKycBuffer,
  uploadKycDocuments,
  validateKycDocuments,
};
