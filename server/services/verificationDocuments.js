/**
 * Identity-document storage.
 *
 * All KYC files live in Cloudinary under `trend-drop/kyc` as AUTHENTICATED
 * assets (`type: 'authenticated'`). Authenticated assets have no publicly
 * deliverable URL: only a short-lived signed URL minted for an authorized
 * admin can open them. The mock/test path stores an inert `test://` URL so the
 * suite never touches the network.
 *
 * PDFs are stored as image resources (Cloudinary converts the pages) and are
 * signed as rendered PNG pages. This account plan denies direct PDF delivery,
 * so signing the original PDF returns 401 "deny or ACL failure"; rendering
 * each page to PNG through the authenticated transformation keeps the document
 * legible for reviewers without making the original publicly downloadable.
 */
const crypto = require('crypto');

const KYC_FOLDER = 'trend-drop/kyc';
const SIGNED_URL_TTL_SECONDS = 15 * 60;
// A reviewer link must outlive the page load that mints it and must not become
// a long-lived public link to an identity document.
const MIN_SIGNED_URL_TTL_SECONDS = 60;
const MAX_SIGNED_URL_TTL_SECONDS = 60 * 60;
// Every page becomes a separate review record. More than this is almost never
// a genuine identity document and would bury a reviewer; reject it instead of
// silently truncating the remaining pages.
const MAX_KYC_PDF_PAGES = 10;

const isCloudinaryConfigured = () => Boolean(
  process.env.CLOUDINARY_CLOUD_NAME
  && process.env.CLOUDINARY_API_KEY
  && process.env.CLOUDINARY_API_SECRET,
);

// The Playwright harness runs as production with placeholder Cloudinary keys;
// its explicit E2E_IN_MEMORY flag must never make a real identity upload.
const useMockStorage = () => (
  process.env.NODE_ENV === 'test'
  || process.env.E2E_IN_MEMORY === '1'
  || !isCloudinaryConfigured()
);

const extensionFor = (file) => {
  const byMime = {
    'application/pdf': 'pdf',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/heic': 'heic',
    'image/heif': 'heif',
  };
  return byMime[String(file.mimetype).toLowerCase()] || 'bin';
};

/**
 * Upload one identity document.
 * @returns {Promise<{url,publicId,resourceType,format,mimeType,size}>}
 */
const uploadVerificationDocument = async (file) => {
  const format = extensionFor(file);
  if (useMockStorage()) {
    return {
      url: `test://kyc/${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${format}`,
      publicId: '',
      resourceType: 'image',
      format,
      mimeType: file.mimetype,
      size: file.size,
      pages: 1,
    };
  }

  const { cloudinary } = require('../config/cloudinary');
  const dataUri = `data:${file.mimetype};base64,${Buffer.from(file.buffer).toString('base64')}`;
  const result = await cloudinary.uploader.upload(dataUri, {
    folder: KYC_FOLDER,
    // Image resource covers photos and PDFs; Cloudinary renders PDF pages on
    // delivery. Explicit type avoids an unexpected raw/auto classification.
    resource_type: 'image',
    type: 'authenticated',
    // No destructive transformation: identity documents must stay legible.
    tags: ['kyc', 'identity'],
    context: 'sensitive=identity_document',
  });

  let pages = Number(result.pages) || 1;
  if (file.mimetype === 'application/pdf' && pages === 1) {
    // The upload response does not always include the page count. The Admin
    // API does; without it a multi-page passport scan would only be reviewable
    // on page one.
    try {
      const meta = await cloudinary.api.resource(result.public_id, {
        resource_type: 'image',
        type: 'authenticated',
      });
      pages = Math.max(1, Number(meta.pages) || 1);
    } catch (error) {
      console.error('Could not read PDF page count:', error.message);
    }
  }

  return {
    // Never a public delivery URL: authenticated assets require signing.
    url: '',
    publicId: result.public_id,
    resourceType: 'image',
    format: result.format || format,
    mimeType: file.mimetype,
    size: result.bytes || file.size,
    pages,
  };
};

/**
 * Short-lived signed URL for an admin to view one document. Returns '' when
 * the asset cannot be signed (no public id, or Cloudinary not configured).
 */
const signedVerificationDocumentUrl = (document, ttlSeconds = SIGNED_URL_TTL_SECONDS) => {
  if (!document) return '';
  if (!document.publicId) return document.url || '';
  if (!isCloudinaryConfigured()) return '';

  const { cloudinary } = require('../config/cloudinary');
  const isPdf = document.mimeType === 'application/pdf' || document.format === 'pdf';
  const page = Math.max(1, Number(document.page) || 1);
  // Clamp the lifetime: a caller passing 0, a negative or a non-numeric value
  // produced a link that was already expired (or carried NaN), so the reviewer
  // clicked a signed URL that could never open the document.
  const requestedTtl = Math.floor(Number(ttlSeconds));
  const ttl = Number.isFinite(requestedTtl)
    ? Math.min(MAX_SIGNED_URL_TTL_SECONDS, Math.max(MIN_SIGNED_URL_TTL_SECONDS, requestedTtl))
    : SIGNED_URL_TTL_SECONDS;
  try {
    return cloudinary.url(document.publicId, {
      resource_type: document.resourceType || 'image',
      type: 'authenticated',
      sign_url: true,
      secure: true,
      expires_at: Math.floor(Date.now() / 1000) + ttl,
      // Direct PDF delivery is denied for this Cloudinary plan. A signed
      // authenticated PNG render of the requested page is reviewable inline.
      ...(isPdf ? { transformation: [{ page }], format: 'png' } : {}),
    });
  } catch (error) {
    console.error('Could not sign KYC document URL:', error.message);
    return '';
  }
};

/** Best-effort deletion when a seller replaces their previous documents. */
const deleteVerificationDocument = async (document) => {
  if (!document?.publicId || useMockStorage()) return false;
  try {
    const { cloudinary } = require('../config/cloudinary');
    await cloudinary.uploader.destroy(document.publicId, {
      resource_type: document.resourceType || 'image',
      type: 'authenticated',
      invalidate: true,
    });
    return true;
  } catch (error) {
    console.error('Could not delete replaced KYC document:', error.message);
    return false;
  }
};

module.exports = {
  KYC_FOLDER,
  SIGNED_URL_TTL_SECONDS,
  MAX_KYC_PDF_PAGES,
  isCloudinaryConfigured,
  uploadVerificationDocument,
  signedVerificationDocumentUrl,
  deleteVerificationDocument,
};
