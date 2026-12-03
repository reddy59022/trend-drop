import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { FaInfoCircle } from 'react-icons/fa';
import api from '../services/api';
import './SellerStatusPill.css';

/**
 * Colour-coded seller status, always one tap from the full screen.
 *
 * The label and colour come from /api/seller/status, which is computed from the
 * same live data the publishing gate uses — so this can never claim "ready"
 * for an account the server would refuse to publish for. It renders nothing
 * when the status cannot be fetched rather than showing a stale or guessed
 * value.
 */
const SellerStatusPill = ({ className = '' }) => {
  const [status, setStatus] = useState(null);

  useEffect(() => {
    let alive = true;
    api.get('/seller/status')
      .then((res) => { if (alive) setStatus(res.data); })
      .catch(() => { /* the full page shows the error and a retry */ });
    return () => { alive = false; };
  }, []);

  if (!status) return null;

  return (
    <Link
      to="/seller/status"
      className={`seller-status-pill td-tone-${status.severity} ${className}`.trim()}
      aria-label={`Seller status: ${status.label}`}
      title={status.visibilityNotice}
    >
      <span className="seller-status-dot" aria-hidden="true" />
      <span>Seller status: <strong>{status.label}</strong></span>
      <FaInfoCircle size={12} aria-hidden="true" />
    </Link>
  );
};

export default SellerStatusPill;
