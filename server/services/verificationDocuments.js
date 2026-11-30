/**
 * Identity-document storage.
 *
 * All KYC files live in Cloudinary under `trend-drop/kyc` as AUTHENTICATED
 * assets (`type: 'authenticated'`). Authenticated assets have no publicly
 * deliverable URL: only a short-lived signed URL minted for an authorized
 * admin can open them. The mock/test path stores an inert `test://` URL so the
 * suite never touches the network.
 */
const crypto = require('crypto');

const KYC_FOLDER = 'trend-drop/kyc';
const SIGNED_URL_TTL_SECONDS = 15 * 60;

const isCloudinaryConfigured = () => Boolean(
  process.env.CLOUDINARY_CLOUD_NAME
  && process.env.CLOUDINARY_API_KEY
  && process.env.CLOUDINARY_API_SECRET,
);

const useMockStorage = () => process.env.NODE_ENV === 'test' || !isCloudinaryConfigured();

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
    };
  }

  const { cloudinary } = require('../config/cloudinary');
  const dataUri = `data:${file.mimetype};base64,${Buffer.from(file.buffer).toString('base64')}`;
  const result = await cloudinary.uploader.upload(dataUri, {
    folder: KYC_FOLDER,
    resource_type: 'auto',
    type: 'authenticated',
    // No transformations: identity documents must stay legible.
    tags: ['kyc', 'identity'],
    context: 'sensitive=identity_document',
  });

  return {
    // Never a public delivery URL: authenticated assets require signing.
    url: '',
    publicId: result.public_id,
    resourceType: result.resource_type || 'image',
    format: result.format || format,
    mimeType: file.mimetype,
    size: result.bytes || file.size,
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
  try {
    return cloudinary.url(document.publicId, {
      resource_type: document.resourceType || 'image',
      type: 'authenticated',
      sign_url: true,
      secure: true,
      expires_at: Math.floor(Date.now() / 1000) + ttlSeconds,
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
  isCloudinaryConfigured,
  uploadVerificationDocument,
  signedVerificationDocumentUrl,
  deleteVerificationDocument,
};
