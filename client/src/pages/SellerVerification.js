import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'react-toastify';
import {
  FaIdCard, FaCheckCircle, FaClock, FaExclamationTriangle, FaUpload, FaLock, FaArrowLeft, FaRedo,
} from 'react-icons/fa';
import { useConfirm } from '../context/ConfirmContext';
import api from '../services/api';

const MAX_FILE_BYTES = 8 * 1024 * 1024;

const STATUS_COPY = {
  not_submitted: {
    title: 'Identity not submitted',
    description: 'Upload a government ID and a selfie to verify your identity.',
    color: 'var(--td-text-secondary)',
  },
  pending: {
    title: 'Under review',
    description: 'Your documents are with the trust and safety team. Most reviews finish within 1 business day.',
    color: 'var(--td-warning, #f59e0b)',
  },
  approved: {
    title: 'Identity verified',
    description: 'Your identity is verified. No further action is needed.',
    color: 'var(--td-success)',
  },
  rejected: {
    title: 'Verification rejected',
    description: 'Check the reason below and resubmit corrected documents.',
    color: 'var(--td-error)',
  },
  needs_more_info: {
    title: 'More information needed',
    description: 'The reviewer needs a clearer or additional document. Resubmit below.',
    color: 'var(--td-warning, #f59e0b)',
  },
};

const emptyForm = {
  legalName: '',
  businessName: '',
  dateOfBirth: '',
  documentType: 'passport',
  country: 'US',
  street1: '',
  city: '',
  state: '',
  postalCode: '',
  addressCountry: 'US',
};

