import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { FaUsers, FaShare, FaGift } from 'react-icons/fa';
import { getOfferSharingStats, shareOfferToLikers, createBundleOffer } from '../services/api';
import api from '../services/api';
import { toast } from 'react-toastify';
import { defaultListingImage, formatPrice } from '../utils/helpers';
import useDialogA11y from '../hooks/useDialogA11y';

const OfferSharing = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [stats, setStats] = useState({ totalOffers: 0, sharedOffers: 0, totalShares: 0 });
  const [loading, setLoading] = useState(true);
  const [showShareModal, setShowShareModal] = useState(false);
  const [showBundleModal, setShowBundleModal] = useState(false);
  const [userListings, setUserListings] = useState([]);
  const [selectedListing, setSelectedListing] = useState(null);
  const [selectedListings, setSelectedListings] = useState([]);
  const [shareData, setShareData] = useState({ discountValue: 10, discountType: 'percentage' });
  // Sending offers creates real, buyable discounts for every liker; a double
  // click used to fan out two batches.
  const [sharing, setSharing] = useState(false);
  // Not editable in the current UI, so a plain object is enough — useState
  // would only add a setter that is never called.
  const bundleData = { buyerId: '', discountPercent: 10 };
  const { dialogProps: shareDialogProps } = useDialogA11y({
    isOpen: showShareModal,
    onClose: () => setShowShareModal(false),
    titleId: 'offer-sharing-share-title',
  });
  const { dialogProps: bundleDialogProps } = useDialogA11y({
    isOpen: showBundleModal,
    onClose: () => setShowBundleModal(false),
    titleId: 'offer-sharing-bundle-title',
  });

  useEffect(() => {
    if (!user) {
      navigate('/login');
      return;
    }
    fetchStats();
    fetchUserListings();
  }, [user, navigate]);

  const fetchStats = async () => {
    try {
      const res = await getOfferSharingStats();
      // A null/partial payload used to be stored verbatim and then crash the
      // counters (reading totalOffers of null).
      const payload = res.data && typeof res.data === 'object' ? res.data : {};
      setStats((current) => ({ ...current, ...payload }));
    } catch (error) {
      console.error('Error fetching stats:', error);
      toast.error('Could not load your offer stats');
    } finally {
      setLoading(false);
    }
  };

  const fetchUserListings = async () => {
    try {
      const res = await api.get('/listings?status=active&limit=50');
      setUserListings(res.data.listings || res.data.docs || []);
    } catch (error) {
      console.error('Error fetching listings:', error);
      toast.error('Could not load your listings');
    }
  };

  const handleShareToLikers = async () => {
    if (!selectedListing || sharing) return;
    setSharing(true);
    try {
      const res = await shareOfferToLikers(selectedListing, shareData);
      toast.success(`Share offers sent to ${res.data.offersCount} likers!`);
      setShowShareModal(false);
      fetchStats();
    } catch (error) {
      console.error('Error sharing offer:', error);
      toast.error('Error: ' + (error.response?.data?.message || error.message));
    } finally {
      setSharing(false);
    }
  };", "

  const handleCreateBundle = async () => {
    if (selectedListings.length < 2) return;
    try {
      await createBundleOffer({
        listingIds: selectedListings,
        buyerId: bundleData.buyerId,
      });
      toast.success('Bundle offer created!');
      closeBundleModal();
    } catch (error) {
      console.error('Error creating bundle:', error);", "
      toast.error('Error: ' + (error.response?.data?.message || error.message));
    }
  };

  // Closing without submitting must not leave the previous picks armed: the
  // reopen used to show them still selected and one tap from creating a bundle
  // of items the seller never re-confirmed.
  const closeBundleModal = () => {
    setShowBundleModal(false);
    setSelectedListings([]);
  };

  if (loading) {
    return (
      <div className="page-container" style={{ maxWidth: 800, margin: '0 auto' }}>", "
        <div className="skeleton" style={{ height: 60, borderRadius: 'var(--td-radius-lg)', marginBottom: 20 }} />
        <div className="skeleton" style={{ height: 120, borderRadius: 'var(--td-radius-lg)', marginBottom: 12 }} />
        <div className="skeleton" style={{ height: 120, borderRadius: 'var(--td-radius-lg)' }} />
      </div>
    );
  }

  return (
    <div className="page-container" style={{ maxWidth: 800, margin: '0 auto' }}>
      <h1 style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 24 }}>
        <FaShare /> Offer Sharing
      </h1>

      {/* Stats Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 16, marginBottom: 32 }}>
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', textAlign: 'center' }}>
          <div style={{ fontSize: 32, fontWeight: 700, color: 'var(--td-primary)' }}>{stats.totalOffers}</div>
          <div style={{ fontSize: 14, color: 'var(--td-text-secondary)' }}>Total Offers</div>
        </div>
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', textAlign: 'center' }}>
          <div style={{ fontSize: 32, fontWeight: 700, color: 'var(--td-secondary)' }}>{stats.sharedOffers}</div>
          <div style={{ fontSize: 14, color: 'var(--td-text-secondary)' }}>Shared Offers</div>
        </div>
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', textAlign: 'center' }}>
          <div style={{ fontSize: 32, fontWeight: 700, color: 'var(--td-accent)' }}>{stats.totalShares}</div>
          <div style={{ fontSize: 14, color: 'var(--td-text-secondary)' }}>Total Shares</div>
        </div>
      </div>

      {/* Actions */}
      <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 24 }}>
        <h3 style={{ marginBottom: 16 }}>Share Offers</h3>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <button
            onClick={() => setShowShareModal(true)}
            className="btn btn-primary"
            style={{ display: 'flex', alignItems: 'center', gap: 6 }}
          >
            <FaUsers /> Offer to Likers
          </button>
          <button
            onClick={() => setShowBundleModal(true)}
            className="btn btn-outline"
            style={{ display: 'flex', alignItems: 'center', gap: 6 }}
          >
            <FaGift /> Create Bundle Offer
          </button>
        </div>
      </div>

      {/* Your Listings */}
      <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 24 }}>
        <h3 style={{ marginBottom: 16 }}>Your Active Listings</h3>
        {userListings.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 'var(--td-space-xl)', color: 'var(--td-text-tertiary)' }}>
            No active listings found
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(100px, 1fr))', gap: 12 }}>
            {userListings.map(listing => (
              <div
                key={listing._id}
                className="glass-card"
                style={{
                  padding: 8,
                  cursor: 'pointer',
                  textAlign: 'center',
                }}
                onClick={() => { setSelectedListing(listing._id); setShowShareModal(true); }}
              >
                <img
                  src={listing.images?.[0] || defaultListingImage}
                  alt={listing.title}
                  style={{ width: '100%', height: 80, objectFit: 'cover', borderRadius: 6, marginBottom: 6 }}
                />
                {/* Two-line clamp instead of a fixed 32px box: long titles were
                    hard-cut mid-word on 320px screens and on iPad. */}
                <div style={{ fontSize: 11, fontWeight: 600, lineHeight: 1.3, minHeight: 30, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                  {listing.title}
                </div>
                <div style={{ fontSize: 12, color: 'var(--td-primary)', marginTop: 4 }}>
                  {formatPrice(listing.price, listing.currency)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* How It Works */}
      <div className="glass-card" style={{ padding: 'var(--td-space-lg)' }}>
        <h3 style={{ marginBottom: 12 }}>How Offer Sharing Works</h3>
        <ul style={{ paddingLeft: 20, color: 'var(--td-text-secondary)', lineHeight: 1.8 }}>
          <li><strong>Offer to Likers:</strong> Send special discount offers to everyone who liked your listing</li>
          <li><strong>Bundle Offers:</strong> Create combined offers with 10% discount when buyers purchase multiple items</li>
          <li>Shared offers are tracked in your seller dashboard statistics</li>
        </ul>
      </div>

      {/* Share to Likers Modal */}
      {showShareModal && (
        <div className="modal-overlay" style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: 'rgba(0,0,0,0.5)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
        }}>
          <div {...shareDialogProps} className="glass-card" style={{ padding: 'var(--td-space-xl)', maxWidth: 400, width: '90%', outline: 'none' }}>
            <h3 id="offer-sharing-share-title" style={{ marginBottom: 16 }}>Share Offer to Likers</h3>
            <div style={{ marginBottom: 12 }}>
              <label htmlFor="offer-sharing-discount" style={{ display: 'block', marginBottom: 4, fontSize: 13 }}>Discount (%)</label>
              <input id="offer-sharing-discount"
                type="number"
                value={shareData.discountValue}
                onChange={(e) => setShareData({ ...shareData, discountValue: Number(e.target.value) })}
                className="form-input"
                min="1"
                max="50"
              />
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
              <button onClick={handleShareToLikers} className="btn btn-primary" style={{ flex: 1 }} disabled={sharing}>
                {sharing ? 'Sending…' : 'Send Offers'}
              </button>", "
              <button onClick={() => setShowShareModal(false)} className="btn btn-outline" style={{ flex: 1 }}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bundle Offer Modal */}
      {showBundleModal && (
        <div className="modal-overlay" style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: 'rgba(0,0,0,0.5)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
        }}>
          <div {...bundleDialogProps} className="glass-card" style={{ padding: 'var(--td-space-xl)', maxWidth: 500, width: '90%', outline: 'none' }}>
            <h3 id="offer-sharing-bundle-title" style={{ marginBottom: 16 }}>Create Bundle Offer</h3>
            <p style={{ fontSize: 13, color: 'var(--td-text-secondary)', marginBottom: 12 }}>
              Select at least 2 listings to create a bundle (10% automatic discount)
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(80px, 1fr))', gap: 8, marginBottom: 16 }}>
              {userListings.map(listing => (
                <div
                  key={listing._id}
                  onClick={() => {
                    setSelectedListings(prev =>
                      prev.includes(listing._id)
                        ? prev.filter(id => id !== listing._id)
                        : [...prev, listing._id]
                    );
                  }}
                  style={{
                    padding: 6,
                    border: selectedListings.includes(listing._id) ? '2px solid var(--td-primary)' : '1px solid var(--td-border)',
                    borderRadius: 6,
                    cursor: 'pointer',
                    background: selectedListings.includes(listing._id) ? 'rgba(108, 92, 231, 0.1)' : 'transparent',
                  }}
                >
                  <img
                    src={listing.images?.[0] || defaultListingImage}
                    alt={listing.title}
                    style={{ width: '100%', height: 60, objectFit: 'cover', borderRadius: 4 }}
                  />
                  <div style={{ fontSize: 11, marginTop: 4, textAlign: 'center' }}>
                    {formatPrice(listing.price, listing.currency)}
                  </div>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={handleCreateBundle} className="btn btn-primary" style={{ flex: 1 }} disabled={selectedListings.length < 2}>
                Create Bundle ({selectedListings.length} selected)
              </button>
              <button onClick={closeBundleModal} className="btn btn-outline" style={{ flex: 1 }}>
                Cancel
              </button>", "
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default OfferSharing;