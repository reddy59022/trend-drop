import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useConfirm } from '../context/ConfirmContext';
import { useNavigate } from 'react-router-dom';
import { FaVideo, FaUpload, FaHeart, FaShare, FaChartLine, FaPlus, FaFilm, FaEye, FaTrash, FaExternalLinkAlt } from 'react-icons/fa';
import { toast } from 'react-toastify';
import api from '../services/api';
import { parseVideoUrl, isValidVideoUrl, getVideoPlatformLabel } from '../utils/videoEmbed';

const VideoShopping = () => {
  const { user } = useAuth();
  const confirmDialog = useConfirm();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [videos, setVideos] = useState([]);
  // Like/share are counters on the server. A double tap used to send two and
  // inflate the video's engagement analytics.
  const engagementRef = useRef(new Set());
  const [showUpload, setShowUpload] = useState(false);
  const [selectedListing, setSelectedListing] = useState('');
  const [userListings, setUserListings] = useState([]);
  const [videoUrl, setVideoUrl] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [duration, setDuration] = useState('15');
  const [saving, setSaving] = useState(false);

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
      const [videosRes, listingsRes] = await Promise.all([
        api.get('/video-shopping'),
        api.get('/users/me/listings')
      ]);
      setVideos(Array.isArray(videosRes.data) ? videosRes.data : (videosRes.data?.videos || []));
      // `/users/me/listings` returns `{ listings }`; normalize it here so the
      // upload form always receives an array and cannot crash on `.map()`.
      setUserListings(Array.isArray(listingsRes.data) ? listingsRes.data : (listingsRes.data?.listings || []));
    } catch (error) {
      console.error('Error fetching video data:', error);
      toast.error('Could not load videos');
    } finally {
      setLoading(false);
    }
  };

  const handleUpload = async () => {
    if (!selectedListing) return;
    if (!isValidVideoUrl(videoUrl)) {
      toast.error('Enter a YouTube, Instagram, TikTok, Vimeo, X or direct video URL');
      return;
    }
    const durationNumber = Number(duration);
    if (!Number.isFinite(durationNumber) || durationNumber <= 0 || durationNumber > 86400) {
      toast.error('Duration must be between 1 and 86400 seconds');
      return;
    }

    setSaving(true);
    try {
      await api.post('/video-shopping/upload', {
        listingId: selectedListing,
        videoUrl: videoUrl.trim(),
        duration: durationNumber,
        title: title.trim() || undefined,
        description: description.trim() || undefined,
      });
      toast.success('Video added to your shop');
      setShowUpload(false);
      setSelectedListing('');
      setVideoUrl('');
      setTitle('');
      setDescription('');
      setDuration('15');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to add video');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (video) => {
    const ok = await confirmDialog({
      title: 'Delete video?',
      message: 'This removes the video from your video shop and its analytics.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.delete(`/video-shopping/${video._id}`);
      toast.success('Video deleted');
      setVideos((current) => current.filter((item) => item._id !== video._id));
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to delete video');
    }
  };

  const withEngagement = async (key, request, failureMessage) => {
    if (engagementRef.current.has(key)) return;
    engagementRef.current.add(key);
    try {
      await request();
      fetchData();
    } catch (error) {
      toast.error(failureMessage);
    } finally {
      engagementRef.current.delete(key);
    }
  };

  const handleLike = (videoId) => withEngagement(
    `like:${videoId}`,
    () => api.post(`/video-shopping/${videoId}/like`),
    'Failed to like video',
  );

  const handleShare = (videoId) => withEngagement(
    `share:${videoId}`,
    () => api.post(`/video-shopping/${videoId}/share`),
    'Failed to share video',
  );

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
        <FaVideo /> Video Shopping
      </h1>

      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 24, flexWrap: 'wrap', gap: 16 }}>
        <div style={{ flex: 1, minWidth: 200 }}>
          <h3><FaChartLine /> Your Video Analytics</h3>
          <p>Total Videos: {videos.length}</p>
          <p>Total Views: {videos.reduce((sum, v) => sum + (v.analytics?.views || 0), 0)}</p>
          <p>Total Likes: {videos.reduce((sum, v) => sum + (v.analytics?.likes || 0), 0)}</p>
          <p>Total Shares: {videos.reduce((sum, v) => sum + (v.analytics?.shares || 0), 0)}</p>
        </div>
        
        <button onClick={() => setShowUpload(true)} className="btn btn-primary">
          <FaPlus /> Upload New Video
        </button>
      </div>

      {showUpload && (
        <div className="glass-card" style={{ padding: 20, marginBottom: 24 }}>
          <h3 style={{ marginTop: 0 }}>Upload Video</h3>
          <select 
            aria-label="Listing this video is for"
            value={selectedListing} 
            onChange={(e) => setSelectedListing(e.target.value)}
            className="input"
            style={{ width: '100%', marginBottom: 16 }}
          >
            <option value="">Select a listing</option>
            {userListings.map(listing => (
              <option key={listing._id} value={listing._id}>{listing.title}</option>
            ))}
          </select>
          <label htmlFor="video-shopping-url" className="form-label">Video URL</label>
          <input
            id="video-shopping-url"
            type="url"
            className="form-input"
            value={videoUrl}
            onChange={(e) => setVideoUrl(e.target.value)}
            placeholder="https://youtube.com/watch?v=... or https://.../clip.mp4"
            required
            style={{ width: '100%', marginBottom: 12 }}
          />
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 12, marginBottom: 12 }}>
            <div>
              <label htmlFor="video-shopping-title" className="form-label">Title (optional)</label>
              <input
                id="video-shopping-title"
                className="form-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Defaults to the listing title"
              />
            </div>
            <div>
              <label htmlFor="video-shopping-duration" className="form-label">Duration (seconds)</label>
              <input
                id="video-shopping-duration"
                type="number"
                min="1"
                max="86400"
                className="form-input"
                value={duration}
                onChange={(e) => setDuration(e.target.value)}
              />
            </div>
          </div>
          <label htmlFor="video-shopping-description" className="form-label">Description (optional)</label>
          <textarea
            id="video-shopping-description"
            className="form-input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Tell buyers what makes this piece special"
            rows={2}
            style={{ width: '100%', marginBottom: 16 }}
          />
          <div style={{ display: 'flex', gap: 12 }}>
            <button onClick={handleUpload} className="btn btn-primary" disabled={!selectedListing || !videoUrl || saving}>
              <FaUpload /> {saving ? 'Adding…' : 'Add video'}
            </button>
            <button onClick={() => setShowUpload(false)} className="btn btn-outline">
              Cancel
            </button>
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 16 }}>
        {videos.map(video => (
          <div key={video._id} className="glass-card" style={{ padding: 16 }}>
            <div style={{ position: 'relative', marginBottom: 12 }}>
              {(() => {
                const media = parseVideoUrl(video.videoUrl);
                if (media?.type === 'direct') {
                  return <video controls preload="metadata" src={video.videoUrl} style={{ width: '100%', borderRadius: 'var(--td-radius-lg)', background: '#000' }} />;
                }
                if (media && media.platform !== 'unknown' && media.embedUrl) {
                  return (
                    <iframe
                      src={media.embedUrl}
                      title={video.title || video.listing?.title || 'Product video'}
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                      allowFullScreen
                      style={{ width: '100%', aspectRatio: '16/9', border: 0, borderRadius: 'var(--td-radius-lg)', background: '#000' }}
                    />
                  );
                }
                return video.thumbnailUrl ? (
                <img src={video.thumbnailUrl} alt={video.title} style={{ width: '100%', borderRadius: 'var(--td-radius-lg)' }} />
                ) : (
                <div style={{ 
                  background: 'var(--td-primary)', 
                  aspectRatio: '16/9', 
                  borderRadius: 'var(--td-radius-lg)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}>
                  <FaFilm size={48} color="white" />
                </div>
                );
              })()}
              <div style={{ 
                position: 'absolute', 
                bottom: 8, 
                right: 8, 
                background: 'rgba(0,0,0,0.7)', 
                color: 'white', 
                padding: '4px 8px',
                borderRadius: 'var(--td-radius-full)',
                fontSize: 12
              }}>
                {video.duration}s
              </div>
            </div>
            
            <h4 style={{ margin: '0 0 8px 0' }}>{video.title || video.listing?.title}</h4>
            <p style={{ color: 'var(--td-text-secondary)', fontSize: 14, marginBottom: 12 }}>
              {video.description}
            </p>
            
            <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--td-text-secondary)', fontSize: 14, marginBottom: 12 }}>
              <span><FaEye /> {video.analytics?.views || 0}</span>
              <span><FaHeart /> {video.analytics?.likes || 0}</span>
              <span><FaShare /> {video.analytics?.shares || 0}</span>
            </div>

            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={() => handleLike(video._id)} className="btn btn-outline" style={{ flex: 1 }}>
                <FaHeart /> Like
              </button>
              <button onClick={() => handleShare(video._id)} className="btn btn-outline" style={{ flex: 1 }}>
                <FaShare /> Share
              </button>
              <button
                type="button"
                onClick={() => handleDelete(video)}
                className="btn btn-ghost"
                aria-label={`Delete video ${video.title || video.listing?.title || ''}`.trim()}
                style={{ color: 'var(--td-error)' }}
              >
                <FaTrash />
              </button>
            </div>
            {getVideoPlatformLabel(parseVideoUrl(video.videoUrl)) && (
              <a
                href={video.videoUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 10, fontSize: 12 }}
              >
                <FaExternalLinkAlt size={10} /> Open on {getVideoPlatformLabel(parseVideoUrl(video.videoUrl))}
              </a>
            )}
          </div>
        ))}

        {videos.length === 0 && (
          <div className="glass-card" style={{ padding: 40, gridColumn: '1/-1', textAlign: 'center' }}>
            <FaVideo size={64} style={{ opacity: 0.3, marginBottom: 16 }} />
            <h3>No videos yet</h3>
            <p>Upload your first product video to get started!</p>
          </div>
        )}
      </div>
    </div>
  );
};

export default VideoShopping;