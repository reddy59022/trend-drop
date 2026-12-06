import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { FaUsers, FaPlus, FaTrophy, FaBullhorn, FaCrown, FaUserFriends } from 'react-icons/fa';
import api from '../services/api';
import { listFrom } from '../utils/payload';
import { toast } from 'react-toastify';

const SellerCommunities = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [communities, setCommunities] = useState([]);
  const [showCreate, setShowCreate] = useState(false);
  const [formData, setFormData] = useState({ name: '', description: '', isPrivate: false });
  const [leaderboards, setLeaderboards] = useState({});
  const [challengeFor, setChallengeFor] = useState(null);
  const [challengeTitle, setChallengeTitle] = useState('');
  const [challengeEnd, setChallengeEnd] = useState('');
  const [awardFor, setAwardFor] = useState(null);
  const [awardMember, setAwardMember] = useState('');
  const [awardBadge, setAwardBadge] = useState('');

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
      const res = await api.get('/seller-communities');
      setCommunities(listFrom(res.data, ['communities']));
    } catch (error) {
      console.error('Error fetching communities:', error);
      toast.error('Could not load communities');
    } finally {
      setLoading(false);
    }
  };

  const handleCreate = async () => {
    try {
      await api.post('/seller-communities', formData);
      setShowCreate(false);
      setFormData({ name: '', description: '', isPrivate: false });
      fetchData();
    } catch (error) {
      console.error('Error creating community:', error);
      toast.error('Could not create the community');
    }
  };

  const handleJoin = async (communityId, inviteCode) => {
    try {
      await api.post(`/seller-communities/${communityId}/join`, { inviteCode });
      fetchData();
    } catch (error) {
      console.error('Error joining community:', error);
      toast.error('Could not join the community');
    }
  };

  // GET /seller-communities/:id/leaderboard and POST /:id/challenges had no UI.
  const toggleLeaderboard = async (communityId) => {
    if (leaderboards[communityId]) {
      setLeaderboards((prev) => {
        const next = { ...prev };
        delete next[communityId];
        return next;
      });
      return;
    }
    try {
      const res = await api.get(`/seller-communities/${communityId}/leaderboard`);
      setLeaderboards((prev) => ({
        ...prev,
        [communityId]: listFrom(res.data, ['leaderboard', 'entries', 'sellers']),
      }));
    } catch (error) {
      console.error('Error fetching leaderboard:', error);
      toast.error('Could not load the leaderboard');
    }
  };

  const awardAchievement = async (communityId) => {
    if (!awardMember || !awardBadge.trim()) return;
    try {
      await api.post(`/seller-communities/${communityId}/achievements`, {
        memberId: awardMember,
        badge: awardBadge.trim(),
      });
      setAwardFor(null);
      setAwardMember('');
      setAwardBadge('');
      fetchData();
    } catch (error) {
      console.error('Error awarding achievement:', error);
      toast.error('Could not award the achievement');
    }
  };

  const createChallenge = async (communityId) => {
    if (!challengeTitle.trim()) return;
    try {
      await api.post(`/seller-communities/${communityId}/challenges`, {
        title: challengeTitle.trim(),
        endDate: challengeEnd || undefined,
      });
      setChallengeFor(null);
      setChallengeTitle('');
      setChallengeEnd('');
      fetchData();
    } catch (error) {
      console.error('Error creating challenge:', error);
      toast.error('Could not create the challenge');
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
        <FaUsers /> Seller Communities
      </h1>

      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 24, flexWrap: 'wrap', gap: 16 }}>
        <div style={{ flex: 1, minWidth: 200 }}>
          <h3><FaTrophy /> Active Challenges</h3>
          <p>{communities.reduce((sum, c) => sum + (c.challenges?.length || 0), 0)} challenges across all communities</p>
        </div>
        
        <button onClick={() => setShowCreate(true)} className="btn btn-primary">
          <FaPlus /> Create Community
        </button>
      </div>

      {showCreate && (
        <div className="glass-card" style={{ padding: 20, marginBottom: 24 }}>
          <h3 style={{ marginTop: 0 }}>Create New Community</h3>
          <input
            type="text"
            aria-label="Community name"
            placeholder="Community Name"
            value={formData.name}
            onChange={(e) => setFormData({ ...formData, name: e.target.value })}
            className="input"
            style={{ width: '100%', marginBottom: 12 }}
          />
          <textarea
            aria-label="Community description"
            placeholder="Description"
            value={formData.description}
            onChange={(e) => setFormData({ ...formData, description: e.target.value })}
            className="input"
            style={{ width: '100%', marginBottom: 12, minHeight: 80 }}
          />
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={formData.isPrivate}
              onChange={(e) => setFormData({ ...formData, isPrivate: e.target.checked })}
            />
            Private Community
          </label>
          <div style={{ display: 'flex', gap: 12 }}>
            <button onClick={handleCreate} className="btn btn-primary" disabled={!formData.name}>
              Create
            </button>
            <button onClick={() => setShowCreate(false)} className="btn btn-outline">
              Cancel
            </button>
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 16 }}>
        {communities.map(community => (
          <div key={community._id} className="glass-card" style={{ padding: 20 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{community.name}</h3>
              {community.isPrivate && <FaCrown color="var(--td-warning)" />}
            </div>
            
            <p style={{ color: 'var(--td-text-secondary)', fontSize: 14, marginBottom: 12 }}>
              {community.description}
            </p>

            <div style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <FaUserFriends /> {community.members?.length || 0} members
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <FaTrophy /> {community.challenges?.length || 0} active challenges
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <FaBullhorn /> {community.campaigns?.length || 0} active campaigns
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
              <button
                type="button"
                onClick={() => toggleLeaderboard(community._id)}
                className="btn btn-outline btn-sm"
                style={{ flex: 1 }}
              >
                {leaderboards[community._id] ? 'Hide leaderboard' : 'Leaderboard'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setChallengeFor(challengeFor === community._id ? null : community._id);
                  setChallengeTitle('');
                  setChallengeEnd('');
                }}
                className="btn btn-outline btn-sm"
                style={{ flex: 1 }}
              >
                New challenge
              </button>
              <button
                type="button"
                onClick={async () => {
                  if (!leaderboards[community._id]) await toggleLeaderboard(community._id);
                  setAwardFor(awardFor === community._id ? null : community._id);
                  setAwardMember('');
                  setAwardBadge('');
                }}
                className="btn btn-outline btn-sm"
                style={{ flex: 1 }}
              >
                Award achievement
              </button>
            </div>

            {awardFor === community._id && (
              <div style={{ marginBottom: 12, display: 'grid', gap: 8 }}>
                <select
                  aria-label="Achievement member"
                  className="input"
                  value={awardMember}
                  onChange={(e) => setAwardMember(e.target.value)}
                >
                  <option value="">Choose a member…</option>
                  {(leaderboards[community._id] || []).map((row) => (
                    <option key={row.member?._id} value={row.member?._id}>{row.member?.name || 'Member'}</option>
                  ))}
                </select>
                <input
                  type="text"
                  aria-label="Achievement badge"
                  placeholder="Badge, e.g. Top Seller"
                  value={awardBadge}
                  onChange={(e) => setAwardBadge(e.target.value)}
                  className="input"
                />
                <button
                  type="button"
                  onClick={() => awardAchievement(community._id)}
                  className="btn btn-primary btn-sm"
                  disabled={!awardMember || !awardBadge.trim()}
                >
                  Award
                </button>
              </div>
            )}

            {leaderboards[community._id] && (
              <div style={{ marginBottom: 12 }}>
                <h4 style={{ fontSize: 14, marginBottom: 8 }}>Leaderboard</h4>
                {leaderboards[community._id].length === 0 ? (
                  <p style={{ fontSize: 13, color: 'var(--td-text-secondary)' }}>No members yet.</p>
                ) : (
                  <ol style={{ margin: 0, paddingLeft: 20, fontSize: 13 }}>
                    {leaderboards[community._id].map((row, index) => (
                      <li key={row.member?._id || index} style={{ marginBottom: 4 }}>
                        {row.member?.name || 'Member'} — {row.achievements || 0} achievement{(row.achievements || 0) === 1 ? '' : 's'}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            )}

            {challengeFor === community._id && (
              <div style={{ marginBottom: 12, display: 'grid', gap: 8 }}>
                <input
                  type="text"
                  aria-label="Challenge title"
                  placeholder="Challenge title"
                  value={challengeTitle}
                  onChange={(e) => setChallengeTitle(e.target.value)}
                  className="input"
                />
                <input
                  type="date"
                  aria-label="Challenge end date"
                  value={challengeEnd}
                  onChange={(e) => setChallengeEnd(e.target.value)}
                  className="input"
                />
                <button
                  type="button"
                  onClick={() => createChallenge(community._id)}
                  className="btn btn-primary btn-sm"
                  disabled={!challengeTitle.trim()}
                >
                  Create challenge
                </button>
              </div>
            )}

            <button 
              onClick={() => handleJoin(community._id, community.inviteCode)}
              className="btn btn-primary"
              style={{ width: '100%' }}
            >
              Join Community
            </button>
          </div>
        ))}

        {communities.length === 0 && (
          <div className="glass-card" style={{ padding: 40, gridColumn: '1/-1', textAlign: 'center' }}>
            <FaUsers size={64} style={{ opacity: 0.3, marginBottom: 16 }} />
            <h3>No communities yet</h3>
            <p>Be the first to create a seller community!</p>
          </div>
        )}
      </div>
    </div>
  );
};

export default SellerCommunities;