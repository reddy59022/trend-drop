const multer = require('multer');

// Performance: Keep uploads in memory; Cloudinary handles conversion/compression.
const storage = multer.memoryStorage();

// Updated filter to accept any image MIME type. Mobile devices (e.g., iOS) often
// upload HEIC/HEIF files, which previously caused the generic "Only JPEG, PNG, and
// WebP images are allowed" error. Since Cloudinary will handle conversion/compression
// downstream, we simply validate that the uploaded file is an image and rely on the
// size limit (2 MB) to guard against abuse. The declared MIME type is NOT trusted
// on its own: validateUploadedImages inspects the file signature below.
const fileFilter = (req, file, cb) => {
  const isImage = /^image\//i.test(file.mimetype);
  if (isImage) {
    return cb(null, true);
  }
  // A client mistake must not reach the final handler as an untyped Error:
  // that surfaced as a 500 "Internal Server Error" for a plain .txt upload.
  const error = new Error('Only image files are allowed');
  error.status = 400;
  cb(error);
};

// Performance: Smaller file limit (2MB) since Cloudinary compresses further
const upload = multer({
  storage,
  limits: {
    fileSize: 2 * 1024 * 1024, // 2MB max
    files: 10, // max 10 files
  },
  fileFilter,
});

/** True only for real raster image signatures we are willing to store. */
const isSupportedImageBuffer = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buffer.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true;
  // GIF: GIF87a / GIF89a
  const head6 = buffer.slice(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return true;
  // WebP: RIFF....WEBP
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF'
    && buffer.slice(8, 12).toString('ascii') === 'WEBP') return true;
  // BMP: "BM" plus a real BITMAPFILEHEADER/BITMAPINFOHEADER. The two-byte
  // prefix alone matched any text file beginning with "BM", which then passed
  // the "real image signature" gate and was stored and served from the asset
  // host. A real file carries a known DIB header size and a plausible size and
  // pixel-data offset.
  if (buffer.length >= 26 && buffer.slice(0, 2).toString('ascii') === 'BM') {
    const fileSize = buffer.readUInt32LE(2);
    const pixelOffset = buffer.readUInt32LE(10);
    const dibHeaderSize = buffer.length >= 18 ? buffer.readUInt32LE(14) : 0;
    if ([12, 40, 52, 56, 64, 108, 124].includes(dibHeaderSize)
      && (fileSize === 0 || fileSize >= 26)
      && (pixelOffset === 0 || pixelOffset >= 26)) {
      return true;
    }
  }
  // HEIF/HEIC/AVIF: ISO-BMFF box "ftyp" at byte 4, brand at byte 8
  if (buffer.slice(4, 8).toString('ascii') === 'ftyp') {
    const brand = buffer.slice(8, 12).toString('ascii');
    return ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'avif', 'avis', 'miaf'].includes(brand);
  }
  return false;
};

/**
 * Reject uploads whose bytes are not a supported image, regardless of the
 * Content-Type the client claimed. This blocks SVG/HTML/script payloads sent
 * with `image/svg+xml` (or a spoofed `image/png`), which would otherwise be
 * stored and later served from our asset host.
 */
const validateUploadedImages = (req, res, next) => {
  const files = [
    ...(req.file ? [req.file] : []),
    ...(Array.isArray(req.files) ? req.files : []),
    ...(req.files && !Array.isArray(req.files)
      ? Object.values(req.files).flat().filter(Boolean)
      : []),
  ];

  for (const file of files) {
    if (!file || !isSupportedImageBuffer(file.buffer)) {
      return res.status(400).json({
        message: 'Uploaded file is not a supported image (JPEG, PNG, GIF, WebP, BMP, HEIC or AVIF)',
      });
    }
  }
  return next();
};

module.exports = upload;
module.exports.validateUploadedImages = validateUploadedImages;
module.exports.isSupportedImageBuffer = isSupportedImageBuffer;