const SellerVerification = () => {
  const confirmDialog = useConfirm();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [state, setState] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [files, setFiles] = useState({});
  const [appealMessage, setAppealMessage] = useState('');

  const load = async () => {
    setLoading(true);
    setFailed(false);
    try {
      const res = await api.get('/verification/me');
      setState(res.data);
    } catch (error) {
      // A failed read must not fall through to the "not submitted" form: the
      // seller may already be pending or approved, and the upload would 409.
      setFailed(true);
      toast.error(error.response?.data?.message || 'Could not load verification status');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const setFile = (kind, file) => {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      toast.error('Each file must be 8 MB or smaller');
      return;
    }
    const isImage = /^image\//.test(file.type);
    const isPdf = file.type === 'application/pdf';
    if (!isImage && !isPdf) {
      toast.error('Upload an image or a PDF');
      return;
    }
    if (kind === 'selfie' && !isImage) {
      toast.error('The selfie must be an image');
      return;
    }
    setFiles((prev) => ({ ...prev, [kind]: file }));
  };

  const submit = async (event) => {
    event.preventDefault();
    if (!files.government_id || !files.selfie) {
      toast.error('A government photo ID and a selfie are required');
      return;
    }
    const data = new FormData();
    Object.entries(form).forEach(([key, value]) => data.append(key, value));
    Object.entries(files).forEach(([kind, file]) => data.append(kind, file));

    setSaving(true);
    try {
      const res = await api.post('/verification', data);
      toast.success(res.data.message || 'Documents submitted');
      setState((prev) => ({ ...prev, verification: res.data.verification }));
      setFiles({});
      await load();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not submit identity documents');
    } finally {
      setSaving(false);
    }
  };

  const requestReinstatement = async () => {
    setRequesting(true);
    try {
      const res = await api.post('/verification/reinstate', { message: appealMessage });
      toast.success(res.data.message || 'Request submitted');
      await load();
    } catch (error) {
      if (error.response?.data?.code === 'VERIFICATION_REQUIRED') {
        toast.error('Upload your identity documents first');
      } else {
        toast.error(error.response?.data?.message || 'Could not submit the request');
      }
    } finally {
      setRequesting(false);
    }
  };

  const withdrawReinstatement = async () => {
    const ok = await confirmDialog({
      title: 'Withdraw reinstatement request?',
      message: 'Your request will leave the review queue. You can submit a new one with updated context when ready.',
      confirmLabel: 'Withdraw request',
      danger: true,
    });
    if (!ok) return;

    setWithdrawing(true);
    try {
      const res = await api.post('/verification/reinstate/cancel');
      toast.success(res.data.message || 'Reinstatement request withdrawn');
      await load();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not withdraw the request');
      // An admin may have decided it concurrently; refresh the real state.
      await load();
    } finally {
      setWithdrawing(false);
    }
  };

  if (loading && !state) {
    return (
      <div className="page-container" style={{ display: 'flex', justifyContent: 'center', padding: 60 }}>
        <div className="spinner" />
      </div>
    );
  }

  if (failed && !state) {
    return (
      <div className="page-container" style={{ maxWidth: 860, margin: '0 auto' }}>
        <h1 className="page-title">Seller identity verification</h1>
        <div className="glass-card" role="alert" style={{ padding: 'var(--td-space-lg)' }}>
          <p>We could not load your verification status. Check your connection and try again.</p>
          <button type="button" className="btn btn-primary" onClick={load}>Try again</button>
        </div>
      </div>
    );
  }

  const verification = state?.verification || { status: 'not_submitted' };
  const status = STATUS_COPY[verification.status] || STATUS_COPY.not_submitted;
  const canSubmit = !['pending', 'approved'].includes(verification.status);
  const reinstatement = state?.reinstatement;
  const canStartReinstatement = !reinstatement || ['rejected', 'cancelled'].includes(reinstatement.status);

  return (
    <div className="page-container" style={{ maxWidth: 860, margin: '0 auto' }}>
      <Link to="/sell" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
        <FaArrowLeft size={12} /> Back to selling
      </Link>

      <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-md)' }}>
        <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start' }}>
          <div style={{ fontSize: 28, color: status.color }}><FaIdCard /></div>
          <div>
            <h1 style={{ margin: 0, fontSize: 24 }}>Seller identity verification</h1>
            <div style={{ marginTop: 6, fontWeight: 600, color: status.color }}>{status.title}</div>
            <p style={{ margin: '4px 0 0', color: 'var(--td-text-tertiary)' }}>{status.description}</p>
            {verification.rejectionReason && (
              <p style={{ marginTop: 8, color: 'var(--td-error)' }}>{verification.rejectionReason}</p>
            )}
            {verification.reviewNote && verification.status === 'needs_more_info' && (
              <p style={{ marginTop: 8 }}>{verification.reviewNote}</p>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 14, color: 'var(--td-text-tertiary)', fontSize: 13 }}>
          <FaLock size={12} />
          Documents are stored privately and viewed only by authorized reviewers through short-lived links.
        </div>
      </div>

      {state?.flagged && (
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-md)' }}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            <FaExclamationTriangle style={{ color: 'var(--td-warning, #f59e0b)', fontSize: 22, marginTop: 2 }} />
            <div style={{ flex: 1 }}>
              <h2 style={{ margin: 0, fontSize: 18 }}>Your business is paused</h2>
              <p style={{ color: 'var(--td-text-tertiary)', margin: '6px 0 12px' }}>
                Your listings are hidden while the trust and safety team reviews your account. Verify your identity,
                then request reinstatement. A reviewer checks the documents and the buyer issue before restoring your closet.
              </p>

              {reinstatement?.status === 'pending' ? (
                <div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', color: 'var(--td-warning, #f59e0b)' }}>
                    <FaClock /> Reinstatement request under review
                  </div>
                  {['rejected', 'needs_more_info'].includes(verification.status) && (
                    <p style={{ color: 'var(--td-error)', margin: '8px 0 0' }}>
                      Your appeal stays open, but identity review needs corrected documents. Resubmit below so a reviewer can approve it.
                    </p>
                  )}
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={withdrawReinstatement}
                    disabled={withdrawing}
                    style={{ marginTop: 10 }}
                  >
                    {withdrawing ? 'Withdrawing…' : 'Withdraw request'}
                  </button>
                </div>
              ) : reinstatement?.status === 'rejected' ? (
                <div style={{ color: 'var(--td-error)', marginBottom: 12 }}>
                  Your last request was declined.{reinstatement.decisionNote ? ` ${reinstatement.decisionNote}` : ''}
                </div>
              ) : reinstatement?.status === 'cancelled' ? (
                <div style={{ color: 'var(--td-text-tertiary)', marginBottom: 12 }}>
                  You withdrew your last request. Submit a new one when you are ready.
                </div>
              ) : reinstatement?.status === 'approved' ? (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', color: 'var(--td-success)', marginBottom: 12 }}>
                  <FaCheckCircle /> Reinstatement approved
                </div>
              ) : null}

              {canStartReinstatement ? (
                <>
                  <label htmlFor="appeal-message" style={{ display: 'block', fontWeight: 600, marginBottom: 6 }}>
                    Message to the reviewer (optional)
                  </label>
                  <textarea
                    id="appeal-message"
                    className="form-input"
                    rows={3}
                    maxLength={1000}
                    value={appealMessage}
                    onChange={(e) => setAppealMessage(e.target.value)}
                    placeholder="Explain the issue and what you have changed"
                    style={{ width: '100%', marginBottom: 10 }}
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={requestReinstatement}
                    disabled={requesting || !state.canRequestReenable}
                  >
                    {requesting
                      ? 'Submitting…'
                      : reinstatement?.status === 'rejected'
                        ? <><FaRedo size={12} /> Submit a new reinstatement request</>
                        : 'Request business reinstatement'}
                  </button>
                  {!state.canRequestReenable && (
                    <p style={{ margin: '8px 0 0', fontSize: 13, color: 'var(--td-text-tertiary)' }}>
                      {state.requestBlockedReason || 'Upload your identity documents first. Identity verification is required before a business can be reinstated.'}
                    </p>
                  )}
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {!state?.flagged && reinstatement?.status === 'pending' && (
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-md)', display: 'flex', gap: 12, alignItems: 'flex-start' }}>
          <FaClock style={{ color: 'var(--td-warning, #f59e0b)', fontSize: 22, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            <h2 style={{ margin: 0, fontSize: 18 }}>Reinstatement request pending</h2>
            <p style={{ color: 'var(--td-text-tertiary)', margin: '6px 0 10px' }}>
              Your account is not paused, but an earlier reinstatement request is still in the review queue.
              Withdraw it to keep your record accurate, or leave it for a reviewer to close.
            </p>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              onClick={withdrawReinstatement}
              disabled={withdrawing}
            >
              {withdrawing ? 'Withdrawing…' : 'Withdraw request'}
            </button>
          </div>
        </div>
      )}

      {verification.status === 'approved' && (
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', display: 'flex', gap: 12, alignItems: 'center' }}>
          <FaCheckCircle style={{ color: 'var(--td-success)', fontSize: 22 }} />
          <span>Your identity is verified. Documents cannot be changed after approval; contact support if your details change.</span>
        </div>
      )}

      {canSubmit && (
        <form onSubmit={submit} className="glass-card" style={{ padding: 'var(--td-space-lg)' }} encType="multipart/form-data">
          <h2 style={{ marginTop: 0, fontSize: 20 }}>Identity details</h2>
          <p style={{ color: 'var(--td-text-tertiary)', marginTop: 0 }}>
            Enter your legal details exactly as they appear on your document. We never ask for your ID number here.
          </p>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 14 }}>
            <div>
              <label htmlFor="legal-name">Full legal name *</label>
              <input id="legal-name" className="form-input" required minLength={2} maxLength={120}
                value={form.legalName} onChange={(e) => setForm({ ...form, legalName: e.target.value })} />
            </div>
            <div>
              <label htmlFor="business-name">Business name (optional)</label>
              <input id="business-name" className="form-input" maxLength={120}
                value={form.businessName} onChange={(e) => setForm({ ...form, businessName: e.target.value })} />
            </div>
            <div>
              <label htmlFor="dob">Date of birth *</label>
              <input id="dob" type="date" className="form-input" required
                value={form.dateOfBirth} onChange={(e) => setForm({ ...form, dateOfBirth: e.target.value })} />
            </div>
            <div>
              <label htmlFor="document-type">Document type *</label>
              <select id="document-type" className="form-input" value={form.documentType}
                onChange={(e) => setForm({ ...form, documentType: e.target.value })}>
                <option value="passport">Passport</option>
                <option value="drivers_license">Driver license</option>
                <option value="national_id">National ID</option>
              </select>
            </div>
            <div>
              <label htmlFor="country">Country *</label>
              <input id="country" className="form-input" required maxLength={2} value={form.country}
                onChange={(e) => setForm({ ...form, country: e.target.value.toUpperCase() })} />
            </div>
          </div>

          <h3 style={{ marginBottom: 6 }}>Residential address</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 14 }}>
            <div style={{ gridColumn: '1 / -1' }}>
              <label htmlFor="street1">Street address *</label>
              <input id="street1" className="form-input" required maxLength={120} value={form.street1}
                onChange={(e) => setForm({ ...form, street1: e.target.value })} />
            </div>
            <div>
              <label htmlFor="city">City *</label>
              <input id="city" className="form-input" required maxLength={80} value={form.city}
                onChange={(e) => setForm({ ...form, city: e.target.value })} />
            </div>
            <div>
              <label htmlFor="state">State / region</label>
              <input id="state" className="form-input" maxLength={80} value={form.state}
                onChange={(e) => setForm({ ...form, state: e.target.value })} />
            </div>
            <div>
              <label htmlFor="postal">Postal code *</label>
              <input id="postal" className="form-input" required maxLength={20} value={form.postalCode}
                onChange={(e) => setForm({ ...form, postalCode: e.target.value })} />
            </div>
            <div>
              <label htmlFor="address-country">Address country *</label>
              <input id="address-country" className="form-input" required maxLength={2} value={form.addressCountry}
                onChange={(e) => setForm({ ...form, addressCountry: e.target.value.toUpperCase() })} />
            </div>
          </div>

          <h3 style={{ marginBottom: 6 }}>Documents</h3>
          <p style={{ color: 'var(--td-text-tertiary)', marginTop: 0, fontSize: 13 }}>
            JPEG, PNG, WebP, HEIC or PDF, up to 8 MB each. PDFs may have at most{' '}
            {state?.documents?.maxPdfPages || 10} pages. Files are uploaded to Cloudinary as private assets.
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 14 }}>
            {[
              { kind: 'government_id', label: 'Government photo ID *', accept: 'image/*,application/pdf' },
              { kind: 'selfie', label: 'Selfie holding your ID *', accept: 'image/*', capture: 'user' },
              { kind: 'proof_of_address', label: 'Proof of address', accept: 'image/*,application/pdf' },
              { kind: 'business_registration', label: 'Business registration', accept: 'image/*,application/pdf' },
            ].map(({ kind, label, accept, capture }) => (
              <div key={kind}>
                <label htmlFor={kind}>{label}</label>
                <label
                  htmlFor={kind}
                  className="form-input"
                  style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}
                >
                  <FaUpload size={13} />
                  <span style={{ color: files[kind] ? 'var(--td-text-primary)' : 'var(--td-text-tertiary)' }}>
                    {files[kind]?.name || 'Choose file'}
                  </span>
                </label>
                <input
                  id={kind}
                  type="file"
                  accept={accept}
                  capture={capture}
                  style={{ display: 'none' }}
                  onChange={(e) => setFile(kind, e.target.files?.[0])}
                />
              </div>
            ))}
          </div>

          <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginTop: 20 }}>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? 'Submitting…' : 'Submit for verification'}
            </button>
            <span style={{ fontSize: 13, color: 'var(--td-text-tertiary)' }}>
              Submitting completes the identity step of seller onboarding.
            </span>
          </div>
        </form>
      )}
    </div>
  );
};

export default SellerVerification;
