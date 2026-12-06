import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import { toast } from 'react-toastify';
import { FaUndoAlt, FaCheckCircle, FaTimesCircle, FaTruck, FaInfoCircle, FaBoxOpen, FaDollarSign, FaChevronDown, FaChevronUp, FaTag } from 'react-icons/fa';
import { formatPrice, timeAgo } from '../utils/helpers';
import { promptText } from '../services/native';
import ReturnEvidenceCapture, { RETURN_EVIDENCE_SHOTS, evidenceFileName } from '../components/ReturnEvidenceCapture';
import ReturnCaptureProof from '../components/ReturnCaptureProof';

const RETURN_REASONS = [
  'Item not as described',
  'Defective',
  'Wrong item received',
  'Changed mind',
  'Item damaged in shipping',
  'Late delivery',
  'Other',
];


const ReturnsCenter = () => {
  const { user } = useAuth();
  const [returns, setReturns] = useState([]);
  const [eligible, setEligible] = useState([]);
  const [ineligible, setIneligible] = useState([]);
  const [returnWindowDays, setReturnWindowDays] = useState(3);
  const [reasons, setReasons] = useState([]);
  const [eligibleError, setEligibleError] = useState('');
  const [loading, setLoading] = useState(true);
  const [activeFilter, setActiveFilter] = useState('all');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [expandedId, setExpandedId] = useState(null);
  const [form, setForm] = useState({ transactionId: '', reason: '', description: '' });
  // Live-capture evidence: the session ticket from the server and the frames the
  // app took itself. No file picker exists, so nothing saved can be attached.
  const [photos, setPhotos] = useState([]);
  const [ticket, setTicket] = useState(null);
  const [ticketError, setTicketError] = useState('');
  // Approving, denying, shipping or receiving a return moves the refund; the
  // buttons used to stay live while the request was in flight (Receive &
  // Refund could be sent twice).
  const [pendingAction, setPendingAction] = useState(null);

  useEffect(() => {
    if (!user) return;
    fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  // Deep link from an order ("Return this item"): open the request form with
  // that item already chosen, so the buyer lands on the exact purchase.
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get('transactionId');
    if (!requested) return;
    setForm((current) => ({ ...current, transactionId: requested }));
    setShowCreateForm(true);
  }, []);

  // Opening the form (or switching item) opens a fresh capture session; the
  // server only accepts frames taken while it is open.
  useEffect(() => {
    if (!showCreateForm) return;
    openCaptureSession(form.transactionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showCreateForm, form.transactionId]);

  const fetchData = async () => {
    try {
      const [returnsRes, eligibleRes] = await Promise.all([
        api.get('/returns').catch(() => ({ data: [] })),
        api.get('/returns/eligible'),
      ]);
      setReturns(Array.isArray(returnsRes.data) ? returnsRes.data : (returnsRes.data.returns || []));
      const elig = eligibleRes.data || {};
      setEligible(Array.isArray(elig.eligible) ? elig.eligible : []);
      setIneligible(Array.isArray(elig.ineligible) ? elig.ineligible : []);
      setReturnWindowDays(elig.returnWindowDays || 3);
      setReasons(Array.isArray(elig.reasons) ? elig.reasons : []);
      setEligibleError('');
    } catch (error) {
      console.error(error);
      // An empty picker that is really a failed request is why buyers reported
      // "no order items": say so, keep the retry one click away.
      setEligibleError(error.response?.data?.message || 'Could not load the items you can return.');
      toast.error('Could not load returns');
    }
    setLoading(false);
  };

  // A capture session is opened per chosen item and lasts a couple of minutes:
  // the server only accepts photos taken while it is open.
  const openCaptureSession = async (transactionId) => {
    setTicket(null);
    setTicketError('');
    if (!/^[a-f0-9]{24}$/i.test(transactionId || '')) return;
    try {
      const res = await api.post('/returns/capture-ticket', { transactionId });
      setTicket(res.data);
    } catch (error) {
      setTicket(null);
      setTicketError(error.response?.data?.message || 'Could not start the photo session.');
    }
  };

  const chooseTransaction = (transactionId) => {
    setForm((f) => ({ ...f, transactionId }));
    setPhotos([]);
  };

  const createReturn = async (e) => {
    e.preventDefault();
    if (!form.transactionId || !form.reason) {
      toast.error('Please select a purchase and reason');
      return;
    }
    if (!photos.length) {
      toast.error('Please capture at least 1 photo of the item');
      return;
    }
    if (!ticket || new Date(ticket.expiresAt).getTime() < Date.now()) {
      toast.error('The photo session expired. Capture the item again.');
      setPhotos([]);
      openCaptureSession(form.transactionId);
      return;
    }
    try {
      const fd = new FormData();
      fd.append('transactionId', form.transactionId);
      fd.append('reason', form.reason);
      fd.append('captureTicket', ticket.ticketId);
      if (form.description) fd.append('description', form.description);
      fd.append('captures', JSON.stringify(photos.map((p) => ({ capturedAt: p.capturedAt, source: p.source }))));
      photos.forEach((photo, i) => {
        fd.append('images', photo.blob, evidenceFileName(i, photo.capturedAt));
      });
      const res = await api.post('/returns', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      toast.success('Return request submitted!');
      setShowCreateForm(false);
      setForm({ transactionId: '', reason: '', description: '' });
      setPhotos([]);
      setTicket(null);
      const updated = [res.data, ...returns];
      setReturns(updated);
      fetchData(); // refresh eligibility (item no longer returnable)
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to submit return request');
      // An expired or already-spent session has to be replaced, not retried.
      const code = error.response?.data?.code;
      if (['CAPTURE_TICKET_EXPIRED', 'CAPTURE_TICKET_USED', 'PHOTO_NOT_LIVE'].includes(code)) {
        setPhotos([]);
        openCaptureSession(form.transactionId);
      }
    }
  };

  const updateStatus = async (id, action, extra = {}) => {
    const key = `${id}:${action}`;
    if (pendingAction) return;
    setPendingAction(key);
    try {
      const res = await api.put(`/returns/${id}/${action}`, extra);
      toast.success(action === 'approve' ? 'Return approved' : action === 'deny' ? 'Return denied' : action === 'ship' ? 'Return shipped' : 'Return received & refunded');
      const updated = returns.map(r => r._id === id ? res.data : r);
      setReturns(updated);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || `Failed to ${action} return`);
    } finally {
      setPendingAction(null);
    }
  };

  if (loading) return (
    <div className="page-container">
      <h1 className="page-title"><FaUndoAlt /> Returns Center</h1>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {[...Array(3)].map((_, i) => <div key={i} className="skeleton" style={{ height: 80, borderRadius: 'var(--td-radius-sm)' }} />)}
      </div>
    </div>
  );

  if (!user) return (
    <div className="page-container">
      <div className="empty-state">
        <div className="empty-state-icon"><FaBoxOpen aria-hidden="true" /></div>
        <h2>Returns Center</h2>
        <p>Sign in to manage your returns</p>
        <Link to="/login" className="btn btn-primary btn-lg">Sign In</Link>
      </div>
    </div>
  );

  const filtered = activeFilter === 'all'
    ? returns
    : returns.filter(r => r.status === activeFilter);

  const isBuyer = (r) => String(r.buyer?._id || r.buyer) === String(user._id || user.id);

  const getStatusBadge = (status) => {
    const map = {
      pending: { label: 'Pending', color: 'var(--td-warning)' },
      approved: { label: 'Approved — Ship back', color: 'var(--td-info)' },
      denied: { label: 'Denied', color: 'var(--td-error)' },
      shipped: { label: 'In Transit', color: 'var(--td-info)' },
      received: { label: 'Received', color: 'var(--td-primary)' },
      refunded: { label: 'Refunded', color: 'var(--td-success)' },
      completed: { label: 'Completed', color: 'var(--td-success)' },
      disputed: { label: 'Disputed', color: 'var(--td-error)' },
    };
    const m = map[status] || { label: status, color: 'var(--td-text-tertiary)' };
    return <span className="badge" style={{ background: `${m.color}18`, color: m.color, borderRadius: 20 }}>{m.label}</span>;
  };

  const filters = ['all', 'pending', 'approved', 'denied', 'shipped', 'refunded'];

  // Picker data: items are grouped by the consolidated order they came from so
  // a two-seller basket reads as one purchase with separate, individually
  // returnable parcels.
  const reasonMeta = (name) => reasons.find((entry) => entry.reason === name);
  const groupedEligible = eligible.reduce((groups, item) => {
    const key = String(item.orderNumber || item.orderId || 'single');
    if (!groups[key]) {
      groups[key] = { label: item.orderNumber ? `Order ${item.orderNumber}` : 'Purchase', items: [] };
    }
    groups[key].items.push(item);
    return groups;
  }, {});
  const selectedItem = eligible.find((item) => String(item.transactionId) === String(form.transactionId)) || null;
  const selectedResponsibility = reasonMeta(form.reason)?.responsibility || 'seller';
  const estimatedRefund = selectedItem
    ? Number(selectedResponsibility === 'buyer'
      ? (selectedItem.price || 0)
      : (selectedItem.totalPaid || selectedItem.price || 0))
    : 0;
  const dayLabel = (item) => `${item.daysRemaining} day${item.daysRemaining === 1 ? '' : 's'} left`;

  return (
    <div className="page-container" style={{ maxWidth: 960, margin: '0 auto' }}>
      <div className="flex-between" style={{ marginBottom: 'var(--td-space-lg)', flexWrap: 'wrap', gap: 8 }}>
        <h1 className="page-title" style={{ marginBottom: 0, display: 'flex', alignItems: 'center', gap: 12 }}>
          <FaUndoAlt /> Returns Center
        </h1>
        <button className="btn btn-primary btn-sm" onClick={() => setShowCreateForm(!showCreateForm)}>
          {showCreateForm ? 'Cancel' : '+ New Return Request'}
        </button>
      </div>

      {/* Create return form */}
      {showCreateForm && (
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-lg)', animation: 'fadeInUp 0.3s ease-out' }}>
          <h3 style={{ marginBottom: 16 }}><FaBoxOpen /> Request a Return</h3>
          <form onSubmit={createReturn}>
            <div style={{ marginBottom: 12 }}>
              <label htmlFor="returns-center-select-purchase" style={{ fontSize: 13, fontWeight: 600, marginBottom: 4, display: 'block' }}>Select Purchase</label>
              {eligibleError && (
                <div style={{ fontSize: 13, color: 'var(--td-error)', marginBottom: 8, padding: 10, background: 'var(--td-error-light, rgba(220,53,69,0.08))', borderRadius: 'var(--td-radius-sm)' }}>
                  <span role="alert">
                    <FaInfoCircle size={12} style={{ marginRight: 6 }} />
                    {eligibleError}
                  </span>{' '}
                  <button type="button" className="btn btn-sm btn-outline" onClick={fetchData}>Retry</button>
                </div>
              )}
              <select id="returns-center-select-purchase" className="form-input" value={form.transactionId} onChange={e => chooseTransaction(e.target.value)}>
                <option value="">Choose an item...</option>
                {Object.entries(groupedEligible).map(([key, group]) => (
                  <optgroup key={key} label={group.label}>
                    {group.items.map((t) => (
                      <option key={String(t.transactionId)} value={String(t.transactionId)}>
                        {t.title} — {t.seller ? `${t.seller} — ` : ''}{formatPrice(t.price, t.currency)} ({dayLabel(t)})
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>

              {/* The chosen item, in full: who sold it, when it arrived and how
                  long the buyer still has. A bare title in a dropdown was not
                  enough to tell two parcels of the same order apart. */}
              {selectedItem && (
                <div data-testid="return-item-detail" style={{ display: 'flex', gap: 12, alignItems: 'flex-start', marginTop: 10, padding: 12, border: '1px solid var(--td-border)', borderRadius: 'var(--td-radius-sm)', background: 'var(--td-surface)' }}>
                  {selectedItem.image && (
                    <img src={selectedItem.image} alt="" style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 'var(--td-radius-sm)' }} />
                  )}
                  <div style={{ fontSize: 13, lineHeight: 1.55 }}>
                    <div style={{ fontWeight: 600 }}>{selectedItem.title}</div>
                    <div style={{ color: 'var(--td-text-secondary)' }}>
                      Seller: {selectedItem.seller || 'Seller'}
                      {selectedItem.orderNumber ? ` · Order ${selectedItem.orderNumber}` : ''}
                    </div>
                    <div style={{ color: 'var(--td-text-secondary)' }}>
                      Delivered {selectedItem.deliveredAt ? new Date(selectedItem.deliveredAt).toLocaleDateString() : '—'}
                      {' · '}Return by {selectedItem.returnWindowEnds ? new Date(selectedItem.returnWindowEnds).toLocaleDateString() : '—'}
                      {' · '}{dayLabel(selectedItem)}
                    </div>
                    <div style={{ color: 'var(--td-text-secondary)' }}>
                      {selectedResponsibility === 'buyer'
                        ? `You pay return shipping (deducted from the refund). Item price ${formatPrice(selectedItem.price, selectedItem.currency)} is refunded.`
                        : `The seller pays return shipping. You are refunded in full: ${formatPrice(estimatedRefund, selectedItem.currency)}.`}
                    </div>
                  </div>
                </div>
              )}

              {eligible.length === 0 && !eligibleError && (
                <div style={{ fontSize: 13, color: 'var(--td-warning)', marginTop: 6, padding: 10, background: 'var(--td-warning-light, rgba(255,193,7,0.08))', borderRadius: 'var(--td-radius-sm)' }}>
                  <FaInfoCircle size={12} style={{ marginRight: 6 }} />
                  None of your items are eligible for return. Items can be returned within {returnWindowDays} days of delivery, if no return has already been requested.
                </div>
              )}
              {ineligible.length > 0 && (
                <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginTop: 8 }}>
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>Not returnable right now</div>
                  {ineligible.map((x) => (
                    <div key={String(x.transactionId)} style={{ marginBottom: 2 }}>
                      • {x.title}{x.seller ? ` (${x.seller})` : ''}: {x.reason}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div style={{ marginBottom: 12 }}>
              <label htmlFor="returns-center-reason" style={{ fontSize: 13, fontWeight: 600, marginBottom: 4, display: 'block' }}>Reason</label>
              <select id="returns-center-reason" className="form-input" value={form.reason} onChange={e => setForm({ ...form, reason: e.target.value })}>
                <option value="">Select a reason...</option>
                {RETURN_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
              {selectedItem && form.reason && (
                <div data-testid="return-responsibility" style={{ fontSize: 12, color: 'var(--td-text-secondary)', marginTop: 6 }}>
                  {estimatedRefund >= Number(selectedItem.totalPaid || selectedItem.price || 0)
                    ? `This reason is the seller's responsibility: prepaid return label, and a full refund of ${formatPrice(estimatedRefund, selectedItem.currency)} once the seller receives the item.`
                    : `This reason is a change of mind: the return label is deducted and ${formatPrice(estimatedRefund, selectedItem.currency)} (the item price) is refunded once the seller receives the item.`}
                </div>
              )}
            </div>
            <div style={{ marginBottom: 12 }}>
              {ticketError && (
                <div role="alert" style={{ fontSize: 12, color: 'var(--td-error)', marginBottom: 8 }}>
                  <FaInfoCircle size={11} /> {ticketError}{' '}
                  <button type="button" className="btn btn-sm btn-outline" onClick={() => openCaptureSession(form.transactionId)}>Retry</button>
                </div>
              )}
              <ReturnEvidenceCapture
                ticket={ticket}
                photos={photos}
                onChange={setPhotos}
                disabled={!form.transactionId}
              />
              {form.transactionId && photos.length < RETURN_EVIDENCE_SHOTS.length && (
                <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginTop: 6 }}>
                  {RETURN_EVIDENCE_SHOTS.length - photos.length} more photo(s) recommended: the whole item, its label and the problem.
                </div>
              )}
            </div>
            <div style={{ marginBottom: 16 }}>
              <label htmlFor="returns-center-description" style={{ fontSize: 13, fontWeight: 600, marginBottom: 4, display: 'block' }}>Description (optional)</label>
              <textarea id="returns-center-description" className="form-input" style={{ minHeight: 80 }} placeholder="Tell the seller what went wrong..." maxLength={1000}
                value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} />
            </div>
            <button type="submit" className="btn btn-primary">
              <FaDollarSign size={14} /> Submit Return Request
            </button>
          </form>
        </div>
      )}

      {/* Filters */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 'var(--td-space-lg)', flexWrap: 'wrap' }}>
        {filters.map(f => (
          <button key={f} className={`btn btn-sm ${activeFilter === f ? 'btn-primary' : 'btn-outline'}`} onClick={() => setActiveFilter(f)}>
            {f.charAt(0).toUpperCase() + f.slice(1)}
          </button>
        ))}
      </div>

      {/* Returns list */}
      {filtered.length === 0 ? (
        <div className="empty-state" style={{ animation: 'fadeInUp 0.4s ease-out' }}>
          <div className="empty-state-icon"><FaBoxOpen aria-hidden="true" /></div>
          <h2>No returns {activeFilter !== 'all' ? `with status "${activeFilter}"` : 'yet'}</h2>
          <p>Your return requests and their status will appear here.</p>
          <Link to="/transactions" className="btn btn-primary">View Transactions</Link>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {filtered.map((r) => {
            const buyerSide = isBuyer(r);
            // Returns belong to the transaction's currency; printing them as USD
            // made a €25 refund read as $25.
            const returnCurrency = r.currency || r.transaction?.currency || r.listing?.currency || 'USD';
            const canApprove = !buyerSide && r.status === 'pending';
            const canDeny = !buyerSide && r.status === 'pending';
            const canShip = buyerSide && r.status === 'approved';
            const canReceive = !buyerSide && r.status === 'shipped';
            const expanded = expandedId === r._id;
            const hasDetail = !!(r.returnLabel || r.returnTrackingNumber || r.trackingNumber ||
              (r.images && r.images.length > 0) || (r.evidence && r.evidence.length > 0) ||
              r.denialReason || r.description ||
              r.labelCarrier || (r.refundAmount > 0));

            return (
              <div key={r._id} className="glass-card" style={{ padding: 'var(--td-space-md) var(--td-space-lg)', animation: 'fadeInUp 0.3s ease-out' }}>
                {/* Pointer shortcut only. The header also holds the listing
                    link and the approve/deny/ship buttons, so wrapping it in
                    role="button" made every one of them a nested control. */}
                <div
                  onClick={() => hasDetail && setExpandedId(expanded ? null : r._id)}
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap', cursor: hasDetail ? 'pointer' : 'default' }}
                >
                  <div style={{ display: 'flex', gap: 12, alignItems: 'center', flex: 1, minWidth: 200 }}>
                    {r.listing?.images?.[0] && (
                      <img src={r.listing.images[0]} alt="" style={{ width: 56, height: 56, borderRadius: 'var(--td-radius-sm)', objectFit: 'cover' }} />
                    )}
                    <div>
                      <Link to={`/listing/${r.listing?._id || ''}`} style={{ display: 'inline-flex', alignItems: 'center', minHeight: 24, fontWeight: 600, fontSize: 14 }} onClick={(e) => e.stopPropagation()}>{r.listing?.title || 'Item'}</Link>
                      <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>
                        {buyerSide ? `Seller: ${r.seller?.name || ''}` : `Buyer: ${r.buyer?.name || ''}`} • {timeAgo(r.createdAt)}
                      </div>
                      <div style={{ fontSize: 13, marginTop: 4 }}>
                        {getStatusBadge(r.status)} {r.refundAmount > 0 && (
                          <span style={{ color: 'var(--td-success)', fontWeight: 600 }}>Refund: {formatPrice(r.refundAmount, returnCurrency)}</span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginBottom: 6, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      Reason: {r.reason}
                      {hasDetail && (
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); setExpandedId(expanded ? null : r._id); }}
                          aria-expanded={expanded}
                          aria-controls={`return-detail-${r._id}`}
                          aria-label={`${expanded ? 'Hide' : 'Show'} details for the return of ${r.listing?.title || 'this item'}`}
                          style={{ background: 'none', border: 'none', padding: 6, minWidth: 44, minHeight: 44, justifyContent: 'center', cursor: 'pointer', color: 'var(--td-text-secondary)', display: 'inline-flex', alignItems: 'center' }}
                        >
                          {expanded ? <FaChevronUp size={12} aria-hidden="true" /> : <FaChevronDown size={12} aria-hidden="true" />}
                        </button>
                      )}
                    </div>
                    {(canApprove || canDeny || canShip || canReceive) && (
                      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                        {canApprove && (
                          <>
                            <button className="btn btn-sm btn-primary" disabled={pendingAction === `${r._id}:approve`} onClick={(e) => { e.stopPropagation(); updateStatus(r._id, 'approve'); }}><FaCheckCircle size={12} /> Approve</button>
                            <button className="btn btn-sm btn-outline" style={{ color: 'var(--td-error)' }} disabled={pendingAction === `${r._id}:deny`} onClick={async (e) => {
                              e.stopPropagation();
                              const res = await promptText({ title: 'Denial reason', placeholder: 'Why are you denying this return?', confirmLabel: 'Deny' });
                              const reason = res.ok && res.value ? res.value : 'Return denied by seller';
                              updateStatus(r._id, 'deny', { reason });
                            }}><FaTimesCircle size={12} /> Deny</button>
                          </>
                        )}
                        {canShip && (
                          <button className="btn btn-sm btn-primary" disabled={pendingAction === `${r._id}:ship`} onClick={async (e) => {
                            e.stopPropagation();
                            const res = await promptText({ title: 'Enter return tracking number', placeholder: 'Tracking number from the label', confirmLabel: 'Submit' });
                            const tracking = res.ok ? (res.value || r.returnTrackingNumber) : r.returnTrackingNumber;
                            updateStatus(r._id, 'ship', { trackingNumber: tracking });
                          }}><FaTruck size={12} /> Mark Shipped</button>
                        )}
                        {canReceive && (
                          <button className="btn btn-sm btn-success" disabled={pendingAction === `${r._id}:receive`} onClick={(e) => { e.stopPropagation(); updateStatus(r._id, 'receive'); }}>
                            <FaCheckCircle size={12} /> Confirm Received & Refund
                          </button>
                        )}
                      </div>
                    )}
                    {!expanded && (r.returnTrackingNumber || r.trackingNumber) && (
                      <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginTop: 4 }}>
                        Tracking: {r.returnTrackingNumber || r.trackingNumber}
                      </div>
                    )}
                  </div>
                </div>

                {/* Expanded detail panel — openable/clickable for every status */}
                {expanded && (
                  <div id={`return-detail-${r._id}`} style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--td-border, rgba(0,0,0,0.08))', display: 'flex', flexDirection: 'column', gap: 12 }}>
                    {/* Return label — BUYER ONLY (server strips it for sellers) */}
                    {buyerSide && r.returnLabel && (
                      <div style={{ padding: 12, background: 'var(--td-info-light, rgba(33,150,243,0.08))', borderRadius: 'var(--td-radius-sm)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                          <FaTag size={13} style={{ color: 'var(--td-info)' }} />
                          <span style={{ fontWeight: 600, fontSize: 13 }}>Prepaid Return Label</span>
                          {r.labelCarrier && <span className="badge" style={{ background: 'rgba(33,150,243,0.1)', color: 'var(--td-info)', borderRadius: 20 }}>{r.labelCarrier}</span>}
                        </div>
                        <a href={r.returnLabel} target="_blank" rel="noopener noreferrer" className="btn btn-sm btn-primary" onClick={(e) => e.stopPropagation()}>
                          View / Print Return Label
                        </a>
                        {r.labelCost > 0 && <span style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginLeft: 10 }}>Label cost: {formatPrice(r.labelCost, returnCurrency)} (prepaid)</span>}
                      </div>
                    )}
                    {/* Return tracking — visible to BOTH buyer and seller */}
                    {(r.returnTrackingNumber || r.trackingNumber) && (
                      <div style={{ fontSize: 13 }}>
                        <span style={{ fontWeight: 600 }}>Return tracking number: </span>
                        <code style={{ background: 'rgba(0,0,0,0.04)', padding: '2px 8px', borderRadius: 4 }}>{r.returnTrackingNumber || r.trackingNumber}</code>
                      </div>
                    )}
                    {/* Buyer's photos, each with the capture time and whether
                        the server recorded it as a live capture. The seller
                        sees the same proof the fraud check used. */}
                    <ReturnCaptureProof
                      evidence={r.evidence}
                      images={r.images}
                      integrity={r.evidenceIntegrity}
                    />
                    {r.denialReason && (
                      <div style={{ fontSize: 13, color: 'var(--td-error)' }}>
                        <span style={{ fontWeight: 600 }}>Denial reason: </span>{r.denialReason}
                      </div>
                    )}
                    {r.description && (
                      <div style={{ fontSize: 13 }}>
                        <span style={{ fontWeight: 600 }}>Buyer description: </span>{r.description}
                      </div>
                    )}
                    {r.sellerResponse && (
                      <div style={{ fontSize: 13 }}>
                        <span style={{ fontWeight: 600 }}>Seller response: </span>{r.sellerResponse}
                      </div>
                    )}
                  </div>
                )}

              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default ReturnsCenter;