import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { FaStore, FaPlus, FaUsers, FaPercentage, FaChartLine, FaUserPlus } from 'react-icons/fa';
import { toast } from 'react-toastify';
import api from '../services/api';
import useDialogA11y from '../hooks/useDialogA11y';

const Vendors = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [vendors, setVendors] = useState([]);
  const [userListings, setUserListings] = useState([]);
  const [showCreate, setShowCreate] = useState(false);
  const [selectedListing, setSelectedListing] = useState('');
  const [creating, setCreating] = useState(false);
  const [manageVendor, setManageVendor] = useState(null);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteCommission, setInviteCommission] = useState('10');
  const [inviting, setInviting] = useState(false);
  const [memberCommissions, setMemberCommissions] = useState({});
  const [savingMember, setSavingMember] = useState('');
  const [removingMember, setRemovingMember] = useState('');
  const { dialogProps } = useDialogA11y({
    isOpen: Boolean(manageVendor),
    onClose: () => setManageVendor(null),
    titleId: 'vendors-manage-title',
  });

  useEffect(() => {
    if (!user) {
      navigate('/login');
      return;
    }
    fetchData();
  }, [user, navigate]);

  const fetchData = async () => {
    setLoading(true);
    try {
      const [vendorsRes, listingsRes] = await Promise.all([
        api.get('/vendors'),
        api.get('/users/me/listings'),
      ]);
      setVendors(Array.isArray(vendorsRes.data) ? vendorsRes.data : []);
      setUserListings(Array.isArray(listingsRes.data) ? listingsRes.data : (listingsRes.data?.listings || []));
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to load vendor listings');
    } finally {
      setLoading(false);
    }
  };

  const handleCreate = async () => {
    if (!selectedListing) return;
    setCreating(true);
    try {
      // The primary seller receives the remainder after co-vendor commissions,
      // so there is no primary commission to configure.
      await api.post('/vendors', { listingId: selectedListing, commission: 0 });
      toast.success('Vendor listing created');
      setShowCreate(false);
      setSelectedListing('');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to create vendor listing');
    } finally {
      setCreating(false);
    }
  };

  const handleInvite = async (e) => {
    e.preventDefault();
    const email = inviteEmail.trim().toLowerCase();
    const numericCommission = Number(inviteCommission);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      toast.error('Enter a valid seller email');
      return;
    }
    if (!Number.isFinite(numericCommission) || numericCommission < 0 || numericCommission > 100) {
      toast.error('Commission must be a number between 0 and 100');
      return;
    }
    setInviting(true);
    try {
      const res = await api.post(`/vendors/${manageVendor._id}/invite`, {
        email,
        commission: numericCommission,
      });
      toast.success('Co-vendor invited');
      setManageVendor(res.data);
      setInviteEmail('');
      setInviteCommission('10');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to invite co-vendor');
    } finally {
      setInviting(false);
    }
  };

  const memberKey = (member) => String(member.seller?._id || member.seller || member._id);
  const isVendorPrimary = (vendor) => (vendor.sellers || []).some((member) => (
    member.isPrimary && memberKey(member) === String(user?._id)
  ));

  const openManage = (vendor) => {
    setManageVendor(vendor);
    setInviteEmail('');
    setInviteCommission('10');
    setMemberCommissions(Object.fromEntries(
      (vendor.sellers || [])
        .filter((member) => !member.isPrimary)
        .map((member) => [memberKey(member), String(member.commission || 0)]),
    ));
  };

  const handleCommissionSave = async (member) => {
    const key = memberKey(member);
    const commission = Number(memberCommissions[key]);
    if (!Number.isFinite(commission) || commission < 0 || commission > 100) {
      toast.error('Commission must be a number between 0 and 100');
      return;
    }
    setSavingMember(key);
    try {
      const res = await api.put(`/vendors/${manageVendor._id}/members/${key}`, { commission });
      setManageVendor(res.data);
      toast.success('Commission updated');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to update commission');
    } finally {
      setSavingMember('');
    }
  };

  const handleRemoveMember = async (member) => {
    const key = memberKey(member);
    setRemovingMember(key);
    try {
      const res = await api.delete(`/vendors/${manageVendor._id}/members/${key}`);
      setManageVendor(res.data);
      toast.success(member.isPrimary ? 'Vendor removed' : 'Removed from vendor team');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to remove vendor member');
    } finally {
      setRemovingMember('');
    }
  };

  if (loading) {
    return (
      <div className="page-container" style={{ maxWidth: 1200, margin: '0 auto' }}>
        <div className="skeleton" style={{ height: 60, borderRadius: 'var(--td-radius-lg)', marginBottom: 20 }} />
        <div className="skeleton" style={{ height: 200, borderRadius: 'var(--td-radius-lg)', marginBottom: 16 }} />
        <div className="skeleton" style={{ height: 400, borderRadius: 'var(--td-radius-lg)' }} />
      </div>
    );
  }

  return (
    <div className="page-container" style={{ maxWidth: 1200, margin: '0 auto' }}>
      <h1 style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 24 }}>
        <FaStore /> Multi-Vendor Marketplace
      </h1>

      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 24, flexWrap: 'wrap', gap: 16 }}>
        <div style={{ flex: 1, minWidth: 200 }}>
          <h3><FaChartLine /> Vendor Performance</h3>
          <p>Total Listings: {vendors.length}</p>
          <p>Co-Vendors: {vendors.reduce((sum, v) => sum + Math.max(0, (v.sellers?.length || 0) - 1), 0)}</p>
        </div>

        <button onClick={() => setShowCreate(true)} className="btn btn-primary" disabled={!userListings.length}>
          <FaPlus /> Create Vendor Listing
        </button>
      </div>

      {showCreate && (
        <div className="glass-card" style={{ padding: 20, marginBottom: 24 }}>
          <h3 style={{ marginTop: 0 }}>Create Vendor Listing</h3>
          {userListings.length === 0 ? (
            <p style={{ color: 'var(--td-text-secondary)' }}>
              You need an active listing before you can open a vendor listing.
            </p>
          ) : (
            <>
              <label htmlFor="vendors-listing" className="form-label">Listing</label>
              <select
                id="vendors-listing"
                aria-label="Listing to open for co-vendors"
                value={selectedListing}
                onChange={(e) => setSelectedListing(e.target.value)}
                className="input"
                style={{ width: '100%', marginBottom: 12 }}
              >
                <option value="">Select a listing</option>
                {userListings.map((listing) => (
                  <option key={listing._id} value={listing._id}>{listing.title}</option>
                ))}
              </select>
              <p style={{ color: 'var(--td-text-secondary)', marginTop: 0 }}>
                You receive the sale proceeds that remain after co-vendor commissions.
              </p>
              <div style={{ display: 'flex', gap: 12 }}>
                <button onClick={handleCreate} className="btn btn-primary" disabled={!selectedListing || creating}>
                  {creating ? 'Creating…' : 'Create'}
                </button>
                <button onClick={() => setShowCreate(false)} className="btn btn-outline">
                  Cancel
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 16 }}>
        {vendors.map(vendor => (
          <div key={vendor._id} className="glass-card" style={{ padding: 20 }}>
            <h4 style={{ margin: '0 0 12px 0' }}>{vendor.listing?.title}</h4>

            <div style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <FaUsers /> Sellers: {vendor.sellers?.length || 0}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <FaPercentage /> Co-vendor commission: {(() => {
                  const commissions = (vendor.sellers || [])
                    .filter((member) => !member.isPrimary)
                    .map((member) => `${member.commission || 0}%`);
                  return commissions.length ? commissions.join(', ') : 'None';
                })()}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <FaChartLine /> Rating: {(() => {
                  const rating = Number(vendor.performance?.rating);
                  // A vendor with no ratings yet must not look like a perfect 5/5.
                  return Number.isFinite(rating) && rating > 0 ? `${rating}/5` : 'No ratings yet';
                })()}
              </div>
            </div>

            <button
              type="button"
              className="btn btn-outline"
              style={{ width: '100%' }}
              onClick={() => openManage(vendor)}
            >
              <FaUsers /> Manage Vendors
            </button>
          </div>
        ))}

        {vendors.length === 0 && (
          <div className="glass-card" style={{ padding: 40, gridColumn: '1/-1', textAlign: 'center' }}>
            <FaStore size={64} style={{ opacity: 0.3, marginBottom: 16 }} />
            <h3>No vendor listings yet</h3>
            <p>Create your first multi-vendor listing to get started!</p>
          </div>
        )}
      </div>

      {manageVendor && (
        <div className="modal-overlay" onClick={() => setManageVendor(null)}>
          <div
            {...dialogProps}
            className="modal-content glass-card"
            onClick={(e) => e.stopPropagation()}
            style={{ outline: 'none', maxWidth: 520 }}
          >
            <div className="modal-header">
              <h2 id="vendors-manage-title">Manage Vendors</h2>
              <button
                type="button"
                className="modal-close btn btn-icon btn-ghost"
                onClick={() => setManageVendor(null)}
                aria-label="Close vendor management dialog"
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              <p style={{ marginTop: 0 }}>
                <strong>{manageVendor.listing?.title}</strong>
              </p>
              <h3 style={{ fontSize: 15 }}>Current sellers</h3>
              <ul style={{ paddingLeft: 18, marginBottom: 20 }}>
                {(manageVendor.sellers || []).map((member) => (
                  <li key={member._id || member.seller?._id || member.seller} style={{ marginBottom: 10 }}>
                    <div>
                      {member.seller?.name || member.seller?.email || 'Seller'}
                      {member.isPrimary
                        ? ' — primary, receives the remaining proceeds'
                        : ` — ${member.commission || 0}% commission`}
                    </div>
                    {!member.isPrimary && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                        {isVendorPrimary(manageVendor) && (
                          <>
                            <input
                              type="number"
                              min="0"
                              max="100"
                              className="form-input"
                              style={{ width: 90 }}
                              aria-label={`Commission for ${member.seller?.name || 'seller'} (%)`}
                              value={memberCommissions[memberKey(member)] ?? String(member.commission || 0)}
                              onChange={(e) => setMemberCommissions((prev) => ({ ...prev, [memberKey(member)]: e.target.value }))}
                            />
                            <button
                              type="button"
                              className="btn btn-outline btn-sm"
                              aria-label={`Save commission for ${member.seller?.name || 'seller'}`}
                              onClick={() => handleCommissionSave(member)}
                              disabled={savingMember === memberKey(member)}
                            >
                              {savingMember === memberKey(member) ? 'Saving…' : 'Save'}
                            </button>
                          </>
                        )}
                        {(isVendorPrimary(manageVendor) || memberKey(member) === String(user?._id)) && (
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            aria-label={`${isVendorPrimary(manageVendor) ? 'Remove' : 'Leave'} ${member.seller?.name || 'seller'}`}
                            onClick={() => handleRemoveMember(member)}
                            disabled={removingMember === memberKey(member)}
                          >
                            {removingMember === memberKey(member)
                              ? 'Working…'
                              : (isVendorPrimary(manageVendor) ? 'Remove' : 'Leave')}
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>

              <form onSubmit={handleInvite}>
                <label htmlFor="vendors-invite-email" className="form-label">Invite a seller by email</label>
                <input
                  id="vendors-invite-email"
                  type="email"
                  className="form-input"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="seller@example.com"
                  required
                  style={{ marginBottom: 12 }}
                />
                <label htmlFor="vendors-invite-commission" className="form-label">Commission for this seller (%)</label>
                <input
                  id="vendors-invite-commission"
                  type="number"
                  min="0"
                  max="100"
                  className="form-input"
                  value={inviteCommission}
                  onChange={(e) => setInviteCommission(e.target.value)}
                  required
                  style={{ marginBottom: 16 }}
                />
                <div className="modal-footer" style={{ padding: 0 }}>
                  <button type="button" onClick={() => setManageVendor(null)} className="btn btn-outline">
                    Close
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={inviting}>
                    <FaUserPlus /> {inviting ? 'Inviting…' : 'Invite seller'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Vendors;
