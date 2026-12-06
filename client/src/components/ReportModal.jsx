import React, { useState } from 'react';
import { FaTimes, FaSpinner, FaFlag, FaExclamationTriangle, FaTimesCircle, FaPen, FaBan, FaEnvelope, FaComment } from 'react-icons/fa';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { toast } from 'react-toastify';
import useDialogA11y from '../hooks/useDialogA11y';

// These values are the moderation categories the API accepts verbatim
// (server/models/Report.js enum). Lowercase slugs used to be submitted and
// rejected with "Invalid report reason", so the dialog could never submit.
const reportReasons = [
  { value: 'Inappropriate', label: 'Inappropriate Content', icon: <FaTimesCircle aria-hidden="true" /> },
  { value: 'Counterfeit', label: 'Counterfeit Item', icon: <FaExclamationTriangle aria-hidden="true" /> },
  { value: 'Misleading', label: 'Misleading Description', icon: <FaPen aria-hidden="true" /> },
  { value: 'Prohibited', label: 'Prohibited Item', icon: <FaBan aria-hidden="true" /> },
  { value: 'Spam', label: 'Spam', icon: <FaEnvelope aria-hidden="true" /> },
  { value: 'Other', label: 'Other', icon: <FaComment aria-hidden="true" /> },
];

// Matches Listing.description's maxlength on the server.
const MAX_DETAILS = 500;

const ReportModal = ({ listing, isOpen, onClose, onReportSubmitted }) => {
  const { user } = useAuth();
  const [reason, setReason] = useState('');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [liveMessage, setLiveMessage] = useState('');
  const { dialogProps } = useDialogA11y({ isOpen, onClose, titleId: 'report-modal-title' });

  // The page behind the dialog is inert while it is open, so a toast rendered
  // out there is muted for assistive tech. Mirror failures into a live region
  // inside the dialog, which stays the active context; clearing first makes an
  // identical repeat announce again.
  const announce = (message) => {
    setLiveMessage('');
    window.setTimeout(() => setLiveMessage(message), 60);
    toast.error(message);
  };

  if (!isOpen || !listing) return null;

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!user) {
      announce('Please login to report');
      return;
    }
    if (!reason) {
      announce('Please select a reason');
      return;
    }

    // Listings handed in from a route param carry `id`, not `_id`; posting only
    // `_id` filed the report with listingId: undefined.
    const listingId = listing._id || listing.id;
    if (!listingId) {
      announce('This listing cannot be reported right now');
      return;
    }

    setSubmitting(true);
    try {
      await api.post('/reports', {
        listingId,
        reason,
        description: description.trim(),
      });
      toast.success('Report submitted. We will review it shortly.');
      onReportSubmitted?.();
      onClose();
    } catch (error) {
      announce(error.response?.data?.message || 'Failed to submit report');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        {...dialogProps}
        className="modal"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: 480, outline: 'none' }}
      >
        <div className="modal-header">
          <h2 id="report-modal-title"><FaFlag style={{ marginRight: 8, color: 'var(--td-error)' }} aria-hidden="true" /> Report Listing</h2>
          <button className="modal-close" onClick={onClose} aria-label="Close report dialog"><FaTimes /></button>
        </div>

        <div className="modal-body">
          <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">{liveMessage}</div>

          <div style={{
            background: 'rgba(255, 77, 109, 0.08)',
            borderRadius: 'var(--td-radius-sm)',
            padding: 12,
            marginBottom: 16,
            display: 'flex',
            gap: 10,
            alignItems: 'flex-start',
            fontSize: 13,
            color: 'var(--td-text-secondary)',
          }}>
            <FaExclamationTriangle color="var(--td-error)" style={{ marginTop: 2, flexShrink: 0 }} aria-hidden="true" />
            <span>Reports are reviewed by our team. False reports may result in account restrictions.</span>
          </div>

          <form onSubmit={handleSubmit}>
            <div className="form-group" style={{ marginBottom: 16 }}>
              <span className="form-label" id="report-modal-reason-label">Reason for Report</span>
              <div
                role="group"
                aria-labelledby="report-modal-reason-label"
                style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 8 }}
              >
                {reportReasons.map((r) => (
                  <button
                    key={r.value}
                    type="button"
                    className={`btn btn-sm ${reason === r.value ? 'btn-danger' : 'btn-outline'}`}
                    onClick={() => setReason(r.value)}
                    aria-pressed={reason === r.value}
                    style={{ justifyContent: 'flex-start', gap: 8 }}
                  >
                    <span>{r.icon}</span> {r.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="form-group" style={{ marginBottom: 20 }}>
              <label htmlFor="report-modal-additional-details" className="form-label">Additional Details</label>
              <textarea id="report-modal-additional-details"
                className="form-input"
                placeholder="Provide any additional information..."
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={MAX_DETAILS}
                rows={4}
              />
              <div className="form-hint" style={{ textAlign: 'right' }}>{description.length}/{MAX_DETAILS}</div>
            </div>

            <div style={{ display: 'flex', gap: 12 }}>
              <button type="button" className="btn btn-outline btn-block" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn btn-danger btn-block" disabled={submitting || !reason}>
                {submitting ? <><FaSpinner className="spinner-sm" /> Submitting...</> : 'Submit Report'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};

export default ReportModal;
