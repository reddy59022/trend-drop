import React, { useState, useEffect, useRef } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { FaMapMarkerAlt, FaCheckCircle, FaEdit, FaUserPlus, FaUserMinus, FaTshirt, FaStore, FaInstagram, FaTiktok, FaPinterest, FaYoutube, FaEnvelope, FaTruck, FaStar } from 'react-icons/fa';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { toast } from 'react-toastify';
import ListingCard from '../components/ListingCard';
import SellerStatusPill from '../components/SellerStatusPill';

const Profile = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user: currentUser } = useAuth();
  const [profile, setProfile] = useState(null);
  const [listings, setListings] = useState([]);
  const [shopBoost, setShopBoost] = useState(null);
  const [loading, setLoading] = useState(true);
  // A failed load used to paint nothing at all: `!profile` returned null, so
  // the page was blank with a toast that had already faded.
  const [loadError, setLoadError] = useState(false);
  const [isFollowing, setIsFollowing] = useState(false);
  const [listingsCount, setListingsCount] = useState(0);
  const [relistingId, setRelistingId] = useState(null);
  // Both follow and the people list are one-shot actions that landed before
  // their state update. A second tap toggled the follow back off, and a second
  // list request could answer after the first and paint the wrong people.
  const followInFlightRef = useRef(false);
  const peopleSeqRef = useRef(0);
  const [peopleList, setPeopleList] = useState(null);
  const peopleDialogRef = useRef(null);
  const peopleReturnFocusRef = useRef(null);

  // Calculate isOwnProfile early so it can be used in handleFollow and JSX
  const isOwnProfile = currentUser && (currentUser.id || currentUser._id) === id;

  useEffect(() => {
    // Never keep showing the previous seller's identity, closet or boost badge
    // while the profile now in the URL loads (or if it fails to load).
    setProfile(null);
    setListings([]);
    setShopBoost(null);
    setLoadError(false);
    setLoading(true);
    fetchProfile();
    // eslint-disable-next-line
  }, [id]);

  // Sequence guard: two profiles can be loading at once (open A, then B).
  // Without it A's slower response lands last and paints A's name, stats and
  // closet under B's URL — the wrong person's data on the wrong page.
  const profileSeqRef = useRef(0);
  const fetchProfile = async () => {
    const seq = ++profileSeqRef.current;
    const isCurrent = () => seq === profileSeqRef.current;
    try {
      const [userRes, listingsRes] = await Promise.all([
        api.get(`/users/${id}`),
        api.get(`/listings/user/${id}?limit=20`),
      ]);
      if (!isCurrent()) return;
      const nextListings = Array.isArray(listingsRes.data?.listings) ? listingsRes.data.listings : [];
      const rawCount = Number(userRes.data.listingsCount);
      setProfile(userRes.data.user);
      setListingsCount(Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : nextListings.length);
      setListings(nextListings);
      setLoadError(false);
      // Public shop-boost status: the seller dashboard owns buying/ending the
      // boost, but a visitor could not see that a closet was boosted at all.
      api.get(`/shop-boost/status/${id}`)
        .then((res) => { if (isCurrent()) setShopBoost(res.data); })
        .catch(() => { if (isCurrent()) setShopBoost(null); });
      if (currentUser) {
        setIsFollowing(
          userRes.data.user.followers?.some(
            (f) => (f._id || f) === (currentUser.id || currentUser._id)
          ) || false
        );
      }
    } catch (error) {
      if (isCurrent()) setLoadError(true);
    }
    if (isCurrent()) setLoading(false);
  };

  // A sold piece can go back up as a fresh listing ("reposh"); the server
  // copies title, photos and attributes and leaves the sold record intact.
  const handleRelist = async (listing) => {
    setRelistingId(listing._id);
    try {
      const res = await api.post(`/listings/${listing._id}/relist`, {});
      toast.success('Relisted — your copy is live');
      const created = res?.data?.listing;
      if (created?._id) navigate(`/listing/${created._id}`);
      else fetchProfile();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to relist item');
    } finally {
      setRelistingId(null);
    }
  };

  // Followers/Following counts were dead text even though the server exposes
  // both lists. Opening one loads the people, closes on Escape or the backdrop,
  // and hands focus back to the count that was clicked.
  const openPeopleList = async (kind, trigger) => {
    if (trigger) peopleReturnFocusRef.current = trigger;
    const seq = ++peopleSeqRef.current;
    setPeopleList({ kind, loading: true, users: [], error: '' });
    try {
      const res = await api.get(`/users/${id}/${kind}`);
      // Only the list opened last may paint.
      if (seq !== peopleSeqRef.current) return;
      setPeopleList({ kind, loading: false, users: Array.isArray(res.data) ? res.data : [], error: '' });
    } catch (error) {
      if (seq !== peopleSeqRef.current) return;
      setPeopleList({ kind, loading: false, users: [], error: 'Could not load this list.' });
    }
  };

  const closePeopleList = () => {
    setPeopleList(null);
    peopleReturnFocusRef.current?.focus?.();
  };

  const peopleOpen = Boolean(peopleList);

  useEffect(() => {
    if (!peopleOpen) return undefined;
    const handleKey = (event) => {
      if (event.key === 'Escape') {
        setPeopleList(null);
        peopleReturnFocusRef.current?.focus?.();
      }
    };
    document.addEventListener('keydown', handleKey);
    peopleDialogRef.current?.focus();
    return () => document.removeEventListener('keydown', handleKey);
  }, [peopleOpen]);

  const handleFollow = async () => {
    if (!currentUser) {
      toast.error('Please login to follow');
      return;
    }
    if (isOwnProfile) {
      toast.error('Cannot follow yourself');
      return;
    }
    // Two POSTs toggle the follow twice: the buyer ends up not following while
    // two opposite toasts claim otherwise.
    if (followInFlightRef.current) return;
    followInFlightRef.current = true;
    try {
      const res = await api.post(`/users/${id}/follow`);
      setIsFollowing(res.data.following);
      // Update profile to reflect new follower count
      setProfile(prev => ({
        ...prev,
        followers: res.data.following 
          ? [...(prev.followers || []), { _id: currentUser._id || currentUser.id }]
          : (prev.followers || []).filter(f => (f._id || f) !== (currentUser._id || currentUser.id))
      }));
      toast.success(res.data.following ? 'Following!' : 'Unfollowed');
    } catch (error) {
      console.error('Follow error:', error);
      toast.error(error.response?.data?.message || 'Failed to follow');
    } finally {
      followInFlightRef.current = false;
    }
  };

  if (loading) return (
    <div className="page-container">
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16, padding: 40 }}>
        <div className="skeleton skeleton-avatar" style={{ width: 120, height: 120 }} />
        <div className="skeleton skeleton-text-lg" style={{ width: 200 }} />
        <div className="skeleton skeleton-text" style={{ width: 300 }} />
        <div style={{ display: 'flex', gap: 24 }}>
          {[1, 2, 3].map(i => <div key={i} className="skeleton skeleton-text" style={{ width: 80 }} />)}
        </div>
      </div>
    </div>
  );

  if (loadError) return (
    <div className="page-container">
      <div className="empty-state" role="alert">
        <div className="empty-state-icon"><FaTshirt aria-hidden="true" /></div>
        <h2>Could not load this profile</h2>
        <p>Check your connection and try again.</p>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => { setLoading(true); fetchProfile(); }}>Try again</button>
      </div>
    </div>
  );

  if (!profile) return null;

  return (
    <div className="page-container">
      {/* Cover */}
      <div style={{
        background: 'linear-gradient(135deg, var(--td-secondary) 0%, #1A1A33 50%, var(--td-primary) 100%)',
        borderRadius: 'var(--td-radius-xl)',
        height: 200,
        marginBottom: -60,
        position: 'relative',
        animation: 'fadeInUp 0.4s ease-out',
      }}>
        <div style={{
          position: 'absolute',
          inset: 0,
          borderRadius: 'var(--td-radius-xl)',
          background: 'radial-gradient(circle at 30% 50%, rgba(255, 255, 255, 0.08) 0%, transparent 50%)',
        }} />
      </div>

      {/* Profile Card */}
      <div className="profile-header" style={{ animation: 'fadeInUp 0.5s ease-out 0.1s both', borderRadius: 'var(--td-radius-xl)' }}>
        <div style={{ flexShrink: 0 }}>
          <img
            src={profile.avatar || `https://ui-avatars.com/api/?name=${encodeURIComponent(profile.name || 'U')}&background=FF385C&color=fff&size=200`}
            alt={profile.name}
            className="profile-avatar"
          />
        </div>
        <div className="profile-info" style={{ paddingTop: 16 }}>
          <h1 style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {profile.name}
            {profile.isVerified && <FaCheckCircle size={22} color="var(--td-primary)" title="Verified Seller" />}
            {shopBoost?.active && (
              <span className="badge badge-primary" title={`Shop boost: ${shopBoost.tier || 'active'}`}>Boosted shop</span>
            )}
          </h1>
          {isOwnProfile && (
            <div style={{ marginTop: 8 }}>
              <SellerStatusPill />
            </div>
          )}
          {profile.closetName && <p className="closet-name"><FaStore aria-hidden="true" /> {profile.closetName}</p>}
          {profile.location && (
            <p className="profile-location"><FaMapMarkerAlt /> {profile.location}</p>
          )}
          {profile.bio && <p className="profile-bio">{profile.bio}</p>}
          {/* Social Links */}
          {profile.socialLinks && Object.entries(profile.socialLinks).filter(([, v]) => v).length > 0 && (
            <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
              {profile.socialLinks.instagram && <a href={`https://instagram.com/${profile.socialLinks.instagram}`} target="_blank" rel="noopener noreferrer" className="btn btn-outline btn-sm"><FaInstagram aria-hidden="true" /> Instagram</a>}
              {profile.socialLinks.tiktok && <a href={`https://tiktok.com/@${profile.socialLinks.tiktok}`} target="_blank" rel="noopener noreferrer" className="btn btn-outline btn-sm"><FaTiktok aria-hidden="true" /> TikTok</a>}
              {profile.socialLinks.pinterest && <a href={`https://pinterest.com/${profile.socialLinks.pinterest}`} target="_blank" rel="noopener noreferrer" className="btn btn-outline btn-sm"><FaPinterest aria-hidden="true" /> Pinterest</a>}
              {profile.socialLinks.youtube && <a href={`https://youtube.com/@${profile.socialLinks.youtube}`} target="_blank" rel="noopener noreferrer" className="btn btn-outline btn-sm"><FaYoutube aria-hidden="true" /> YouTube</a>}
            </div>
          )}
          {/* Seller Stats */}
          {!isOwnProfile && profile.stats && (
            <div style={{ display: 'flex', gap: 16, marginTop: 8, fontSize: 12, color: 'var(--td-text-tertiary)' }}>
              {profile.stats.responseRate > 0 && <span><FaEnvelope aria-hidden="true" /> {profile.stats.responseRate}% response rate</span>}
              {profile.stats.shipTime > 0 && <span><FaTruck aria-hidden="true" /> Ships in {profile.stats.shipTime} days</span>}
              {profile.stats.ratingCount > 0 && <span><FaStar aria-hidden="true" /> {profile.stats.avgRating?.toFixed(1)} ({profile.stats.ratingCount})</span>}
            </div>
          )}
          <div className="profile-stats">
            <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
              <strong style={{ fontSize: 20 }}>{listingsCount}</strong>
              <span style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>Listings</span>
            </span>
            <button
              type="button"
              onClick={(event) => openPeopleList('followers', event.currentTarget)}
              aria-haspopup="dialog"
              style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', font: 'inherit' }}
            >
              <strong style={{ fontSize: 20 }}>{profile.followers?.length || 0}</strong>
              <span style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>Followers</span>
            </button>
            <button
              type="button"
              onClick={(event) => openPeopleList('following', event.currentTarget)}
              aria-haspopup="dialog"
              style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', font: 'inherit' }}
            >
              <strong style={{ fontSize: 20 }}>{profile.following?.length || 0}</strong>
              <span style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>Following</span>
            </button>
          </div>
          <div className="profile-actions">
            {isOwnProfile ? (
              <>
                <Link to="/settings" className="btn btn-outline btn-sm"><FaEdit size={14} /> Edit Profile</Link>
                <Link to="/sell" className="btn btn-primary btn-sm"><FaTshirt size={14} /> Sell Something</Link>
              </>
            ) : (
              currentUser && (
                <button className={`btn ${isFollowing ? 'btn-outline' : 'btn-primary'}`} onClick={handleFollow}>
                  {isFollowing ? <><FaUserMinus size={14} /> Unfollow</> : <><FaUserPlus size={14} /> Follow</>}
                </button>
              )
            )}
          </div>
        </div>
      </div>

      {/* Listings */}
      <div style={{ marginTop: 'var(--td-space-xl)' }}>
        <div className="section-header">
          <h2 className="section-title">
            {isOwnProfile ? 'My Closet' : `${profile.name}'s Closet`}
          </h2>
        </div>
        {listings.length === 0 ? (
          <div className="empty-state" style={{ animation: 'fadeInUp 0.4s ease-out' }}>
            <div className="empty-state-icon"><FaTshirt aria-hidden="true" /></div>
            <h2>No listings yet</h2>
            <p>{isOwnProfile ? 'Start selling items from your closet!' : 'This seller hasn\'t listed anything yet.'}</p>
            {isOwnProfile && <Link to="/sell" className="btn btn-primary">Create First Listing</Link>}
          </div>
        ) : (
          <div className="listings-grid">
            {listings.map((listing, i) => (
              <div key={listing._id} style={{ animation: `fadeInUp 0.4s ease-out ${i * 0.03}s both` }}>
                <ListingCard listing={listing} />
                {isOwnProfile && listing.sold && (
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    style={{ marginTop: 8, width: '100%' }}
                    onClick={() => handleRelist(listing)}
                    disabled={relistingId === listing._id}
                  >
                    {relistingId === listing._id ? 'Relisting...' : 'Relist sold item'}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {peopleList && (
        <div
          className="modal-overlay"
          onMouseDown={(event) => { if (event.target === event.currentTarget) closePeopleList(); }}
        >
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="people-list-title"
            ref={peopleDialogRef}
            tabIndex={-1}
            style={{ padding: 'var(--td-space-lg)' }}
          >
            <div className="flex-between" style={{ marginBottom: 12 }}>
              <h2 id="people-list-title" style={{ margin: 0, fontSize: 20 }}>
                {peopleList.kind === 'followers' ? 'Followers' : 'Following'}
              </h2>
              <button type="button" className="btn btn-sm btn-outline" onClick={closePeopleList}>Close</button>
            </div>

            {peopleList.loading && <p role="status" style={{ color: 'var(--td-text-tertiary)' }}>Loading...</p>}

            {peopleList.error && (
              <div role="alert" style={{ color: 'var(--td-error)' }}>
                <p>{peopleList.error}</p>
                <button type="button" className="btn btn-sm btn-outline" onClick={() => openPeopleList(peopleList.kind)}>Try again</button>
              </div>
            )}

            {!peopleList.loading && !peopleList.error && peopleList.users.length === 0 && (
              <p style={{ color: 'var(--td-text-tertiary)' }}>
                {peopleList.kind === 'followers' ? 'No followers yet.' : 'Not following anyone yet.'}
              </p>
            )}

            {!peopleList.loading && !peopleList.error && peopleList.users.length > 0 && (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>
                {peopleList.users.map((person) => (
                  <li key={person._id}>
                    <Link
                      to={`/profile/${person._id}`}
                      onClick={closePeopleList}
                      style={{ display: 'flex', gap: 12, alignItems: 'center', padding: '8px 4px', textDecoration: 'none', color: 'inherit' }}
                    >
                      <img
                        src={person.avatar || `https://ui-avatars.com/api/?name=${encodeURIComponent(person.name || 'U')}&background=FF385C&color=fff&size=64`}
                        alt=""
                        width={40}
                        height={40}
                        style={{ borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }}
                      />
                      <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                        <strong>{person.name}</strong>
                        {person.bio && (
                          <span style={{ fontSize: 12, color: 'var(--td-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {person.bio}
                          </span>
                        )}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default Profile;