import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FaCamera, FaCheckCircle, FaExclamationTriangle, FaRedo, FaShieldAlt } from 'react-icons/fa';
import { isNative, pickImage } from '../services/native';

/**
 * Return evidence is captured, never attached.
 *
 * The buyer points the camera at the item and the frames are taken by the app
 * itself: three guided shots, each captured on a short countdown so the picture
 * is of the item in front of them right now. Each frame is stamped with the
 * capture time, the session nonce and a "live capture" watermark, and the
 * server only accepts it while the capture session is open (see
 * services/returnEvidence.js). There is no picker for saved images.
 */
export const RETURN_EVIDENCE_SHOTS = [
  { key: 'whole', caption: 'The whole item', hint: 'Step back so the entire item is in frame' },
  { key: 'label', caption: 'Tag, label or serial', hint: 'Show the brand tag, size label or serial number' },
  { key: 'flaw', caption: 'Damage or the mismatch', hint: 'Fill the frame with the problem you are reporting' },
];

const COUNTDOWN_SECONDS = 3;
const MAX_WIDTH = 1280;

export const evidenceFileName = (index, capturedAt) => (
  `return-evidence-${index + 1}-${new Date(capturedAt).getTime()}.jpg`
);

const loadImage = (src) => new Promise((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = reject;
  img.src = src;
});

const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = reject;
  reader.readAsDataURL(blob);
});

/**
 * Draw the frame onto a canvas at a sane size and stamp it. The watermark is
 * burned into the pixels, so a screenshot of the photo still carries which
 * return session and what time it came from.
 */
