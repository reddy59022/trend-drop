import React, { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { useTheme } from '../context/ThemeContext';
import { useConfirm } from '../context/ConfirmContext';
import api from '../services/api';
import { formatPrice, defaultListingImage } from '../utils/helpers';
import { demoThumbnail, demoThumbnailSrcSet, CARD_IMAGE_SIZES } from '../utils/images';
import { toast } from 'react-toastify';
import { FaHistory, FaTrash, FaSearch, FaEye } from 'react-icons/fa';

const RecentlyViewed = () => {
  // Subscribe to currency changes (formatPrice reads the preferred-currency
  // store itself; the routed subtree also remounts on currency switches).
  useTheme();
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  // A failed load rendered "No recently viewed items", hiding the outage
  // behind an empty-state message with no way to retry.
  const [error, setError] = useState(false);
  const confirmDialog = useConfirm();
  // Clearing wipes the whole history and cannot be undone, and the button used
  // to stay live while the request was in flight (two clicks, two DELETEs).
  const [clearing, setClearing] = useState(false);
  const clearingRef = useRef(false);

  useEffect(() => {
    fetchRecentlyViewed();
  }, []);

  const fetchRecentlyViewed = async () => {
    setError(false);
    setLoading(true);
    try {
      const res = await api.get('/recently-viewed');
      // A malformed body (items as an object) used to reach `items.map` and
      // crash the page; show the empty state instead.
      setItems(Array.isArray(res.data?.items) ? res.data.items : []);
    } catch (error) {
      toast.error('Failed to load recently viewed items');
      setError(true);
    }
    setLoading(false);
  };

  const handleClearHistory = async () => {
    // Claim the action BEFORE awaiting the dialog: two clicks land in the same
    // tick, so a state/ref set after the await still lets both through.
    if (clearingRef.current) return;
    clearingRef.current = true;
    let ok = false;
    try {
      ok = await confirmDialog({
        title: 'Clear view history?',
        message: 'Every item in your recently viewed list will be removed. This cannot be undone.',
        confirmLabel: 'Clear history',
        danger: true,
      });
    } finally {
      if (!ok) clearingRef.current = false;
    }
    if (!ok) return;
    setClearing(true);
    try {
      await api.delete('/recently-viewed/clear');
      setItems([]);
      toast.success('History cleared');
    } catch (error) {
      toast.error('Failed to clear history');
    } finally {
      clearingRef.current = false;
      setClearing(false);
    }
  };

  if (loading) {
    return (
      <div className="page-container">
        <h1 className="page-title">Recently Viewed</h1>
        <div className="listings-grid">
          {[...Array(6)].map((_, i) => (
            <div key={i} className="skeleton skeleton-card">
              <div className="skeleton skeleton-image" />
              <div style={{ padding: 16 }}>
                <div className="skeleton skeleton-text-lg" />
                <div className="skeleton skeleton-text" style={{ width: '40%' }} />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="page-container">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--td-space-lg)' }}>
        <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <FaHistory /> Recently Viewed
        </h1>
        {items.length > 0 && (
          <button className="btn btn-outline" onClick={handleClearHistory} disabled={clearing}>
            <FaTrash /> {clearing ? 'Clearing…' : 'Clear History'}
          </button>
        )}
      </div>

      {error && (
        <div className="empty-state" role="alert">
          <h2>Could not load your history</h2>
          <p>Check your connection and try again.</p>
          <button type="button" className="btn btn-primary" onClick={() => fetchRecentlyViewed()}>Try again</button>
        </div>
      )}
      {items.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon"><FaEye aria-hidden="true" /></div>
          <h2>No recently viewed items</h2>
          <p>Items you view will appear here for easy access.</p>
          <Link to="/search" className="btn btn-primary">
            <FaSearch /> Browse Items
          </Link>
        </div>
      ) : (
        <div className="listings-grid">
          {items.map((item, i) => (
            <div key={item._id} className="listing-card" style={{ animation: `fadeInUp 0.3s ease-out ${i * 0.03}s both` }}>
              <div className="listing-card-image">
                <img
                  src={demoThumbnail(item.images?.[0]) || item.images?.[0] || defaultListingImage}
                  srcSet={demoThumbnailSrcSet(item.images?.[0]) || undefined}
                  sizes={demoThumbnail(item.images?.[0]) ? CARD_IMAGE_SIZES : undefined}
                  alt={item.title}
                  loading="lazy"
                  decoding="async"
                />
              </div>
              <div className="listing-card-info">
                <h3 className="listing-card-title">{item.title}</h3>
                <div className="listing-card-price">
                  <span className="current-price">{formatPrice(item.price, item.currency)}</span>
                </div>
                <Link to={`/listing/${item._id}`} className="btn btn-outline btn-sm" style={{ marginTop: 8 }}>
                  View Item
                </Link>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default RecentlyViewed;