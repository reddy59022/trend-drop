import React, { useEffect, useRef, useState } from 'react';
import { FaTimes, FaSpinner, FaFlag, FaUpload, FaExclamationTriangle, FaTimesCircle, FaPen, FaBan, FaEnvelope, FaComment } from 'react-icons/fa';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { toast } from 'react-toastify';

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

// Controls the dialog can hand focus to. Disabled controls are excluded so the
// Tab cycle always lands on something usable (Submit stays out of the loop until
// a reason is picked).
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

// Layout-based visibility (offsetParent, getClientRects) is unavailable under
// jsdom and unreliable mid-animation, so this filters on what the DOM declares:
// the selector already drops disabled controls, and hidden ones are skipped here.
const focusableIn = (root) => Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR))
  .filter((el) => !el.hasAttribute('hidden') && !el.closest('[hidden]'));

// The modal renders inside the page tree rather than in a portal, so making the
// background inert means walking up from the dialog and marking every sibling
// along the way. Each ancestor stays reachable, everything beside the chain does
// not. Returns a restore function; attributes that were already inert are left
// alone so nesting another dialog does not clear the outer one's markers.
const inertBackground = (node) => {
  const marked = [];
  let current = node;
  while (current && current.parentElement && current !== document.body) {
    Array.from(current.parentElement.children).forEach((sibling) => {
      if (sibling === current) return;
      if (sibling.hasAttribute('inert')) return;
      if (sibling.tagName === 'SCRIPT' || sibling.tagName === 'STYLE' || sibling.tagName === 'LINK') return;
      sibling.setAttribute('inert', '');
      sibling.setAttribute('aria-hidden', 'true');
      marked.push(sibling);
    });
    current = current.parentElement;
  }
  return () => marked.forEach((el) => {
    el.removeAttribute('inert');
    el.removeAttribute('aria-hidden');
  });
};

const ReportModal = ({ listing, isOpen, onClose, onReportSubmitted }) => {
  const { user } = useAuth();
  const [reason, setReason] = useState('');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const dialogRef = useRef(null);
  // Inline `onClose` props change identity on every parent render; keeping the
  // handler in a ref lets the open effect depend on `isOpen` alone, so focus is
  // not re-captured (or restored early) on unrelated re-renders.
  const onCloseRef = useRef(onClose);
  const restoreFocusRef = useRef(null);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!isOpen) return undefined;

    // Remember what opened the dialog so focus can go back there on close.
    restoreFocusRef.current = document.activeElement;
    if (dialogRef.current) dialogRef.current.focus();
    const restoreBackground = dialogRef.current ? inertBackground(dialogRef.current) : () => {};

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onCloseRef.current?.();
        return;
      }
      if (event.key !== 'Tab') return;

      // aria-modal promises that everything outside this dialog is unavailable,
      // so Tab and Shift+Tab wrap instead of walking into the page behind it.
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = focusableIn(dialog);
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (active === dialog || !dialog.contains(active)) {
        // Focus is on the frame itself or has escaped behind it.
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      restoreBackground();
      const target = restoreFocusRef.current;
      restoreFocusRef.current = null;
      // The trigger can be gone (route change, listing removed) — only restore
      // focus to an element that is still in the document.
      if (target && typeof target.focus === 'function' && document.contains(target)) {
        target.focus();
      }
    };
  }, [isOpen]);

  if (!isOpen || !listing) return null;

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!user) {
      toast.error('Please login to report');
      return;
    }
    if (!reason) {
      toast.error('Please select a reason');
      return;
    }

    setSubmitting(true);
    try {
      await api.post('/reports', {
        listingId: listing._id,
        reason,
        description: description.trim(),
      });
      toast.success('Report submitted. We will review it shortly.');
      onReportSubmitted?.();
      onClose();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to submit report');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-modal-title"
        ref={dialogRef}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: 480, outline: 'none' }}
      >
        <div className="modal-header">
          <h2 id="report-modal-title"><FaFlag style={{ marginRight: 8, color: 'var(--td-error)' }} aria-hidden="true" /> Report Listing</h2>
          <button className="modal-close" onClick={onClose} aria-label="Close report dialog"><FaTimes /></button>
        </div>

        <div className="modal-body">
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
            <FaExclamationTriangle color="var(--td-error)" style={{ marginTop: 2, flexShrink: 0 }} />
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