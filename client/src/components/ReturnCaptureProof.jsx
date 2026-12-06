import React from 'react';
import { FaCamera, FaExclamationTriangle } from 'react-icons/fa';
import { formatDateTime, timeAgo } from '../utils/helpers';

// A photo counts as live proof only when the server recorded the moment the
// buyer's device captured it. `camera` is the in-app camera, `camera-fallback`
// is the device camera prompt when getUserMedia is unavailable — both are the
// buyer's own device inside the return session. Anything else (a URL attached
// without a capture record) must never be shown as proof.
const LIVE_SOURCES = new Set(['camera', 'camera-fallback']);

export const isLiveCapture = (photo) => Boolean(photo && photo.capturedAt)
  && LIVE_SOURCES.has(photo.source || 'camera');

// Prefer the verified evidence records; fall back to the plain image URLs of
// returns filed before live capture existed, which carry no proof at all.
export const captureProofItems = ({ evidence, images } = {}) => {
  const records = Array.isArray(evidence)
    ? evidence.filter((item) => item && (item.url || item.sha256))
    : [];
  if (records.length > 0) {
    // A record can carry only an integrity hash (no image URL yet). Mapping it
    // to url '' rendered an <a href=""> around an <img src=""> — a broken tile
    // that navigated to the current page. Records without a usable image are
    // not proof and are dropped here.
    return records.map((item, index) => ({
      url: item.url || (Array.isArray(images) ? images[index] : '') || '',
      capturedAt: item.capturedAt || null,
      source: item.source || 'camera',
      sha256: item.sha256 || '',
    })).filter((item) => typeof item.url === 'string' && item.url.trim() !== '');
  }
  return (Array.isArray(images) ? images : [])
    .filter((url) => typeof url === 'string' && url.trim() !== '')
    .map((url) => ({ url, capturedAt: null, source: null, sha256: '' }));
};

const ReturnCaptureProof = ({ evidence, images, integrity }) => {
  const items = captureProofItems({ evidence, images });
  if (items.length === 0) return null;

  const live = items.every(isLiveCapture);
  const sessionPhotos = Number(integrity && integrity.photos) || items.length;
  const windowSeconds = Number(integrity && integrity.liveWindowSeconds) || 0;
  const windowMinutes = windowSeconds > 0 ? Math.round(windowSeconds / 60) : 0;

  return (
    <div data-testid="return-capture-proof">
      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>
        {live ? 'Live capture proof' : 'Attached photos'} ({items.length})
      </div>
      <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginBottom: 8 }}>
        {live
          ? `Taken on the buyer's device during the return session — not attached from a gallery${windowMinutes > 0 ? `. All ${sessionPhotos} photos fall inside one ${windowMinutes}-minute window.` : '.'}`
          : 'Filed before live capture was required, so these photos have no capture record.'}
      </div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        {items.map((item, index) => {
          const itemLive = isLiveCapture(item);
          return (
            <figure key={`${item.url}-${index}`} style={{ margin: 0, width: 104 }}>
              <a href={item.url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
                <img
                  src={item.url}
                  alt={itemLive
                    ? `Return photo ${index + 1}, captured ${formatDateTime(item.capturedAt)}`
                    : `Return photo ${index + 1}, no capture record`}
                  style={{ width: 104, height: 104, objectFit: 'cover', borderRadius: 'var(--td-radius-sm)', display: 'block' }}
                />
              </a>
              <figcaption style={{ fontSize: 11, color: 'var(--td-text-secondary)', marginTop: 4, lineHeight: 1.35 }}>
                <span
                  className="badge"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    fontSize: 10,
                    padding: '1px 6px',
                    borderRadius: 20,
                    background: itemLive ? 'rgba(46,160,67,0.12)' : 'rgba(220,53,69,0.12)',
                    color: itemLive ? 'var(--td-success)' : 'var(--td-error)',
                  }}
                  title={item.sha256 ? `SHA-256 ${item.sha256.slice(0, 16)}…` : undefined}
                >
                  {itemLive ? <FaCamera size={9} aria-hidden="true" /> : <FaExclamationTriangle size={9} aria-hidden="true" />}
                  {itemLive ? 'Live' : 'Not verified'}
                </span>
                <div style={{ marginTop: 3 }}>
                  {itemLive ? `Captured ${formatDateTime(item.capturedAt)}` : 'No capture time'}
                </div>
                {itemLive && (
                  <div style={{ color: 'var(--td-text-tertiary)' }}>{timeAgo(item.capturedAt)}</div>
                )}
              </figcaption>
            </figure>
          );
        })}
      </div>
    </div>
  );
};

export default ReturnCaptureProof;