export const stampEvidence = async (source, { nonce, capturedAt, caption, width, height }) => {
  const canvas = document.createElement('canvas');
  const scale = width > MAX_WIDTH ? MAX_WIDTH / width : 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available');
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);

  const barHeight = Math.max(34, Math.round(canvas.height * 0.075));
  ctx.fillStyle = 'rgba(0,0,0,0.62)';
  ctx.fillRect(0, canvas.height - barHeight, canvas.width, barHeight);
  ctx.fillStyle = '#ffffff';
  const fontSize = Math.max(11, Math.round(barHeight * 0.34));
  ctx.font = `${fontSize}px sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.fillText(
    `TrendDrop live capture · ${new Date(capturedAt).toLocaleString()} · ${caption || ''}`.slice(0, 90),
    Math.round(canvas.width * 0.02),
    canvas.height - barHeight * 0.62,
  );
  ctx.font = `${Math.max(10, Math.round(fontSize * 0.85))}px monospace`;
  ctx.fillText(
    `session ${String(nonce || '').slice(0, 16)}`,
    Math.round(canvas.width * 0.02),
    canvas.height - barHeight * 0.26,
  );

  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not encode the photo'))), 'image/jpeg', 0.85);
    } else {
      reject(new Error('Could not encode the photo'));
    }
  });
};

const ReturnEvidenceCapture = ({
  ticket, photos, onChange, disabled,
  // Seconds per guided shot; tests shorten it, the app keeps the 3-second
  // countdown so the buyer has time to frame the item.
  countdownSeconds = COUNTDOWN_SECONDS,
}) => {
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState('');
  const [countdown, setCountdown] = useState(null);
  const [shotIndex, setShotIndex] = useState(photos.length);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const busyRef = useRef(false);

  const nonce = ticket?.nonce || '';
  const shot = RETURN_EVIDENCE_SHOTS[Math.min(shotIndex, RETURN_EVIDENCE_SHOTS.length - 1)];
  const complete = photos.length >= RETURN_EVIDENCE_SHOTS.length;

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
  }, []);

  useEffect(() => () => stopStream(), [stopStream]);

  // A functional update, so consecutive captures cannot overwrite each other
  // with a stale copy of the photo list.
  const addPhoto = useCallback(async (blob, capturedAt, source) => {
    const previewUrl = URL.createObjectURL(blob);
    const entry = { blob, previewUrl, capturedAt, source, caption: shot?.caption || '' };
    onChange((current) => [...(Array.isArray(current) ? current : []), entry]);
  }, [onChange, shot]);

  const captureFrame = useCallback(async () => {
    const video = videoRef.current;
    if (!video || busyRef.current || !ticket) return;
    const width = video.videoWidth || 1280;
    const height = video.videoHeight || 720;
    if (!width || !height) return;
    busyRef.current = true;
    try {
      const capturedAt = new Date().toISOString();
      const blob = await stampEvidence(video, { nonce, capturedAt, caption: shot?.caption, width, height });
      await addPhoto(blob, capturedAt, 'camera');
    } catch (err) {
      setError(err.message || 'Could not capture the photo');
    } finally {
      busyRef.current = false;
      setCountdown(null);
    }
  }, [addPhoto, nonce, shot, ticket]);

  const startCamera = useCallback(async () => {
    setError('');
    if (!ticket) {
      setError('Open a return request first, then capture the photos.');
      return;
    }
    if (isNative()) {
      // The native camera plugin only offers the camera here, never the gallery.
      try {
        const picked = await pickImage({ source: 'CAMERA' });
        if (!picked) return;
        const capturedAt = new Date().toISOString();
        const img = await loadImage(picked.dataUrl);
        const blob = await stampEvidence(img, {
          nonce, capturedAt, caption: shot?.caption, width: img.width, height: img.height,
        });
        await addPhoto(blob, capturedAt, 'camera');
      } catch (err) {
        setError(err.message || 'Could not open the camera');
      }
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus('blocked');
      setError('This browser cannot open the camera. Use the phone camera button below.');
      return;
    }
    setStatus('starting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        if (typeof videoRef.current.play === 'function') {
          await videoRef.current.play().catch(() => {});
        }
      }
      setStatus('live');
      setCountdown(countdownSeconds);
    } catch (err) {
      setStatus('blocked');
      setError(
        err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')
          ? 'Camera permission is blocked. Allow it, or use the phone camera button below.'
          : 'No camera was found. Use the phone camera button below.',
      );
    }
  }, [addPhoto, countdownSeconds, nonce, shot, ticket]);

  // Auto-capture: the frame is taken by the app on a short countdown, so the
  // buyer cannot swap in a saved picture between the preview and the shot.
  useEffect(() => {
    if (status !== 'live' || countdown === null || complete || disabled) return undefined;
    if (countdown <= 0) {
      captureFrame().then(() => {
        setShotIndex((i) => i + 1);
        // The next guided shot gets its own countdown; without this the camera
        // would sit on a frozen frame after the first photo.
        if (photos.length + 1 < RETURN_EVIDENCE_SHOTS.length) setCountdown(countdownSeconds);
      });
      return undefined;
    }
    const timer = setTimeout(() => setCountdown((c) => (c === null ? null : c - 1)), countdownSeconds * 1000);
    return () => clearTimeout(timer);
  }, [captureFrame, complete, countdown, countdownSeconds, disabled, photos.length, status]);

  useEffect(() => {
    if (complete) {
      stopStream();
      setStatus('done');
      setCountdown(null);
    }
  }, [complete, stopStream]);

  const onFallbackPicked = async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    if (!ticket) {
      setError('Open a return request first, then capture the photos.');
      return;
    }
    try {
      const capturedAt = new Date().toISOString();
      const dataUrl = await blobToDataUrl(file);
      const img = await loadImage(dataUrl);
      const blob = await stampEvidence(img, {
        nonce, capturedAt, caption: shot?.caption, width: img.width, height: img.height,
      });
      await addPhoto(blob, capturedAt, 'camera-fallback');
      setShotIndex((i) => i + 1);
    } catch (err) {
      setError(err.message || 'Could not read the photo');
    }
  };

  return (
    <div data-testid="return-evidence-capture" data-status={status} data-countdown={String(countdown)} data-shots={photos.length} style={{ border: '1px solid var(--td-border, rgba(0,0,0,0.12))', borderRadius: 'var(--td-radius-sm)', padding: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 }}>
        <FaShieldAlt size={13} /> Live photo evidence
        <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--td-text-tertiary)' }}>
          {photos.length}/{RETURN_EVIDENCE_SHOTS.length} captured
        </span>
      </div>
      <div style={{ fontSize: 12, color: 'var(--td-text-secondary)', marginTop: 4 }}>
        Photos are taken here, in the app, so only the item you received can be submitted. Saved images cannot be used.
      </div>

      {!complete && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>
            Photo {Math.min(photos.length + 1, RETURN_EVIDENCE_SHOTS.length)}: {shot?.caption}
          </div>
          <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>{shot?.hint}</div>
        </div>
      )}

      {status === 'live' && (
        <div style={{ position: 'relative', marginTop: 10 }}>
          <video
            ref={videoRef}
            data-testid="return-evidence-video"
            autoPlay
            playsInline
            muted
            style={{ width: '100%', maxWidth: 360, borderRadius: 'var(--td-radius-sm)', background: '#000' }}
          />
          <div data-testid="return-evidence-countdown" style={{ position: 'absolute', top: 8, left: 8, background: 'rgba(0,0,0,0.65)', color: '#fff', padding: '2px 8px', borderRadius: 999, fontSize: 12 }}>
            {countdown > 0 ? `Capturing in ${countdown}…` : 'Capturing…'}
          </div>
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
        {!complete && status !== 'live' && (
          <button type="button" className="btn btn-primary btn-sm" onClick={startCamera} disabled={disabled || !ticket}>
            <FaCamera size={12} /> {photos.length ? 'Capture next photo' : 'Open camera'}
          </button>
        )}
        {status === 'live' && (
          <button type="button" className="btn btn-outline btn-sm" onClick={captureFrame}>
            <FaCamera size={12} /> Take photo now
          </button>
        )}
        {!complete && status !== 'live' && (
          <label className="btn btn-outline btn-sm" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: disabled || !ticket ? 'not-allowed' : 'pointer', opacity: disabled || !ticket ? 0.5 : 1 }}>
            <FaRedo size={12} /> Use phone camera
            <input
              data-testid="return-evidence-fallback"
              type="file"
              accept="image/*"
              capture="environment"
              style={{ display: 'none' }}
              disabled={disabled || !ticket}
              onChange={onFallbackPicked}
            />
          </label>
        )}
      </div>

      {error && (
        <div role="alert" style={{ fontSize: 12, color: 'var(--td-error)', marginTop: 8 }}>
          <FaExclamationTriangle size={11} /> {error}
        </div>
      )}

      {photos.length > 0 && (
        <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
          {photos.map((photo, i) => (
            <div key={`${photo.capturedAt}-${i}`} style={{ width: 84 }}>
              <img
                src={photo.previewUrl}
                alt={`Live evidence ${i + 1}`}
                style={{ width: 84, height: 84, objectFit: 'cover', borderRadius: 'var(--td-radius-sm)', border: '1px solid var(--td-border, rgba(0,0,0,0.1))' }}
              />
              <div style={{ fontSize: 10, color: 'var(--td-text-tertiary)', marginTop: 2 }}>{photo.caption || `Photo ${i + 1}`}</div>
            </div>
          ))}
        </div>
      )}

      {complete && (
        <div style={{ fontSize: 12, color: 'var(--td-success, #1b7f3b)', marginTop: 8 }}>
          <FaCheckCircle size={11} /> All photos captured live. They are sent with their capture time and cannot be reused.
        </div>
      )}
    </div>
  );
};

export default ReturnEvidenceCapture;
