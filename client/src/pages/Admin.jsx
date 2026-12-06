import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useConfirm } from '../context/ConfirmContext';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'react-toastify';
import {
  getAdminDashboard,
  getAdminUsers,
  updateUserRole,
  suspendUser,
  unsuspendUser,
  getAdminListings,
  deleteAdminListing,
  getAdminReports,
  updateAdminReportStatus,
  getAdminTransactions,
  getAdminDispute,
  adminRefundTransaction,
  autoSuspendUsers,
  getPendingSellerVerifications,
  reviewSellerBadge,
  getInsuranceClaims,
  reviewInsuranceClaim,
  getSellerRiskQueue,
  reviewSellerRisk,
  getAdminIdentityVerifications,
  getAdminIdentityVerification,
  reviewAdminIdentityVerification,
  getAdminReinstatements,
  reviewAdminReinstatement,
  auditSettlements,
  reconcileSettlements,
  getAdminAuctionAccess,
  reviewAdminAuctionAccess,
} from '../services/api';
import { FaShieldAlt, FaUsers, FaList, FaFlag, FaExchangeAlt, FaSearch, FaTimes, FaCheck, FaBan, FaTrash, FaUserShield, FaIdCard, FaFileAlt, FaGavel } from 'react-icons/fa';
import { displayDate, formatPrice } from '../utils/helpers';
import { promptText } from '../services/native';
import useDialogA11y from '../hooks/useDialogA11y';
import ReturnCaptureProof from '../components/ReturnCaptureProof';

const ADMIN_TABS = ['dashboard', 'users', 'risk', 'identity', 'auction-access', 'listings', 'reports', 'transactions', 'verifications', 'insurance', 'settlements'];
const ADMIN_ONLY_TABS = ['risk', 'identity', 'auction-access', 'verifications', 'insurance'];

