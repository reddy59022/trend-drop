const crypto = require('crypto');

const ReturnCaptureTicket = require('../models/ReturnCaptureTicket');
const Return = require('../models/Return');

// A buyer opens the request form, the camera opens and three frames are taken;
// two minutes covers that plus a slow mobile upload, and is far too short for
// anyone to go shopping for a convincing picture.
const CAPTURE_WINDOW_MS = 2 * 60 * 1000;
// Device clocks are not perfectly synced with ours; allow a little slack on
// both sides without opening the window up to old photos.
const CLOCK_SKEW_MS = 15 * 1000;

const MIN_PHOTOS = 1;
const MAX_PHOTOS = 5;
// The upload never reaches a real image pipeline (evidence is hashed, not
// re-encoded), so the service itself has to bound what it will accept: a 20 MB
// payload or a text file used to be hashed and stored as a "live photo".
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

const evidenceError = (status, code, message) => Object.assign(new Error(message), { status, code });

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/** Issue a single-use capture ticket for one buyer + item. */
const issueCaptureTicket = async ({ buyerId, transactionId }) => {
  const now = Date.now();
  const ticket = await ReturnCaptureTicket.create({
    buyer: buyerId,
    transaction: transactionId,
    nonce: crypto.randomBytes(16).toString('hex'),
    issuedAt: new Date(now),
    expiresAt: new Date(now + CAPTURE_WINDOW_MS),
  });
  return {
    ticketId: String(ticket._id),
    nonce: ticket.nonce,
    issuedAt: ticket.issuedAt,
    expiresAt: ticket.expiresAt,
    windowSeconds: Math.round(CAPTURE_WINDOW_MS / 1000),
    minPhotos: MIN_PHOTOS,
    maxPhotos: MAX_PHOTOS,
  };
};

/**
 * Prove the photos were captured during this return request and that they are
 * not reused from another return, then burn the ticket.
 *
 * Returns the evidence records to store on the Return. Throws an error carrying
 * `status` and `code` when a photo cannot be trusted, so the route can answer
 * with a precise reason instead of a generic failure.
 */
const consumeCaptureEvidence = async ({ ticketId, buyerId, transactionId, files, captures }) => {
  const uploaded = Array.isArray(files) ? files.filter((f) => f && Buffer.isBuffer(f.buffer)) : [];
  if (!uploaded.length) {
    throw evidenceError(400, 'LIVE_CAPTURE_REQUIRED',
      'Return photos must be captured live in the app. Attaching saved images is not allowed.');
  }
  if (uploaded.length > MAX_PHOTOS) {
    throw evidenceError(400, 'TOO_MANY_PHOTOS', `Attach at most ${MAX_PHOTOS} photos.`);
  }
  for (const file of uploaded) {
    const type = String(file.mimetype || '').toLowerCase().split(';')[0].trim();
    if (!ALLOWED_IMAGE_TYPES.has(type)) {
      throw evidenceError(400, 'EVIDENCE_NOT_IMAGE', 'Return evidence must be a JPEG, PNG, WebP or HEIC photo.');
    }
    if (!file.buffer.length || file.buffer.length > MAX_PHOTO_BYTES) {
      throw evidenceError(400, 'EVIDENCE_TOO_LARGE', 'Each return photo must be at most 5 MB.');
    }
  }

  const ticket = ticketId && /^[a-f0-9]{24}$/i.test(String(ticketId))
    ? await ReturnCaptureTicket.findById(ticketId)
    : null;
  if (!ticket) {
    throw evidenceError(400, 'LIVE_CAPTURE_REQUIRED',
      'Return photos must be captured live in the app. Attaching saved images is not allowed.');
  }
  if (String(ticket.buyer) !== String(buyerId) || String(ticket.transaction) !== String(transactionId)) {
    throw evidenceError(403, 'CAPTURE_TICKET_INVALID', 'This capture session belongs to another return.');
  }
  if (ticket.usedAt) {
    throw evidenceError(409, 'CAPTURE_TICKET_USED', 'These photos were already submitted. Capture the item again.');
  }

  const now = Date.now();
  if (ticket.expiresAt.getTime() < now) {
    throw evidenceError(400, 'CAPTURE_TICKET_EXPIRED',
      'The photo session expired. Reopen the camera and capture the item again.');
  }

  const claims = Array.isArray(captures) ? captures : [];
  if (claims.length !== uploaded.length) {
    throw evidenceError(400, 'CAPTURE_METADATA_MISSING',
      'Every photo must state when it was captured.');
  }

  const issuedAt = ticket.issuedAt.getTime();
  const evidence = uploaded.map((file, index) => {
    const claim = claims[index] || {};
    const capturedAt = new Date(claim.capturedAt);
    if (Number.isNaN(capturedAt.getTime())) {
      throw evidenceError(400, 'CAPTURE_METADATA_MISSING', 'Every photo must state when it was captured.');
    }
    // The photo has to be taken inside the open session: not before the ticket
    // existed (an old gallery file) and not after it should have closed.
    if (capturedAt.getTime() < issuedAt - CLOCK_SKEW_MS
      || capturedAt.getTime() > now + CLOCK_SKEW_MS
      || capturedAt.getTime() > ticket.expiresAt.getTime() + CLOCK_SKEW_MS) {
      throw evidenceError(400, 'PHOTO_NOT_LIVE',
        'Photos must be taken now, during this return. Saved images cannot be submitted.');
    }
    const digest = sha256(file.buffer);
    return {
      sha256: digest,
      capturedAt,
      receivedAt: new Date(now),
      // Recorded, not trusted: the client says how it captured the frame, and a
      // camera capture is the only source the form offers.
      source: claim.source === 'camera' || claim.source === 'camera-fallback' ? claim.source : 'camera',
    };
  });

  const digests = evidence.map((e) => e.sha256);
  if (new Set(digests).size !== digests.length) {
    throw evidenceError(400, 'DUPLICATE_EVIDENCE',
      'The same photo was submitted twice. Capture each view of the item separately.');
  }
  // Reusing one picture across returns is the classic refund-fraud pattern.
  const reused = await Return.findOne({ 'evidence.sha256': { $in: digests } }).select('_id').lean();
  if (reused) {
    throw evidenceError(409, 'DUPLICATE_EVIDENCE',
      'One of these photos was already used on another return.');
  }

  // Single use, claimed atomically: two parallel submits cannot both pass.
  const claimed = await ReturnCaptureTicket.findOneAndUpdate(
    { _id: ticket._id, usedAt: null },
    { $set: { usedAt: new Date(now) } },
  );
  if (!claimed) {
    throw evidenceError(409, 'CAPTURE_TICKET_USED', 'These photos were already submitted.');
  }

  const times = evidence.map((e) => e.capturedAt.getTime());
  return {
    evidence,
    integrity: {
      ticketId: ticket._id,
      nonce: ticket.nonce,
      photos: evidence.length,
      firstCapturedAt: new Date(Math.min(...times)),
      lastCapturedAt: new Date(Math.max(...times)),
      liveWindowSeconds: Math.round(CAPTURE_WINDOW_MS / 1000),
    },
  };
};

module.exports = {
  issueCaptureTicket,
  consumeCaptureEvidence,
  MIN_PHOTOS,
  MAX_PHOTOS,
  MAX_PHOTO_BYTES,
  ALLOWED_IMAGE_TYPES,
  CAPTURE_WINDOW_MS,
  CLOCK_SKEW_MS,
};
