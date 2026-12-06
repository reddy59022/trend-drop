import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import api from '../services/api';
import { toast } from 'react-toastify';
import { FaCalendarAlt, FaUsers, FaShare, FaClock, FaTag, FaHeart, FaSearch, FaPlus, FaGlassCheers } from 'react-icons/fa';
import { displayDate } from '../utils/helpers';
import useDialogA11y from '../hooks/useDialogA11y';

const Parties = () => {
  const { user } = useAuth();
  const [parties, setParties] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedCategory, setSelectedCategory] = useState('All');
  const [showCreateModal, setShowCreateModal] = useState(false);
  // Creating or joining used to be fire-and-forget: two taps made two parties
  // (or joined one twice, inflating the participant count).
  const [creating, setCreating] = useState(false);
  const [joiningId, setJoiningId] = useState(null);
  const [newParty, setNewParty] = useState({
    title: '',
    description: '',
    category: 'Women',
    startTime: '',
    endTime: '',
    discountPercent: 10,
  });
  const { dialogProps } = useDialogA11y({
    isOpen: showCreateModal,
    onClose: () => setShowCreateModal(false),
    titleId: 'parties-create-title',
  });

  const categories = ['All', 'Women', 'Men', 'Kids', 'Electronics', 'Home', 'Beauty', 'Accessories'];

  // Declared before the effect that uses it (stable while selectedCategory is
  // unchanged), so the effect still fires on the same trigger as before.
  const fetchParties = useCallback(async () => {
    try {
      const url = selectedCategory === 'All'
        ? '/parties'
        : `/parties?category=${selectedCategory}`;
      const res = await api.get(url);
      // The list is rendered with .map and .length; a malformed payload used to
      // blank the whole page instead of showing the empty state.
      setParties(Array.isArray(res.data?.parties) ? res.data.parties : []);
    } catch (error) {
      toast.error('Failed to load parties');
    }
    setLoading(false);
  }, [selectedCategory]);

  useEffect(() => {
    fetchParties();
  }, [selectedCategory, fetchParties]);

  const handleCreateParty = async (e) => {
    e.preventDefault();
    if (creating) return;
    // Guard the numeric + date fields: a cleared input parses to NaN (sent as
    // null) and empty dates become Invalid Date (also serialized as null).
    const discount = Number(newParty.discountPercent);
    if (newParty.discountPercent === '' || !Number.isFinite(discount) || discount < 0 || discount > 100) {
      toast.error('Discount must be a number between 0 and 100');
      return;
    }
    const startTime = new Date(newParty.startTime);
    const endTime = new Date(newParty.endTime);
    if (Number.isNaN(startTime.getTime()) || Number.isNaN(endTime.getTime())) {
      toast.error('Please provide a valid start and end time');
      return;
    }
    // A party that ends before it starts never opens and cannot be joined.
    if (endTime.getTime() <= startTime.getTime()) {
      toast.error('The end time must be after the start time');
      return;
    }
    setCreating(true);
    try {
      await api.post('/parties', {
        ...newParty,
        discountPercent: discount,
        startTime,
        endTime,
      });
      toast.success('Party created!');
      setShowCreateModal(false);
      fetchParties();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to create party');
    } finally {
      setCreating(false);
    }
  };", "

  const handleShare = async (partyId) => {
    try {
      await api.post(`/parties/${partyId}/share`);
      toast.success('Party shared!');
      fetchParties();
    } catch (error) {
      toast.error('Failed to share');
    }
  };

  const handleJoin = async (partyId) => {
    if (joiningId) return;
    setJoiningId(partyId);
    try {
      await api.post(`/parties/${partyId}/join`);
      toast.success('Joined party!');
      fetchParties();
    } catch (error) {
      toast.error('Failed to join');
    } finally {
      setJoiningId(null);
    }
  };", "

  if (loading) {
    return (
      <div className="page-container">
        <h1 className="page-title"><FaGlassCheers aria-hidden="true" /> Shopping Parties</h1>
        <div className="listings-grid">
          {[...Array(6)].map((_, i) => (
            <div key={i} className="skeleton skeleton-card">
              <div className="skeleton skeleton-image" style={{ height: 120 }} />
              <div style={{ padding: 16 }}>
                <div className="skeleton skeleton-text-lg" />
                <div className="skeleton skeleton-text" style={{ width: '60%' }} />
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
          <FaGlassCheers aria-hidden="true" /> Shopping Parties
        </h1>
        {user && (
          <button className="btn btn-primary" onClick={() => setShowCreateModal(true)}>
            <FaPlus /> Host a Party
          </button>
        )}
      </div>

      {/* Category Filter */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 'var(--td-space-lg)', flexWrap: 'wrap' }}>
        {categories.map(cat => (
          <button
            key={cat}
            className={`btn ${selectedCategory === cat ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setSelectedCategory(cat)}
            style={{ fontSize: 13 }}
          >
            {cat}
          </button>
        ))}
      </div>

      {parties.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon"><FaGlassCheers aria-hidden="true" /></div>
          <h2>No parties scheduled</h2>
          <p>Check back later for upcoming shopping events!</p>
          <Link to="/search" className="btn btn-primary">
            <FaSearch /> Browse Listings
          </Link>
        </div>
      ) : (
        <div className="listings-grid">
          {parties.map((party, i) => (
            <div key={party._id} className="glass-card" style={{ overflow: 'hidden', animation: `fadeInUp 0.3s ease-out ${i * 0.05}s both` }}>
              <div style={{ 
                // White text on the old #ff6b8a end was 2.72:1 (fails WCAG AA).
                background: 'linear-gradient(135deg, var(--td-primary), #C2185B)',
                padding: 'var(--td-space-md)',
                color: '#fff',
              }}>
                <h3 style={{ fontWeight: 700, fontSize: 16, marginBottom: 4 }}>{party.title}</h3>
                <p style={{ fontSize: 12, opacity: 0.9 }}>{party.description}</p>
              </div>
              
              <div style={{ padding: 'var(--td-space-md)' }}>
                <div style={{ display: 'flex', gap: 16, fontSize: 13, color: 'var(--td-text-secondary)' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <FaCalendarAlt size={12} />
                    {displayDate(party.startTime)}
                  </span>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <FaUsers size={12} />
                    {party.participantCount} joined
                  </span>
                </div>
                
                <div style={{ 
                  marginTop: 12,
                  padding: 8,
                  background: 'var(--td-surface-2)',
                  borderRadius: 'var(--td-radius-sm)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}>
                  <span style={{ fontWeight: 600, fontSize: 14 }}>
                    <FaTag size={12} /> {party.discountPercent}% OFF
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>
                    <FaClock size={12} /> {party.status}
                  </span>
                </div>

                <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                  <button 
                    className="btn btn-outline btn-sm" 
                    onClick={() => handleShare(party._id)}
                    style={{ flex: 1 }}
                  >
                    <FaShare /> Share
                  </button>
                  {user ? (
                    <button 
                      className="btn btn-primary btn-sm" 
                      onClick={() => handleJoin(party._id)}
                      style={{ flex: 1 }}
                      disabled={joiningId === party._id}
                    >
                      <FaHeart /> {joiningId === party._id ? 'Joining…' : 'Join Party'}", "
                    </button>
                  ) : (
                    // A guest's join request can only 401; send them to sign in.
                    <Link to="/login" className="btn btn-primary btn-sm" style={{ flex: 1 }}>
                      <FaHeart /> Sign in to join
                    </Link>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create Party Modal */}
      {showCreateModal && (
        <div className="modal-overlay" onClick={() => setShowCreateModal(false)}>
          <div {...dialogProps} className="glass-card" style={{ maxWidth: 500, margin: '40px auto', padding: 'var(--td-space-lg)', outline: 'none' }} onClick={e => e.stopPropagation()}>
            <h3 id="parties-create-title" style={{ fontWeight: 700, marginBottom: 'var(--td-space-md)' }}>Host a Shopping Party</h3>
            <form onSubmit={handleCreateParty}>
              <div className="form-group">
                <label htmlFor="parties-title" className="form-label">Title</label>
                <input id="parties-title"
                  type="text"
                  className="form-input"
                  value={newParty.title}
                  onChange={e => setNewParty({...newParty, title: e.target.value})}
                  placeholder="Summer Clearance Sale"
                  required
                />
              </div>
              
              <div className="form-group">
                <label htmlFor="parties-description" className="form-label">Description</label>
                <textarea id="parties-description"
                  className="form-input"
                  value={newParty.description}
                  onChange={e => setNewParty({...newParty, description: e.target.value})}
                  placeholder="Describe your party..."
                  rows={3}
                />
              </div>
              
              <div className="form-group">
                <label htmlFor="parties-category" className="form-label">Category</label>
                <select id="parties-category"
                  className="form-input"
                  value={newParty.category}
                  onChange={e => setNewParty({...newParty, category: e.target.value})}
                >
                  {categories.filter(c => c !== 'All').map(cat => (
                    <option key={cat} value={cat}>{cat}</option>
                  ))}
                </select>
              </div>
              
              <div className="form-group">
                <label htmlFor="parties-start-date-time" className="form-label">Start Date & Time</label>
                <input id="parties-start-date-time"
                  type="datetime-local"
                  className="form-input"
                  value={newParty.startTime}
                  onChange={e => setNewParty({...newParty, startTime: e.target.value})}
                  required
                />
              </div>
              
              <div className="form-group">
                <label htmlFor="parties-end-date-time" className="form-label">End Date & Time</label>
                <input id="parties-end-date-time"
                  type="datetime-local"
                  className="form-input"
                  value={newParty.endTime}
                  onChange={e => setNewParty({...newParty, endTime: e.target.value})}
                  required
                />
              </div>
              
              <div className="form-group">
                <label htmlFor="parties-discount" className="form-label">Discount %</label>
                <input id="parties-discount"
                  type="number"
                  className="form-input"
                  value={newParty.discountPercent}
                  onChange={e => setNewParty({...newParty, discountPercent: e.target.value === '' ? '' : parseInt(e.target.value, 10) || 0})}
                  min="5"
                  max="30"
                  required
                />
              </div>
              
              <div style={{ display: 'flex', gap: 12, marginTop: 'var(--td-space-md)' }}>
                <button type="button" className="btn btn-outline" onClick={() => setShowCreateModal(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={creating}>
                  {creating ? 'Creating…' : 'Create Party'}
                </button>", "
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default Parties;