const Admin = () => {
  const { user } = useAuth();
  const confirmDialog = useConfirm();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // The URL names the section, so a link like /admin?tab=reports opens the
  // reports queue for a colleague, survives a reload and works with Back.
  // Anything unknown — or admin-only for a moderator — falls back to the
  // dashboard instead of rendering a section the role may not use.
  const requestedTab = searchParams.get('tab');
  const canUse = (id) => ADMIN_TABS.includes(id) && (user?.role === 'admin' || !ADMIN_ONLY_TABS.includes(id));
  const activeTab = canUse(requestedTab) ? requestedTab : 'dashboard';
  const [settlementAudit, setSettlementAudit] = useState(null);
  const [settlementLoading, setSettlementLoading] = useState(false);
  const [dashboard, setDashboard] = useState(null);
  const [users, setUsers] = useState([]);
  const [listings, setListings] = useState([]);
  const [reports, setReports] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [sellerVerifications, setSellerVerifications] = useState([]);
  const [insuranceClaims, setInsuranceClaims] = useState([]);
  const [sellerRisk, setSellerRisk] = useState([]);
  const [riskOrderLimit, setRiskOrderLimit] = useState(5);
  const [auctionAccessRequests, setAuctionAccessRequests] = useState([]);
  const [auctionAccessFilter, setAuctionAccessFilter] = useState('pending');
  const [auctionAccessDecision, setAuctionAccessDecision] = useState(null);
  const [identityVerifications, setIdentityVerifications] = useState([]);
  const [reinstatements, setReinstatements] = useState([]);
  const [reinstatementFilter, setReinstatementFilter] = useState('pending');
  const [reinstatementActionId, setReinstatementActionId] = useState('');
  const [identityDetail, setIdentityDetail] = useState(null);
  // Support's dispute view: the disputed order plus the buyer's live capture
  // proof for the return behind it.
  const [disputeDetail, setDisputeDetail] = useState(null);
  const [disputeLoading, setDisputeLoading] = useState('');
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const tabRefs = useRef({});

  useEffect(() => {
    if (!user || (user.role !== 'admin' && user.role !== 'moderator')) {
      navigate('/login');
      return;
    }
    fetchData();
  }, [user, navigate, activeTab, page, reinstatementFilter, auctionAccessFilter]); // eslint-disable-line

  const fetchData = async () => {
    setLoading(true);
    try {
      if (activeTab === 'dashboard') {
        const res = await getAdminDashboard();
        setDashboard(res.data);
      } else if (activeTab === 'users') {
        const res = await getAdminUsers({ search, page, limit: 20 });
        setUsers(res.data.users || []);
      } else if (activeTab === 'listings') {
        const res = await getAdminListings({ page, limit: 20 });
        setListings(res.data.listings || []);
      } else if (activeTab === 'reports') {
        const res = await getAdminReports({ page, limit: 20 });
        setReports(res.data.reports || []);
      } else if (activeTab === 'transactions') {
        const res = await getAdminTransactions({ page, limit: 20 });
        setTransactions(res.data.transactions || []);
      } else if (activeTab === 'verifications') {
        const res = await getPendingSellerVerifications();
        setSellerVerifications(res.data.badges || []);
      } else if (activeTab === 'insurance') {
        const res = await getInsuranceClaims({ status: 'pending', limit: 50 });
        setInsuranceClaims(res.data.claims || []);
      } else if (activeTab === 'settlements') {
        const res = await auditSettlements();
        setSettlementAudit(res.data);
      } else if (activeTab === 'risk') {
        const res = await getSellerRiskQueue({ page, limit: 20 });
        setSellerRisk(res.data.sellers || []);
        setRiskOrderLimit(res.data.probationOrderLimit || 5);
      } else if (activeTab === 'auction-access') {
        const res = await getAdminAuctionAccess({ status: auctionAccessFilter });
        setAuctionAccessRequests(res.data.requests || []);
      } else if (activeTab === 'identity') {
        const [verificationRes, reinstatementRes] = await Promise.all([
          getAdminIdentityVerifications({ status: 'pending', limit: 50 }),
          getAdminReinstatements({ status: reinstatementFilter, limit: 50 }),
        ]);
        setIdentityVerifications(verificationRes.data.verifications || []);
        setReinstatements(reinstatementRes.data.requests || []);
      }
    } catch (error) {
      console.error('Admin fetch error:', error);
      toast.error('Could not load admin data');
    } finally {
      setLoading(false);
    }
  };

  const handleRoleChange = async (userId, role, name, previousRole, selectEl) => {
    const ok = await confirmDialog({
      title: 'Change user role?',
      message: `${name || 'This user'} will become ${role}. This changes what they can see and do.`,
      confirmLabel: 'Change role',
      danger: role === 'admin',
    });
    // A controlled <select> only repaints when React re-renders, and cancelling
    // changes no state — so put the user's real role back explicitly, both when
    // the dialog is dismissed and when the write fails.
    const restoreRole = () => { if (selectEl) selectEl.value = previousRole; };
    if (!ok) {
      restoreRole();
      return;
    }
    try {
      await updateUserRole(userId, role);
      toast.success(`Role updated to ${role}`);
      fetchData();
    } catch (error) {
      restoreRole();
      toast.error(error.response?.data?.message || 'Could not update the role');
    }
  };

  const handleSuspend = async (userId, name) => {
    const ok = await confirmDialog({
      title: 'Suspend this user?',
      message: `${name || 'This user'} will lose access immediately. Transactions and payouts are unaffected.`,
      confirmLabel: 'Suspend',
      danger: true,
    });
    if (!ok) return;
    try {
      await suspendUser(userId);
      toast.success(`${name || 'User'} suspended`);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not suspend the user');
    }
  };

  const handleUnsuspend = async (userId, name) => {
    const ok = await confirmDialog({
      title: 'Restore this user?',
      message: `${name || 'This user'} will regain access with their previous role.`,
      confirmLabel: 'Restore access',
    });
    if (!ok) return;
    try {
      await unsuspendUser(userId);
      toast.success(`${name || 'User'} restored`);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not restore the user');
    }
  };

  const handleDeleteListing = async (listingId) => {
    const ok = await confirmDialog({
      title: 'Delete listing?',
      message: 'Are you sure you want to delete this listing?',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteAdminListing(listingId);
      toast.success('Listing deleted');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not delete the listing');
    }
  };

  const handleResolveReport = async (reportId, status) => {
    const resolving = status === 'resolved';
    const ok = await confirmDialog({
      title: resolving ? 'Resolve this report?' : 'Dismiss this report?',
      message: resolving
        ? 'The report will be marked resolved. The listing stays live.'
        : 'The report will be dismissed. The listing stays live.',
      confirmLabel: resolving ? 'Resolve' : 'Dismiss',
      danger: !resolving,
    });
    if (!ok) return;
    try {
      await updateAdminReportStatus(reportId, status);
      toast.success(resolving ? 'Report resolved' : 'Report dismissed');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not update the report');
    }
  };

  const handleOpenDispute = async (transactionId) => {
    setDisputeLoading(transactionId);
    try {
      const res = await getAdminDispute(transactionId);
      setDisputeDetail(res.data);
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not load this dispute');
    } finally {
      setDisputeLoading('');
    }
  };

  const DISPUTE_STATUSES = ['disputed', 'dispute_resolved', 'chargeback_open', 'chargeback_won', 'chargeback_lost'];
  const isDisputeRow = (t) => DISPUTE_STATUSES.includes(t.status) || Boolean(t.dispute?.reason || t.dispute?.filedAt);

  const handleRefund = async (transactionId) => {
    const ok = await confirmDialog({
      title: 'Force refund?',
      message: 'Force refund this transaction? This cannot be undone.',
      confirmLabel: 'Force Refund',
      danger: true,
    });
    if (!ok) return;
    try {
      await adminRefundTransaction(transactionId);
      toast.success('Refund issued');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not issue the refund');
    }
  };

  const reviewingBadgeRef = useRef(new Set());
  const handleReviewSellerBadge = async (userId, decision) => {
    // A fast double click used to send two decisions for the same seller.
    const key = `${userId}:${decision}`;
    if (reviewingBadgeRef.current.has(key)) return;
    reviewingBadgeRef.current.add(key);
    try {
      await reviewSellerBadge(userId, {
        decision,
        ...(decision === 'reject' ? { reason: 'Verification requirements were not met' } : {}),
      });
      toast.success(decision === 'approve' ? 'Seller verification approved' : 'Seller verification rejected');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to review seller verification');
    } finally {
      reviewingBadgeRef.current.delete(key);
    }
  };

  const handleAutoSuspend = async () => {
    const ok = await confirmDialog({
      title: 'Auto-suspend users?',
      message: 'Auto-suspend all users with 3+ strikes?',
      confirmLabel: 'Auto-Suspend',
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await autoSuspendUsers();
      toast.success(res.data.message);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not auto-suspend users');
    }
  };

  const openAuctionAccessReview = async (request, decision) => {
    const approving = decision === 'approve';
    const revoking = decision === 'revoke';
    const ok = await confirmDialog({
      title: approving ? 'Enable auction access?' : revoking ? 'Revoke auction access?' : 'Decline this application?',
      message: approving
        ? `This enables auction creation for ${request.seller?.name || 'this seller'}. Their current record is checked again before access is granted.`
        : revoking
          ? `This disables new auctions for ${request.seller?.name || 'this seller'}. Existing auctions are not deleted.`
          : `${request.seller?.name || 'This seller'} will stay unable to create auctions and can apply again later.`,
      confirmLabel: 'Continue',
      danger: !approving,
    });
    if (!ok) return;
    setAuctionAccessDecision({ request, decision, note: '', saving: false, error: '' });
  };

  const submitAuctionAccessReview = async () => {
    if (!auctionAccessDecision) return;
    const { request, decision, note } = auctionAccessDecision;
    const approving = decision === 'approve';
    const revoking = decision === 'revoke';
    if (!approving && !note.trim()) {
      setAuctionAccessDecision((current) => ({ ...current, error: 'A reason is required' }));
      return;
    }

    setAuctionAccessDecision((current) => ({ ...current, saving: true, error: '' }));
    try {
      await reviewAdminAuctionAccess(request._id, { decision, note: note.trim() });
      toast.success(approving ? 'Auction access approved' : revoking ? 'Auction access revoked' : 'Application declined');
      setAuctionAccessDecision(null);
      fetchData();
    } catch (error) {
      setAuctionAccessDecision((current) => ({
        ...current,
        saving: false,
        error: error.response?.data?.message || 'Could not save the auction access decision',
      }));
    }
  };

  const handleSellerRiskReview = async (seller, decision) => {
    const reinstating = decision === 'reinstate';
    const ok = await confirmDialog({
      title: reinstating ? 'Reinstate this seller?' : 'Uphold the trust flag?',
      message: reinstating
        ? `${seller.name || 'This seller'} will be cleared and their hidden listings restored. Only do this after reviewing the buyer issue.`
        : `${seller.name || 'This seller'} will stay hidden and be marked as spam. This is not reversed automatically.`,
      confirmLabel: reinstating ? 'Reinstate seller' : 'Uphold flag',
      danger: !reinstating,
    });
    if (!ok) return;
    const answer = await promptText({ title: 'Review note (stored in the audit trail)', confirmLabel: 'Save note' });
    if (!answer.ok) return;
    const note = answer.value;
    try {
      const res = await reviewSellerRisk(seller._id, { decision, note });
      toast.success(res.data.message);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not save the review decision');
    }
  };

  const handleOpenIdentity = async (id) => {
    try {
      const res = await getAdminIdentityVerification(id);
      setIdentityDetail(res.data);
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not load verification');
    }
  };

  const handleIdentityReview = async (verification, decision) => {
    const answer = await promptText({
      title: decision === 'reject' ? 'Rejection reason (shown to the seller)' : 'Review note (stored in the audit trail)',
      confirmLabel: decision === 'reject' ? 'Reject' : 'Save note',
    });
    if (!answer.ok) return;
    const note = answer.value;
    if (decision === 'reject' && !note.trim()) {
      toast.error('A rejection reason is required');
      return;
    }
    try {
      const res = await reviewAdminIdentityVerification(verification._id, { decision, note: note.trim() });
      toast.success(res.data.message || 'Verification updated');
      setIdentityDetail(null);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not save the verification decision');
    }
  };

  const handleReinstatementReview = async (request, decision) => {
    if (decision === 'approve' && !request.canReinstate) {
      toast.error(request.reinstateBlockedReason || 'This request cannot be approved yet');
      return;
    }
    const ok = await confirmDialog({
      title: decision === 'approve' ? 'Reinstate this business?' : 'Decline this request?',
      message: decision === 'approve'
        ? 'The seller identity must already be approved. Their hidden listings will be restored.'
        : 'The seller stays hidden and can submit a new request with corrected documents.',
      confirmLabel: decision === 'approve' ? 'Reinstate' : 'Decline',
      danger: decision !== 'approve',
    });
    if (!ok) return;
    const answer = await promptText({ title: 'Decision note (shown to the seller)', confirmLabel: 'Save note' });
    if (!answer.ok) return;
    const note = answer.value;
    setReinstatementActionId(request._id);
    try {
      const res = await reviewAdminReinstatement(request._id, { decision, note });
      toast.success(res.data.message);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not save the reinstatement decision');
    } finally {
      setReinstatementActionId('');
    }
  };

  const handleInsuranceReview = async (policyId, status) => {
    const ok = await confirmDialog({
      title: status === 'approved' ? 'Approve insurance claim?' : 'Deny insurance claim?',
      message: status === 'approved'
        ? 'The payout (net of the premium) will be released to the seller.'
        : 'The seller will see the claim as denied.',
      confirmLabel: status === 'approved' ? 'Approve' : 'Deny',
      danger: status !== 'approved',
    });
    if (!ok) return;
    try {
      await reviewInsuranceClaim(policyId, { status });
      toast.success(status === 'approved' ? 'Insurance claim approved' : 'Insurance claim denied');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to review insurance claim');
    }
  };

  const handleRefreshSettlements = async () => {
    setSettlementLoading(true);
    try {
      const res = await auditSettlements();
      setSettlementAudit(res.data);
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to load the settlement audit');
    } finally {
      setSettlementLoading(false);
    }
  };

  const handleReconcileSettlements = async () => {
    const pending = settlementAudit?.held?.length ?? settlementAudit?.heldCount ?? 0;
    const ok = await confirmDialog({
      title: 'Pay the held settlement backlog?',
      message: `This runs the audit again with apply enabled and pays every provably withheld settlement${pending ? ` (${pending} pending)` : ''}. It moves real money and cannot be undone.`,
      confirmLabel: 'Pay held settlements',
      danger: true,
    });
    if (!ok) return;
    setSettlementLoading(true);
    try {
      const res = await reconcileSettlements();
      setSettlementAudit(res.data);
      toast.success('Settlement reconciliation complete');
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to reconcile settlements');
    } finally {
      setSettlementLoading(false);
    }
  };

  const auctionAccessDialog = useDialogA11y({
    isOpen: Boolean(auctionAccessDecision),
    onClose: () => { if (!auctionAccessDecision?.saving) setAuctionAccessDecision(null); },
    titleId: 'auction-access-decision-title',
  });

  const tabs = [
    { id: 'dashboard', label: 'Dashboard', icon: <FaShieldAlt /> },
    { id: 'users', label: 'Users', icon: <FaUsers /> },
    { id: 'risk', label: 'Seller risk', icon: <FaUserShield /> },
    { id: 'identity', label: 'Identity KYC', icon: <FaIdCard /> },
    { id: 'auction-access', label: 'Auction access', icon: <FaGavel /> },
    { id: 'listings', label: 'Listings', icon: <FaList /> },
    { id: 'reports', label: 'Reports', icon: <FaFlag /> },
    { id: 'transactions', label: 'Transactions', icon: <FaExchangeAlt /> },
    { id: 'verifications', label: 'Verifications', icon: <FaCheck /> },
    { id: 'insurance', label: 'Insurance', icon: <FaShieldAlt /> },
    { id: 'settlements', label: 'Settlements', icon: <FaExchangeAlt /> },
  ];

  const visibleTabs = tabs.filter(tab => !ADMIN_ONLY_TABS.includes(tab.id) || user?.role === 'admin');

  const selectTab = (id) => {
    const next = new URLSearchParams(searchParams);
    if (id === 'dashboard') next.delete('tab');
    else next.set('tab', id);
    const search = next.toString();
    setSearchParams(next, { replace: search === searchParams.toString() });
    setPage(1);
  };

  // Standard tabs pattern: one tab stop for the strip, arrows/Home/End move
  // between sections instead of forcing seven Tabs before the page content.
  const handleTabKeyDown = (event, index) => {
    let nextIndex = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % visibleTabs.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + visibleTabs.length) % visibleTabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = visibleTabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = visibleTabs[nextIndex];
    selectTab(nextTab.id);
    tabRefs.current[nextTab.id]?.focus();
  };

  if (!user || (user.role !== 'admin' && user.role !== 'moderator')) return null;

  return (
    <div className="page-container" style={{ maxWidth: 1100, margin: '0 auto' }}>
      <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <FaShieldAlt /> Admin Panel
      </h1>

      {/* Tab Navigation */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 'var(--td-space-lg)', flexWrap: 'wrap' }}>
        <div role="tablist" aria-label="Admin sections" style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 8, flex: 1 }}>
          {visibleTabs.map((tab, index) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => { tabRefs.current[tab.id] = el; }}
                type="button"
                role="tab"
                id={`admin-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls="admin-panel"
                tabIndex={selected ? 0 : -1}
                onClick={() => selectTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className={`btn ${selected ? 'btn-primary' : 'btn-outline'}`}
                style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}
              >
                {tab.icon} {tab.label}
              </button>
            );
          })}
        </div>
        {user.role === 'admin' && (
          <button type="button" onClick={handleAutoSuspend} className="btn btn-outline" style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--td-error)', marginBottom: 8 }}>
            <FaBan aria-hidden="true" /> Auto-Suspend
          </button>
        )}
      </div>

      {auctionAccessDecision && (
        <div className="modal-overlay" onClick={() => { if (!auctionAccessDecision.saving) setAuctionAccessDecision(null); }}>
          <div
            {...auctionAccessDialog.dialogProps}
            className="modal-content glass-card"
            onClick={(event) => event.stopPropagation()}
            style={{ maxWidth: 480, padding: 'var(--td-space-xl)', outline: 'none' }}
          >
            <h2 id="auction-access-decision-title" style={{ marginTop: 0, fontSize: 20 }}>
              {auctionAccessDecision.decision === 'approve' ? 'Enable auction access' : auctionAccessDecision.decision === 'revoke' ? 'Revoke auction access' : 'Decline application'}
            </h2>
            <p style={{ color: 'var(--td-text-secondary)', fontSize: 14 }}>
              {auctionAccessDecision.request.seller?.name || 'This seller'} · {auctionAccessDecision.request.seller?.email}
            </p>
            <label htmlFor="auction-access-decision-note" className="form-label">
              {auctionAccessDecision.decision === 'approve' ? 'Note (optional)' : 'Reason (shown to the seller)'}
            </label>
            <textarea
              id="auction-access-decision-note"
              className="form-input"
              rows={4}
              maxLength={1000}
              value={auctionAccessDecision.note}
              onChange={(event) => setAuctionAccessDecision((current) => ({ ...current, note: event.target.value, error: '' }))}
              disabled={auctionAccessDecision.saving}
              placeholder={auctionAccessDecision.decision === 'approve' ? 'Optional review note' : 'Explain the decision'}
              style={{ width: '100%', resize: 'vertical' }}
            />
            {auctionAccessDecision.error && (
              <p role="alert" style={{ color: 'var(--td-error)', fontSize: 13, marginBottom: 0 }}>{auctionAccessDecision.error}</p>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 'var(--td-space-md)' }}>
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => setAuctionAccessDecision(null)}
                disabled={auctionAccessDecision.saving}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={submitAuctionAccessReview} disabled={auctionAccessDecision.saving}>
                {auctionAccessDecision.saving ? 'Saving…' : auctionAccessDecision.decision === 'approve' ? 'Enable access' : auctionAccessDecision.decision === 'revoke' ? 'Revoke access' : 'Decline application'}
              </button>
            </div>
          </div>
        </div>
      )}

      <div role="tabpanel" id="admin-panel" aria-labelledby={`admin-tab-${activeTab}`}>
      {/* Dashboard Tab */}
      {activeTab === 'dashboard' && (
        <div>
          {loading ? (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 16 }}>
              {[...Array(5)].map((_, i) => <div key={i} className="skeleton" style={{ height: 100, borderRadius: 'var(--td-radius-lg)' }} />)}
            </div>
          ) : dashboard ? (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 16, marginBottom: 'var(--td-space-lg)' }}>
                <div className="glass-card" style={{ padding: 'var(--td-space-lg)', textAlign: 'center' }}>
                  <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>Total Users</div>
                  <div style={{ fontSize: 32, fontWeight: 800, color: 'var(--td-primary)' }}>{dashboard.stats.totalUsers}</div>
                </div>
                <div className="glass-card" style={{ padding: 'var(--td-space-lg)', textAlign: 'center' }}>
                  <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>Total Listings</div>
                  <div style={{ fontSize: 32, fontWeight: 800, color: 'var(--td-success)' }}>{dashboard.stats.totalListings}</div>
                </div>
                <div className="glass-card" style={{ padding: 'var(--td-space-lg)', textAlign: 'center' }}>
                  <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>Total Transactions</div>
                  <div style={{ fontSize: 32, fontWeight: 800, color: 'var(--td-info)' }}>{dashboard.stats.totalTransactions}</div>
                </div>
                <div className="glass-card" style={{ padding: 'var(--td-space-lg)', textAlign: 'center' }}>
                  <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>Pending Reports</div>
                  <div style={{ fontSize: 32, fontWeight: 800, color: 'var(--td-warning)' }}>{dashboard.stats.pendingReports?.length || 0}</div>
                </div>
                <div className="glass-card" style={{ padding: 'var(--td-space-lg)', textAlign: 'center' }}>
                  <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>Total Commission</div>
                  <div style={{ fontSize: 32, fontWeight: 800, color: 'var(--td-primary)' }}>{formatPrice(dashboard.stats.totalCommission || 0, 'USD')}</div>
                </div>
              </div>

              {/* Recent Transactions */}
              <div className="glass-card" style={{ marginBottom: 'var(--td-space-lg)' }}>
                <div style={{ padding: 'var(--td-space-md) var(--td-space-lg)', borderBottom: '1px solid var(--td-border)', fontWeight: 700, fontSize: 16 }}>Recent Transactions</div>
                {dashboard.recentTransactions?.length === 0 ? (
                  <div className="empty-state" style={{ padding: 'var(--td-space-xl)' }}>
                    <h3>No transactions</h3>
                  </div>
                ) : (
                  dashboard.recentTransactions?.map((t, i) => (
                    <div key={i} style={{ padding: '12px var(--td-space-lg)', borderBottom: '1px solid var(--td-border-light)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 14 }}>
                      <div>
                        <strong>{t.buyer?.name || 'Unknown'}</strong> → <strong>{t.seller?.name || 'Unknown'}</strong>
                        <span style={{ color: 'var(--td-text-tertiary)', marginLeft: 8 }}>{t.listing?.title}</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <span style={{ fontWeight: 600 }}>{formatPrice(t.paymentBreakdown?.totalPaid, t.currency || 'USD')}</span>
                        <span className={`badge badge-${t.status === 'completed' ? 'success' : t.status === 'paid' ? 'info' : t.status === 'refunded' ? 'error' : 'warning'}`}>{t.status}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Pending Reports */}
              {dashboard.pendingReports?.length > 0 && (
                <div className="glass-card">
                  <div style={{ padding: 'var(--td-space-md) var(--td-space-lg)', borderBottom: '1px solid var(--td-border)', fontWeight: 700, fontSize: 16 }}>Pending Reports</div>
                  {dashboard.pendingReports.map((r, i) => (
                    <div key={i} style={{ padding: '12px var(--td-space-lg)', borderBottom: '1px solid var(--td-border-light)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 14 }}>
                      <div>
                        <strong>{r.reporter?.name}</strong> reported <strong>{r.listing?.title}</strong>
                        <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{r.reason}</div>
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button onClick={() => handleResolveReport(r._id, 'resolved')} aria-label="Resolve report" className="btn btn-sm" style={{ background: 'rgba(0,200,83,0.1)', color: 'var(--td-success)', border: 'none' }}><FaCheck /></button>
                        <button onClick={() => handleResolveReport(r._id, 'dismissed')} aria-label="Dismiss report" className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}><FaTimes /></button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="empty-state"><h2>Failed to load dashboard</h2></div>
          )}
        </div>
      )}

      {/* Users Tab */}
      {activeTab === 'users' && (
        <div>
          <div style={{ display: 'flex', gap: 12, marginBottom: 'var(--td-space-md)' }}>
            <input
              type="text"
              aria-label="Search users by name or email"
              placeholder="Search users by name or email..."
              value={search}
              onChange={e => { setSearch(e.target.value); setPage(1); }}
              className="input"
              style={{ flex: 1 }}
            />
            <button onClick={fetchData} className="btn btn-primary" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><FaSearch /> Search</button>
          </div>
          {loading ? (
            <div className="skeleton" style={{ height: 200, borderRadius: 'var(--td-radius-lg)' }} />
          ) : (
            <div className="glass-card" style={{ overflow: 'hidden' }}>
              <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <caption className="sr-only">Admin users</caption>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Name</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Email</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Role</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Strikes</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {users.length === 0 ? (
                    <tr><td colSpan={5} style={{ padding: 32, textAlign: 'center', color: 'var(--td-text-tertiary)' }}>No users found</td></tr>
                  ) : (
                    users.map((u, i) => (
                      <tr key={u._id} style={{ borderBottom: '1px solid var(--td-border-light)', background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.02)' }}>
                        <td style={{ padding: '12px 16px' }}>{u.name}</td>
                        <td style={{ padding: '12px 16px', color: 'var(--td-text-tertiary)' }}>{u.email}</td>
                        <td style={{ padding: '12px 16px' }}>
                          <span className={`badge badge-${u.role === 'admin' ? 'primary' : u.role === 'suspended' ? 'error' : u.role === 'moderator' ? 'info' : 'success'}`}>
                            {u.role}
                          </span>
                        </td>
                        <td style={{ padding: '12px 16px' }}>{u.stats?.strikes || 0}</td>
                        <td style={{ padding: '12px 16px' }}>
                          <div style={{ display: 'flex', gap: 6 }}>
                            {user.role === 'admin' && u.role !== 'admin' && (
                              <>
                                <select
                                  aria-label={`Role for ${u.name || u.email || 'user'}`}
                                  value={u.role}
                                  onChange={e => handleRoleChange(u._id, e.target.value, u.name || u.email, u.role, e.target)}
                                  className="input"
                                  style={{ width: 110, fontSize: 12, padding: '4px 8px' }}
                                >
                                  <option value="user">user</option>
                                  <option value="moderator">moderator</option>
                                  <option value="legal_counsel">legal_counsel</option>
                                  <option value="admin">admin</option>
                                </select>
                                {u.role !== 'suspended' ? (
                                  <button type="button" onClick={() => handleSuspend(u._id, u.name || u.email)} aria-label={`Suspend ${u.name || u.email || 'user'}`} className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}>
                                    <FaBan size={12} />
                                  </button>
                                ) : (
                                  <button type="button" onClick={() => handleUnsuspend(u._id, u.name || u.email)} aria-label={`Unsuspend ${u.name || u.email || 'user'}`} className="btn btn-sm" style={{ background: 'rgba(0,200,83,0.1)', color: 'var(--td-success)', border: 'none' }}>
                                    <FaCheck size={12} />
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Listings Tab */}
      {activeTab === 'listings' && (
        <div>
          {loading ? (
            <div className="skeleton" style={{ height: 200, borderRadius: 'var(--td-radius-lg)' }} />
          ) : (
            <div className="glass-card" style={{ overflow: 'hidden' }}>
              <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <caption className="sr-only">Admin listings</caption>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Title</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Seller</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Price</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Status</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {listings.length === 0 ? (
                    <tr><td colSpan={5} style={{ padding: 32, textAlign: 'center', color: 'var(--td-text-tertiary)' }}>No listings found</td></tr>
                  ) : (
                    listings.map((l, i) => (
                      <tr key={l._id} style={{ borderBottom: '1px solid var(--td-border-light)', background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.02)' }}>
                        <td style={{ padding: '12px 16px' }}>{l.title}</td>
                        <td style={{ padding: '12px 16px', color: 'var(--td-text-tertiary)' }}>{l.seller?.name || 'Unknown'}</td>
                        <td style={{ padding: '12px 16px', fontWeight: 600 }}>{formatPrice(l.price, l.currency || 'USD')}</td>
                        <td style={{ padding: '12px 16px' }}>
                          <span className={`badge badge-${l.sold ? 'error' : 'success'}`}>{l.sold ? 'Sold' : 'Active'}</span>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <button onClick={() => handleDeleteListing(l._id)} className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}>
                            <FaTrash size={12} /> Delete
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Reports Tab */}
      {activeTab === 'reports' && (
        <div>
          {loading ? (
            <div className="skeleton" style={{ height: 200, borderRadius: 'var(--td-radius-lg)' }} />
          ) : (
            <div className="glass-card" style={{ overflow: 'hidden' }}>
              <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <caption className="sr-only">Admin listing reports</caption>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Reporter</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Listing</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Reason</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Status</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {reports.length === 0 ? (
                    <tr><td colSpan={5} style={{ padding: 32, textAlign: 'center', color: 'var(--td-text-tertiary)' }}>No reports found</td></tr>
                  ) : (
                    reports.map((r, i) => (
                      <tr key={r._id} style={{ borderBottom: '1px solid var(--td-border-light)', background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.02)' }}>
                        <td style={{ padding: '12px 16px' }}>{r.reporter?.name || 'Unknown'}</td>
                        <td style={{ padding: '12px 16px' }}>{r.listing?.title || 'Unknown'}</td>
                        <td style={{ padding: '12px 16px', color: 'var(--td-text-tertiary)' }}>{r.reason}</td>
                        <td style={{ padding: '12px 16px' }}>
                          <span className={`badge badge-${r.status === 'resolved' ? 'success' : r.status === 'dismissed' ? 'warning' : 'info'}`}>{r.status}</span>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          {r.status === 'pending' && (
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button onClick={() => handleResolveReport(r._id, 'resolved')} className="btn btn-sm" style={{ background: 'rgba(0,200,83,0.1)', color: 'var(--td-success)', border: 'none' }}><FaCheck /> Resolve</button>
                              <button onClick={() => handleResolveReport(r._id, 'dismissed')} className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}><FaTimes /> Dismiss</button>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Seller Verification Tab */}
      {activeTab === 'verifications' && (
        <div>
          {loading ? (
            <div className="skeleton" style={{ height: 200, borderRadius: 'var(--td-radius-lg)' }} />
          ) : (
            <div className="glass-card" style={{ overflow: 'hidden' }}>
              <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <caption className="sr-only">Pending seller verifications</caption>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Seller</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Country</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Requested</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {sellerVerifications.length === 0 ? (
                    <tr><td colSpan={4} style={{ padding: 32, textAlign: 'center', color: 'var(--td-text-tertiary)' }}>No pending verifications</td></tr>
                  ) : sellerVerifications.map((badge) => (
                    <tr key={badge._id} style={{ borderBottom: '1px solid var(--td-border-light)' }}>
                      <td style={{ padding: '12px 16px' }}>
                        <strong>{badge.userId?.name || 'Unknown seller'}</strong>
                        <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{badge.userId?.email}</div>
                      </td>
                      <td style={{ padding: '12px 16px' }}>{badge.userId?.country || '—'}</td>
                      <td style={{ padding: '12px 16px' }}>{badge.updatedAt ? new Date(badge.updatedAt).toLocaleDateString() : '—'}</td>
                      <td style={{ padding: '12px 16px' }}>
                        {user.role === 'admin' && (
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button onClick={() => handleReviewSellerBadge(badge.userId?._id, 'approve')} className="btn btn-sm" style={{ background: 'rgba(0,200,83,0.1)', color: 'var(--td-success)', border: 'none' }}><FaCheck /> Approve</button>
                            <button onClick={() => handleReviewSellerBadge(badge.userId?._id, 'reject')} className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}><FaTimes /> Reject</button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Insurance Claims Tab */}
      {activeTab === 'insurance' && (
        <div>
          {loading ? (
            <div className="skeleton" style={{ height: 200, borderRadius: 'var(--td-radius-lg)' }} />
          ) : (
            <div className="glass-card" style={{ overflow: 'hidden' }}>
              <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <caption className="sr-only">Pending insurance claims</caption>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Seller</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Item value</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Premium</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Reason</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {insuranceClaims.length === 0 ? (
                    <tr><td colSpan={5} style={{ padding: 32, textAlign: 'center', color: 'var(--td-text-tertiary)' }}>No pending insurance claims</td></tr>
                  ) : (
                    insuranceClaims.map((c, i) => (
                      <tr key={c._id} style={{ borderBottom: '1px solid var(--td-border-light)', background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.02)' }}>
                        <td style={{ padding: '12px 16px' }}>{c.seller?.name || 'Unknown'}</td>
                        <td style={{ padding: '12px 16px', fontWeight: 600 }}>{formatPrice(c.itemValue || 0, c.currency || 'USD')}</td>
                        <td style={{ padding: '12px 16px' }}>{formatPrice(c.premium || 0, c.currency || 'USD')}</td>
                        <td style={{ padding: '12px 16px', color: 'var(--td-text-tertiary)' }}>{c.claim?.reason || 'N/A'}</td>
                        <td style={{ padding: '12px 16px', display: 'flex', gap: 8 }}>
                          <button onClick={() => handleInsuranceReview(c._id, 'approved')} className="btn btn-sm btn-primary">
                            <FaCheck size={12} /> Approve
                          </button>
                          <button onClick={() => handleInsuranceReview(c._id, 'denied')} className="btn btn-sm btn-outline" style={{ color: 'var(--td-error)' }}>
                            <FaTimes size={12} /> Deny
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Seller risk / probation review Tab */}
      {activeTab === 'settlements' && (
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)' }}>
          <h3 style={{ marginTop: 0 }}>Settlement audit</h3>
          <p style={{ fontSize: 14, color: 'var(--td-text-secondary)' }}>
            Read-only inventory of payouts the ledger shows as withheld. Review it, then pay the provable backlog.
          </p>
          {loading && !settlementAudit ? (
            <div className="skeleton" style={{ height: 120, borderRadius: 'var(--td-radius-sm)' }} />
          ) : settlementAudit ? (
            <div style={{ display: 'grid', gap: 8, fontSize: 14, marginBottom: 16 }}>
              <div className="flex-between"><span>Checked</span><span style={{ fontWeight: 700 }}>{settlementAudit.checked ?? settlementAudit.scanned ?? 0}</span></div>
              <div className="flex-between"><span>Held payouts</span><span style={{ fontWeight: 700 }}>{settlementAudit.held?.length ?? settlementAudit.heldCount ?? 0}</span></div>
              <div className="flex-between"><span>Total held</span><span style={{ fontWeight: 700 }}>{settlementAudit.totalHeldAmount ?? settlementAudit.total ?? 0}</span></div>
              {Array.isArray(settlementAudit.held) && settlementAudit.held.length > 0 && (
                <ul style={{ margin: 0, paddingLeft: 20 }}>
                  {settlementAudit.held.slice(0, 20).map((row, i) => (
                    <li key={row.transactionId || row._id || i}>
                      {row.transactionId || row._id || 'transaction'} — {row.amount ?? row.heldAmount ?? '?'}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <p style={{ fontSize: 14 }}>No audit loaded.</p>
          )}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-warning" onClick={handleReconcileSettlements} disabled={settlementLoading}>
              {settlementLoading ? 'Reconciling…' : 'Pay held settlements'}
            </button>
            <button className="btn btn-outline" onClick={handleRefreshSettlements} disabled={settlementLoading}>
              {settlementLoading ? 'Refreshing…' : 'Refresh audit'}
            </button>
          </div>

          {/*
            Return settlements: steps that were claimed but never applied. The
            daily job emails these, but the queue must be visible here too — a
            deployment with no alert transport configured only logs and skips,
            and an email can be missed. One row means the buyer may already be
            refunded while the listing was never restocked and the seller was
            never clawed back: money the platform has paid and cannot collect.
          */}
          <div style={{ marginTop: 20, paddingTop: 16, borderTop: '1px solid var(--td-border)' }}>
            <h4 style={{ margin: '0 0 4px' }}>Stalled return settlements</h4>
            <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--td-text-secondary)' }}>
              Each row is a return whose settlement was claimed but never applied. The audit never re-runs a claimed step, so these need a manual decision.
            </p>
            {(() => {
              const returns = settlementAudit?.returnSettlements;
              const stalled = Array.isArray(returns?.stalled) ? returns.stalled : [];
              if (!returns) {
                return (
                  <p style={{ fontSize: 14, color: 'var(--td-text-tertiary)' }}>
                    The settlement report did not include a return-settlement audit.
                  </p>
                );
              }
              return (
                <>
                  <div style={{ display: 'grid', gap: 8, fontSize: 14, marginBottom: 12 }}>
                    <div className="flex-between"><span>Return settlements scanned</span><span style={{ fontWeight: 700 }}>{returns.scanned ?? 0}</span></div>
                    <div className="flex-between">
                      <span>Stalled (needs a human)</span>
                      <span style={{ fontWeight: 700, color: stalled.length ? 'var(--td-error)' : undefined }}>{stalled.length}</span>
                    </div>
                    <div className="flex-between"><span>Proved by records, stamp backfilled</span><span style={{ fontWeight: 700 }}>{returns.backfilled?.length ?? 0}</span></div>
                  </div>
                  {stalled.length === 0 ? (
                    <p style={{ fontSize: 14, color: 'var(--td-text-tertiary)' }}>No stalled return settlements.</p>
                  ) : (
                    <div style={{ overflowX: 'auto' }}>
                      <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                        <caption className="sr-only">Return settlements that were claimed but never applied</caption>
                        <thead>
                          <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                            <th scope="col" style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600 }}>Transaction</th>
                            <th scope="col" style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600 }}>Order status</th>
                            <th scope="col" style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600 }}>Unapplied steps</th>
                            <th scope="col" style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 600 }}>Blocker</th>
                          </tr>
                        </thead>
                        <tbody>
                          {stalled.map((row) => (
                            <tr key={row.transactionId} style={{ borderBottom: '1px solid var(--td-border-light)' }}>
                              <td style={{ padding: '10px 12px', fontFamily: 'monospace', wordBreak: 'break-all' }}>{row.transactionId}</td>
                              <td style={{ padding: '10px 12px' }}>{row.status || '—'}</td>
                              <td style={{ padding: '10px 12px' }}>{(row.steps || []).join(', ') || '—'}</td>
                              <td style={{ padding: '10px 12px', color: 'var(--td-text-tertiary)' }}>{(row.blockers || []).join(', ') || '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              );
            })()}
            {settlementAudit?.alertDelivery && !settlementAudit.alertDelivery.configured && (
              <p
                role="status"
                style={{ marginTop: 12, padding: '10px 12px', borderRadius: 'var(--td-radius-sm)', background: 'rgba(255,23,68,0.08)', color: 'var(--td-error)', fontSize: 13 }}
              >
                No alert delivery path is configured on this deployment, so the daily stalled-settlement alert only reaches the server log. Watch this panel, or set ALERT_EMAILS / ADMIN_EMAILS with an email API key, or ALERT_WEBHOOK_URL.
              </p>
            )}
          </div>
        </div>
      )}

      {activeTab === 'risk' && (
        <div>
          <div className="glass-card" style={{ padding: 'var(--td-space-md) var(--td-space-lg)', marginBottom: 'var(--td-space-md)' }}>
            <strong>New-seller probation</strong>
            <p style={{ margin: '6px 0 0', color: 'var(--td-text-tertiary)', fontSize: 14 }}>
              A buyer issue on any of a seller's first {riskOrderLimit} orders, or five buyer issues within the first 20 orders, automatically hides all listings and blocks new ones. Prefer reinstatement through a verified identity request on the Identity KYC tab.
            </p>
          </div>
          {loading ? (
            <div className="skeleton" style={{ height: 200, borderRadius: 'var(--td-radius-lg)' }} />
          ) : (
            <div className="glass-card" style={{ overflow: 'hidden' }}>
              <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <caption className="sr-only">Sellers under trust review</caption>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Seller</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Issue</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Order</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Hidden</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Flagged</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {sellerRisk.length === 0 ? (
                    <tr><td colSpan={6} style={{ padding: 32, textAlign: 'center', color: 'var(--td-text-tertiary)' }}>No sellers under trust review</td></tr>
                  ) : (
                    sellerRisk.map((seller, i) => (
                      <tr key={seller._id} style={{ borderBottom: '1px solid var(--td-border-light)', background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.02)' }}>
                        <td style={{ padding: '12px 16px' }}>
                          <div style={{ fontWeight: 600 }}>{seller.name || 'Unknown'}</div>
                          <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{seller.email}</div>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <div>{seller.moderation?.reason || 'manual review'}</div>
                          <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{seller.moderation?.review?.issueType || ''}</div>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          {seller.moderation?.review?.orderNumber || '—'} / {riskOrderLimit}
                        </td>
                        <td style={{ padding: '12px 16px' }}>{seller.hiddenListings || 0}</td>
                        <td style={{ padding: '12px 16px' }}>
                          {seller.moderation?.flaggedAt ? new Date(seller.moderation.flaggedAt).toLocaleDateString() : '—'}
                          <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{seller.moderation?.status}</div>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button onClick={() => handleSellerRiskReview(seller, 'reinstate')} className="btn btn-sm" style={{ background: 'rgba(0,200,83,0.1)', color: 'var(--td-success)', border: 'none' }}>
                              <FaCheck size={12} /> Reinstate
                            </button>
                            <button onClick={() => handleSellerRiskReview(seller, 'uphold')} className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}>
                              <FaBan size={12} /> Uphold
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Auction access Tab */}
      {activeTab === 'auction-access' && (
        <div>
          <div className="glass-card" style={{ padding: 'var(--td-space-md) var(--td-space-lg)', marginBottom: 'var(--td-space-md)' }}>
            <strong>Auction access review</strong>
            <p style={{ margin: '6px 0 0', color: 'var(--td-text-tertiary)', fontSize: 14 }}>
              Auction creation is disabled until you approve an application. Sellers qualify with at least 25 completed orders and fewer than 5 issue orders. Approval rechecks the live record, so a seller who no longer qualifies cannot be enabled from a stale application.
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 'var(--td-space-md)' }}>
            <label htmlFor="auction-access-filter" style={{ fontSize: 14, fontWeight: 600 }}>Status</label>
            <select
              id="auction-access-filter"
              className="input"
              value={auctionAccessFilter}
              onChange={(e) => setAuctionAccessFilter(e.target.value)}
              style={{ width: 150, fontSize: 14, padding: '7px 9px' }}
            >
              <option value="pending">Pending</option>
              <option value="approved">Approved</option>
              <option value="rejected">Declined</option>
              <option value="revoked">Revoked</option>
            </select>
          </div>

          {loading ? (
            <div className="skeleton" style={{ height: 200, borderRadius: 'var(--td-radius-lg)' }} />
          ) : (
            <div className="glass-card" style={{ overflowX: 'auto' }}>
              <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <caption className="sr-only">Seller auction access applications</caption>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Seller</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Completed</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Issues</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Applied / decided</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {auctionAccessRequests.length === 0 ? (
                    <tr><td colSpan={5} style={{ padding: 32, textAlign: 'center', color: 'var(--td-text-tertiary)' }}>No {auctionAccessFilter} auction access requests</td></tr>
                  ) : auctionAccessRequests.map((request, i) => {
                    const current = request.currentMetrics || {};
                    return (
                      <tr key={request._id} style={{ borderBottom: '1px solid var(--td-border-light)', background: i % 2 ? 'rgba(255,255,255,0.02)' : 'transparent' }}>
                        <td style={{ padding: '12px 16px' }}>
                          <div style={{ fontWeight: 600 }}>{request.seller?.name || 'Unknown seller'}</div>
                          <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{request.seller?.email}</div>
                          <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{request.seller?.country || '—'}</div>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <div>{current.completedOrders ?? request.completedOrders ?? 0} live</div>
                          <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{request.completedOrders ?? 0} at application</div>
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <div style={{ color: (current.issueOrders ?? request.issueOrders ?? 0) < 5 ? 'var(--td-success)' : 'var(--td-error)', fontWeight: 600 }}>
                            {current.issueOrders ?? request.issueOrders ?? 0} live
                          </div>
                          <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{request.issueOrders ?? 0} at application</div>
                          {request.currentMetrics && !request.currentlyEligible && (
                            <div style={{ color: 'var(--td-error)', fontSize: 12, marginTop: 4 }}>No longer meets requirements</div>
                          )}
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          <div>Applied {displayDate(request.appliedAt || request.createdAt)}</div>
                          {request.reviewedAt && <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>Decided {displayDate(request.reviewedAt)}</div>}
                          {request.decisionNote && <div style={{ fontSize: 12, marginTop: 4 }}>{request.decisionNote}</div>}
                        </td>
                        <td style={{ padding: '12px 16px' }}>
                          {request.status === 'pending' && (
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                onClick={() => openAuctionAccessReview(request, 'approve')}
                                className="btn btn-sm"
                                disabled={request.currentlyEligible === false}
                                title={request.currentlyEligible === false ? 'The seller no longer meets the requirements' : 'Enable auction creation'}
                                style={{ background: 'rgba(0,200,83,0.1)', color: 'var(--td-success)', border: 'none' }}
                              >
                                <FaCheck size={12} /> Approve
                              </button>
                              <button type="button" onClick={() => openAuctionAccessReview(request, 'reject')} className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}>
                                <FaTimes size={12} /> Decline
                              </button>
                            </div>
                          )}
                          {request.status === 'approved' && (
                            <button type="button" onClick={() => openAuctionAccessReview(request, 'revoke')} className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}>
                              <FaBan size={12} /> Revoke
                            </button>
                          )}
                          {request.status !== 'pending' && request.status !== 'approved' && (
                            <span className={`badge badge-${request.status === 'rejected' ? 'warning' : 'error'}`}>{request.status}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Identity KYC / reinstatement Tab */}
      {activeTab === 'identity' && (
        <div>
          <div className="glass-card" style={{ padding: 'var(--td-space-md) var(--td-space-lg)', marginBottom: 'var(--td-space-md)' }}>
            <strong>Identity verification and reinstatement</strong>
            <p style={{ margin: '6px 0 0', color: 'var(--td-text-tertiary)', fontSize: 14 }}>
              Identity documents are stored as private Cloudinary assets. Preview links are signed and expire after 15 minutes.
              Approve identity first, then decide the reinstatement request; approving restores only the listings moderation hid.
            </p>
          </div>

          {identityDetail && (
            <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-md)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <h2 style={{ margin: 0, fontSize: 18 }}>Verification detail</h2>
                <button className="btn btn-sm" onClick={() => setIdentityDetail(null)}><FaTimes /> Close</button>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12, marginTop: 12, fontSize: 14 }}>
                <div><strong>Seller</strong><div>{identityDetail.verification.seller?.name}</div><div style={{ color: 'var(--td-text-tertiary)' }}>{identityDetail.verification.seller?.email}</div></div>
                <div><strong>Legal name</strong><div>{identityDetail.verification.legalName}</div></div>
                <div><strong>Date of birth</strong><div>{identityDetail.verification.dateOfBirth ? new Date(identityDetail.verification.dateOfBirth).toLocaleDateString() : '—'}</div></div>
                <div><strong>Document type</strong><div>{identityDetail.verification.documentType}</div></div>
                <div><strong>Address</strong><div>{[identityDetail.verification.address?.street1, identityDetail.verification.address?.city, identityDetail.verification.address?.state, identityDetail.verification.address?.postalCode, identityDetail.verification.address?.country].filter(Boolean).join(', ')}</div></div>
                <div><strong>Submitted</strong><div>{identityDetail.verification.submittedAt ? new Date(identityDetail.verification.submittedAt).toLocaleString() : '—'}</div></div>
              </div>
              <h3 style={{ marginBottom: 6 }}>Documents</h3>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                {(identityDetail.verification.documents || []).map((doc) => (
                  <a
                    key={doc._id}
                    href={doc.url || '#'}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm"
                    style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}
                  >
                    <FaFileAlt size={12} /> {doc.kind.replace(/_/g, ' ')}
                    {doc.pages > 1 ? ` (page ${doc.page} of ${doc.pages})` : ''}
                  </a>
                ))}
                {(identityDetail.verification.documents || []).every((doc) => !doc.url) && (
                  <span style={{ color: 'var(--td-text-tertiary)', fontSize: 13 }}>
                    No preview link available. Check Cloudinary configuration.
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 16 }}>
                <button className="btn btn-sm" onClick={() => handleIdentityReview(identityDetail.verification, 'approve')} style={{ background: 'rgba(0,200,83,0.1)', color: 'var(--td-success)', border: 'none' }}>
                  <FaCheck size={12} /> Approve identity
                </button>
                <button className="btn btn-sm" onClick={() => handleIdentityReview(identityDetail.verification, 'needs_more_info')} style={{ border: 'none' }}>
                  Request more information
                </button>
                <button className="btn btn-sm" onClick={() => handleIdentityReview(identityDetail.verification, 'reject')} style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}>
                  <FaBan size={12} /> Reject
                </button>
              </div>
            </div>
          )}

          <h2 style={{ fontSize: 18, margin: '0 0 10px' }}>Identity submissions awaiting review</h2>
          {loading ? (
            <div className="skeleton" style={{ height: 160, borderRadius: 'var(--td-radius-lg)' }} />
          ) : (
            <div className="glass-card" style={{ overflow: 'hidden', marginBottom: 'var(--td-space-lg)' }}>
              <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <caption className="sr-only">Pending identity verifications</caption>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Seller</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Legal name</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Documents</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Submitted</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {identityVerifications.length === 0 ? (
                    <tr><td colSpan={5} style={{ padding: 28, textAlign: 'center', color: 'var(--td-text-tertiary)' }}>No identity submissions waiting</td></tr>
                  ) : identityVerifications.map((item, i) => (
                    <tr key={item._id} style={{ borderBottom: '1px solid var(--td-border-light)', background: i % 2 ? 'rgba(255,255,255,0.02)' : 'transparent' }}>
                      <td style={{ padding: '12px 16px' }}>
                        <div style={{ fontWeight: 600 }}>{item.seller?.name || 'Unknown'}</div>
                        <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{item.seller?.email}</div>
                      </td>
                      <td style={{ padding: '12px 16px' }}>{item.legalName}</td>
                      <td style={{ padding: '12px 16px' }}>{item.documentCount} file(s) · attempt {item.submissionCount}</td>
                      <td style={{ padding: '12px 16px' }}>{item.submittedAt ? new Date(item.submittedAt).toLocaleDateString() : '—'}</td>
                      <td style={{ padding: '12px 16px' }}>
                        <button className="btn btn-sm" onClick={() => handleOpenIdentity(item._id)}>Review documents</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', margin: '0 0 10px' }}>
            <h2 style={{ fontSize: 18, margin: 0 }}>Reinstatement requests</h2>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              Status
              <select
                aria-label="Filter reinstatement requests"
                className="input"
                value={reinstatementFilter}
                onChange={(e) => { setReinstatementFilter(e.target.value); setPage(1); }}
                style={{ width: 130, fontSize: 13, padding: '6px 8px' }}
              >
                <option value="pending">Pending</option>
                <option value="approved">Approved</option>
                <option value="rejected">Rejected</option>
                <option value="cancelled">Withdrawn</option>
              </select>
            </label>
          </div>
          {loading ? (
            <div className="skeleton" style={{ height: 160, borderRadius: 'var(--td-radius-lg)' }} />
          ) : (
            <div className="glass-card" style={{ overflow: 'hidden' }}>
              <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <caption className="sr-only">{reinstatementFilter} seller reinstatement requests</caption>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Seller</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Identity</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Flag</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Requested</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {reinstatements.length === 0 ? (
                    <tr><td colSpan={5} style={{ padding: 28, textAlign: 'center', color: 'var(--td-text-tertiary)' }}>No {reinstatementFilter} reinstatement requests</td></tr>
                  ) : reinstatements.map((item, i) => (
                    <tr key={item._id} style={{ borderBottom: '1px solid var(--td-border-light)', background: i % 2 ? 'rgba(255,255,255,0.02)' : 'transparent' }}>
                      <td style={{ padding: '12px 16px' }}>
                        <div style={{ fontWeight: 600 }}>{item.seller?.name || 'Unknown'}</div>
                        <div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{item.seller?.email}</div>
                        {item.message && <div style={{ fontSize: 12, marginTop: 4 }}>{item.message}</div>}
                      </td>
                      <td style={{ padding: '12px 16px' }}>
                        {item.verification?.status || 'missing'}
                        {item.verification?._id && (
                          <button className="btn btn-sm" style={{ display: 'block', marginTop: 4 }} onClick={() => handleOpenIdentity(item.verification._id)}>
                            Open KYC
                          </button>
                        )}
                      </td>
                      <td style={{ padding: '12px 16px' }}>{item.seller?.moderation?.reason || item.seller?.moderation?.status || '—'}</td>
                      <td style={{ padding: '12px 16px' }}>{displayDate(item.createdAt)}</td>
                      <td style={{ padding: '12px 16px' }}>
                        {item.status === 'pending' ? (
                          <>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <button
                                onClick={() => handleReinstatementReview(item, 'approve')}
                                className="btn btn-sm"
                                disabled={!item.canReinstate || reinstatementActionId === item._id}
                                title={item.reinstateBlockedReason || 'Approve the seller identity first'}
                                style={{ background: item.canReinstate ? 'rgba(0,200,83,0.1)' : undefined, color: item.canReinstate ? 'var(--td-success)' : undefined, border: 'none' }}
                              >
                                <FaCheck size={12} /> Reinstate
                              </button>
                              <button
                                onClick={() => handleReinstatementReview(item, 'reject')}
                                className="btn btn-sm"
                                disabled={reinstatementActionId === item._id}
                                style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}
                              >
                                <FaBan size={12} /> Decline
                              </button>
                            </div>
                            {!item.canReinstate && (
                              <div style={{ marginTop: 6, fontSize: 12, color: 'var(--td-text-tertiary)' }}>
                                {item.reinstateBlockedReason}
                              </div>
                            )}
                          </>
                        ) : (
                          <div>
                            <span className={`badge badge-${item.status === 'approved' ? 'success' : item.status === 'rejected' ? 'error' : 'warning'}`}>
                              {item.status}
                            </span>
                            {item.reviewedAt && (
                              <div style={{ marginTop: 4, fontSize: 12, color: 'var(--td-text-tertiary)' }}>
                                Decided {displayDate(item.reviewedAt)}
                              </div>
                            )}
                            {item.decisionNote && (
                              <div style={{ marginTop: 4, fontSize: 12 }}>{item.decisionNote}</div>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Transactions Tab */}
      {activeTab === 'transactions' && (
        <div>
          {loading ? (
            <div className="skeleton" style={{ height: 200, borderRadius: 'var(--td-radius-lg)' }} />
          ) : (
            <div className="glass-card" style={{ overflow: 'hidden' }}>
              <table tabIndex={0} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <caption className="sr-only">Admin transactions</caption>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--td-border)' }}>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Buyer</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Seller</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Item</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Amount</th>
                    <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Status</th>
                    {user.role === 'admin' && <th scope="col" style={{ padding: '12px 16px', textAlign: 'left', fontWeight: 600 }}>Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {transactions.length === 0 ? (
                    <tr><td colSpan={6} style={{ padding: 32, textAlign: 'center', color: 'var(--td-text-tertiary)' }}>No transactions found</td></tr>
                  ) : (
                    transactions.map((t, i) => (
                      <tr key={t._id} style={{ borderBottom: '1px solid var(--td-border-light)', background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.02)' }}>
                        <td style={{ padding: '12px 16px' }}>{t.buyer?.name || 'Unknown'}</td>
                        <td style={{ padding: '12px 16px' }}>{t.seller?.name || 'Unknown'}</td>
                        <td style={{ padding: '12px 16px', color: 'var(--td-text-tertiary)' }}>{t.listing?.title || 'N/A'}</td>
                        <td style={{ padding: '12px 16px', fontWeight: 600 }}>{formatPrice(t.paymentBreakdown?.totalPaid || t.itemPrice || 0, t.currency || 'USD')}</td>
                        <td style={{ padding: '12px 16px' }}>
                          <span className={`badge badge-${t.status === 'completed' ? 'success' : t.status === 'paid' ? 'info' : t.status === 'refunded' ? 'error' : 'warning'}`}>{t.status}</span>
                        </td>
                        {user.role === 'admin' && (
                          <td style={{ padding: '12px 16px' }}>
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            {isDisputeRow(t) && (
                              <button
                                onClick={() => handleOpenDispute(t._id)}
                                className="btn btn-sm btn-outline"
                                aria-label={`View dispute and capture proof for ${t.listing?.title || 'this order'}`}
                                disabled={disputeLoading === t._id}
                              >
                                <FaFileAlt size={12} /> {disputeLoading === t._id ? 'Loading…' : 'View dispute'}
                              </button>
                            )}
                            {t.status !== 'refunded' && (
                              <button onClick={() => handleRefund(t._id)} className="btn btn-sm" style={{ background: 'rgba(255,23,68,0.1)', color: 'var(--td-error)', border: 'none' }}>
                                <FaBan size={12} /> Force Refund
                              </button>
                            )}
                            </div>
                          </td>
                        )}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      </div>
          {disputeDetail && (
            <div className="modal-overlay" onClick={() => setDisputeDetail(null)}>
              <div
                className="modal-content glass-card"
                role="dialog"
                aria-modal="true"
                aria-labelledby="admin-dispute-title"
                onClick={(e) => e.stopPropagation()}
                style={{ maxWidth: 680, width: '100%', maxHeight: '86vh', overflowY: 'auto' }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 12 }}>
                  <h2 id="admin-dispute-title" style={{ fontSize: 18, margin: 0 }}>
                    Dispute — {disputeDetail.transaction?.listing?.title || 'Order'}
                  </h2>
                  <button className="btn btn-sm" onClick={() => setDisputeDetail(null)} aria-label="Close dispute details">
                    <FaTimes /> Close
                  </button>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10, fontSize: 13, marginBottom: 14 }}>
                  <div><strong>Status</strong><div>{disputeDetail.transaction?.status || '—'}</div></div>
                  <div><strong>Buyer</strong><div>{disputeDetail.transaction?.buyer?.name || '—'}</div><div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{disputeDetail.transaction?.buyer?.email || ''}</div></div>
                  <div><strong>Seller</strong><div>{disputeDetail.transaction?.seller?.name || '—'}</div><div style={{ color: 'var(--td-text-tertiary)', fontSize: 12 }}>{disputeDetail.transaction?.seller?.email || ''}</div></div>
                  <div><strong>Amount</strong><div>{formatPrice(disputeDetail.transaction?.amount || 0, disputeDetail.transaction?.currency || 'USD')}</div></div>
                </div>

                <div style={{ fontSize: 13, marginBottom: 14 }}>
                  <div><strong>Dispute reason:</strong> {disputeDetail.transaction?.dispute?.reason || 'Not recorded'}</div>
                  {disputeDetail.transaction?.dispute?.filedAt && (
                    <div style={{ color: 'var(--td-text-tertiary)' }}>
                      Filed {displayDate(disputeDetail.transaction.dispute.filedAt)}
                      {disputeDetail.transaction.dispute.responseDeadline ? ` · response due ${displayDate(disputeDetail.transaction.dispute.responseDeadline)}` : ''}
                    </div>
                  )}
                  {disputeDetail.transaction?.dispute?.resolution && (
                    <div><strong>Resolution:</strong> {disputeDetail.transaction.dispute.resolution}</div>
                  )}
                </div>

                <h3 style={{ fontSize: 15, margin: '0 0 8px' }}>Buyer&apos;s photos</h3>
                {(() => {
                  const ret = disputeDetail.return;
                  const hasPhotos = Boolean(ret && ((ret.evidence && ret.evidence.length > 0) || (ret.images && ret.images.length > 0)));
                  if (!ret) {
                    return <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)', margin: 0 }}>No return is attached to this dispute.</p>;
                  }
                  return (
                    <>
                      <p style={{ fontSize: 12, color: 'var(--td-text-tertiary)', margin: '0 0 8px' }}>
                        Return {ret.status} · {ret.reason || 'no reason recorded'}{ret.description ? ` · “${ret.description}”` : ''}
                      </p>
                      {hasPhotos ? (
                        <ReturnCaptureProof evidence={ret.evidence} images={ret.images} integrity={ret.evidenceIntegrity} />
                      ) : (
                        <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)', margin: 0 }}>The return behind this dispute has no photos.</p>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>
          )}
    </div>
  );
};

export default Admin;