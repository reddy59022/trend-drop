import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  FaCheckCircle, FaCircle, FaExclamationTriangle, FaInfoCircle, FaIdCard, FaShieldAlt,
  FaStore, FaSyncAlt, FaTruck, FaClock,
} from 'react-icons/fa';
import api from '../services/api';
import './SellerStatus.css';

const DOCUMENT_LABELS = {
  government_id: 'Government ID',
  selfie: 'Selfie',
  proof_of_address: 'Proof of address',
  business_registration: 'Business registration',
};

// Document colour answers "is anything wrong with my papers", independent of
// whether the account itself can sell.
const VERIFICATION_TONES = {
  not_submitted: 'neutral',
  pending: 'info',
  approved: 'success',
  rejected: 'danger',
  needs_more_info: 'warning',
};

const VERIFICATION_LABELS = {
  not_submitted: 'Not submitted',
  pending: 'Documents under review',
  approved: 'Verified',
  rejected: 'Rejected — resubmit documents',
  needs_more_info: 'More information needed',
};

const SellerStatus = () => {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const res = await api.get('/seller/status');
      setStatus(res.data);
    } catch (error) {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  if (loading && !status) {
    return (
      <div className="page-container seller-status-page">
        <h1 className="page-title">Seller status</h1>
        <p className="seller-status-muted">Checking your seller status…</p>
      </div>
    );
  }

  if (failed && !status) {
    return (
      <div className="page-container seller-status-page">
        <h1 className="page-title">Seller status</h1>
        <div className="seller-status-card seller-status-error" role="alert">
          <FaExclamationTriangle aria-hidden="true" />
          <div>
            <p>We could not load your seller status.</p>
            <button type="button" className="btn btn-primary" onClick={load}>Try again</button>
          </div>
        </div>
      </div>
    );
  }

  if (!status) return null;

  const { onboarding, verification, probation } = status;
  const tone = `td-tone-${status.severity}`;
  const missingDocuments = verification.missingDocuments || [];
  const uploadedKinds = new Set(
    (verification.documentsRequired || []).filter((kind) => !missingDocuments.includes(kind)),
  );

  return (
    <div className="page-container seller-status-page">
      <div className="seller-status-header">
        <div>
          <h1 className="page-title">Seller status</h1>
          <p className="seller-status-muted">
            Live view of what buyers can see, your onboarding, documents and trust window.
          </p>
        </div>
        <div className="seller-status-header-actions">
          <span className={`td-status-chip seller-status-chip ${tone}`} role="status">
            <span className="seller-status-dot" aria-hidden="true" />
            {status.label}
          </span>
          <button
            type="button"
            className="seller-status-refresh"
            onClick={load}
            aria-label="Refresh seller status"
          >
            <FaSyncAlt size={12} aria-hidden="true" /> Refresh
          </button>
        </div>
      </div>

      <div className={`seller-status-banner ${tone}`} role="note">
        <FaInfoCircle aria-hidden="true" />
        <span>{status.visibilityNotice}</span>
      </div>

      {status.blockers?.length > 0 && (
        <ul className="seller-status-blockers">
          {status.blockers.map((blocker) => (
            <li key={blocker.code}>{blocker.message}</li>
          ))}
        </ul>
      )}

      <section className="seller-status-card" aria-labelledby="seller-status-onboarding">
        <div className="seller-status-card-head">
          <h2 id="seller-status-onboarding"><FaStore aria-hidden="true" /> Onboarding</h2>
          <span className="seller-status-card-value">{onboarding.progress}% complete</span>
        </div>
        <div
          className="seller-status-progress"
          role="progressbar"
          aria-label="Onboarding progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={onboarding.progress}
        >
          <span style={{ width: `${onboarding.progress}%` }} />
        </div>
        <ul className="seller-status-steps">
          {onboarding.steps.map((step) => (
            <li key={step.key} className={step.completed ? 'is-complete' : 'is-pending'}>
              {step.completed
                ? <FaCheckCircle className="seller-status-step-icon" aria-hidden="true" />
                : <FaCircle className="seller-status-step-icon" aria-hidden="true" />}
              <span className="seller-status-step-label">{step.label}</span>
              {!step.required && <span className="seller-status-optional">Optional</span>}
              <span className="seller-status-step-state">{step.completed ? 'Complete' : 'Pending'}</span>
            </li>
          ))}
        </ul>
        {!onboarding.completed && (
          <Link className="seller-status-link" to="/seller/onboarding">Continue onboarding</Link>
        )}
      </section>

      <section className="seller-status-card" aria-labelledby="seller-status-documents">
        <div className="seller-status-card-head">
          <h2 id="seller-status-documents"><FaIdCard aria-hidden="true" /> Identity documents</h2>
          <span className={`td-status-chip td-tone-${VERIFICATION_TONES[verification.status] || 'neutral'}`}>
            {VERIFICATION_LABELS[verification.status] || verification.status}
          </span>
        </div>
        <p className="seller-status-count">
          {verification.documentsUploaded} of {verification.documentsRequired.length} documents uploaded
        </p>
        <ul className="seller-status-docs">
          {verification.documentsRequired.map((kind) => (
            <li
              key={kind}
              className={
                uploadedKinds.has(kind)
                  ? 'is-complete'
                  : (verification.requiredForSelling ? 'is-pending' : 'is-optional')
              }
            >
              {uploadedKinds.has(kind)
                ? 'Received'
                : (verification.requiredForSelling ? 'Needed' : 'Only if we ask')} — {DOCUMENT_LABELS[kind] || kind}
            </li>
          ))}
        </ul>
        {!verification.requiredForSelling && verification.missingDocuments?.length > 0 && (
          <p className="seller-status-note">
            <FaShieldAlt aria-hidden="true" /> You can sell without these. We request these only if a review needs
            to confirm your identity.
          </p>
        )}
        {verification.requiredForSelling && (
          <p className="seller-status-note">
            <FaShieldAlt aria-hidden="true" /> Your account is on trust hold, so the requested documents are
            required before your listings can return.
          </p>
        )}
        {verification.rejectionReason && (
          <p className="seller-status-note is-danger">Reviewer note: {verification.rejectionReason}</p>
        )}
        <Link className="seller-status-link" to="/seller/verification">Identity verification</Link>
      </section>

      <section className="seller-status-card" aria-labelledby="seller-status-trust">
        <div className="seller-status-card-head">
          <h2 id="seller-status-trust"><FaShieldAlt aria-hidden="true" /> Trust window</h2>
          <span className="td-status-chip td-tone-info">
            {probation.active ? 'New seller' : 'Established'}
          </span>
        </div>
        <p className="seller-status-count">
          <FaTruck aria-hidden="true" /> {probation.ordersReceived} of {probation.orderLimit} orders
        </p>
        <p className="seller-status-count">
          <FaClock aria-hidden="true" /> {probation.issueCount} of {probation.issueThreshold} buyer issues
          <span className="seller-status-muted"> (within your first {probation.issueWindow} orders)</span>
        </p>
        <p className="seller-status-note">
          {probation.active
            ? `You are on probation for ${probation.remainingOrders} more order${probation.remainingOrders === 1 ? '' : 's'}. A buyer issue on any of your first ${probation.orderLimit} orders pauses your listings for review.`
            : `Your probation window is complete. ${probation.remainingIssues > 0 ? `${probation.remainingIssues} more buyer issue${probation.remainingIssues === 1 ? '' : 's'} inside your first ${probation.issueWindow} orders would pause your listings.` : 'Repeated buyer issues are handled through the normal returns process.'}`}
        </p>
        {probation.underReview && (
          <p className="seller-status-note is-danger">Account review is pending. A TrendDrop reviewer will clear or uphold the hold.</p>
        )}
      </section>
    </div>
  );
};

export default SellerStatus;
