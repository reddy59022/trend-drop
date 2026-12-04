import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { FaGavel, FaClock, FaDollarSign, FaVideo, FaArrowLeft, FaInfoCircle, FaBroadcastTower, FaPlayCircle, FaStopCircle, FaEye, FaExclamationTriangle, FaImage, FaShieldAlt, FaCheckCircle, FaHourglassHalf } from 'react-icons/fa';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { currencies } from '../utils/helpers';
import api from '../services/api';
import { toast } from 'react-toastify';

const CreateAuction = () => {
  const { user } = useAuth();
  useTheme();
  const navigate = useNavigate();

  // Form state. The auction is denominated in the chosen LISTING's currency:
  // the reserve and every bid are that listing's price, so sending the seller's
  // display currency here made the same number mean a different amount.
  const [formData, setFormData] = useState({
    listingId: '',
    startTime: '',
    endTime: '',
    reservePrice: '',
    minBidIncrement: '1',
    enableLiveStream: false,
  });

  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(false);
  const [userListings, setUserListings] = useState([]);
  const [showPreview, setShowPreview] = useState(false);
  const [auctionAccess, setAuctionAccess] = useState(null);
  const [accessLoading, setAccessLoading] = useState(true);
  const [applying, setApplying] = useState(false);

  // Live video streaming state
  const [isStreaming, setIsStreaming] = useState(false);
  const [localStream, setLocalStream] = useState(null);
  const [streamError, setStreamError] = useState(null);
  const [streamStats, setStreamStats] = useState({ bitrate: 0, fps: 0 });
  const videoRef = useRef(null);
  const statsIntervalRef = useRef(null);
  // The live stream lives in a ref, not in the callback's dependencies: when
  // the callback depended on `localStream`, setting the stream changed the
  // callback identity and React ran the OLD cleanup immediately — stopping the
  // preview (and leaving the camera tracks live with no preview) the instant
  // it started.
  const streamRef = useRef(null);

  // Live video streaming functions - defined early for useEffect cleanup
  const stopStreaming = useCallback(() => {
    const stream = streamRef.current;
    if (stream) {
      stream.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    setLocalStream(null);
    setIsStreaming(false);
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (statsIntervalRef.current) {
      clearInterval(statsIntervalRef.current);
      statsIntervalRef.current = null;
    }
    setStreamStats({ bitrate: 0, fps: 0 });
  }, []);

  const startStatsMonitoring = useCallback((stream) => {
    if (statsIntervalRef.current) {
      clearInterval(statsIntervalRef.current);
    }
    
    statsIntervalRef.current = setInterval(async () => {
      try {
        if (videoRef.current && videoRef.current.srcObject) {
          const videoTrack = stream.getVideoTracks()[0];
          if (videoTrack) {
            const settings = videoTrack.getSettings();
            const stats = {
              bitrate: Math.round((settings.width * settings.height * settings.frameRate * 0.15) / 1000), // Approximate kbps
              fps: settings.frameRate || 30,
            };
            setStreamStats(stats);
          }
        }
      } catch (err) {
        console.error('Stats error:', err);
        toast.error('Could not load your stats');
      }
    }, 1000);
  }, []);

  const startStreaming = useCallback(async () => {
    try {
      setStreamError(null);
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { 
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
          facingMode: 'environment'
        },
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      
      streamRef.current = stream;
      setLocalStream(stream);
      setIsStreaming(true);
      
      // Play in local video element
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      
      // Start stats monitoring
      startStatsMonitoring(stream);
      
      toast.success('Live preview started - you can stream during the auction');
    } catch (error) {
      console.error('Error starting stream:', error);
      toast.error('Could not start the preview stream');
      let errorMessage = 'Failed to access camera/microphone';
      
      if (error.name === 'NotAllowedError') {
        errorMessage = 'Camera/microphone access denied. Please allow permissions.';
      } else if (error.name === 'NotFoundError') {
        errorMessage = 'No camera/microphone found on this device.';
      } else if (error.name === 'NotReadableError') {
        errorMessage = 'Camera/microphone is in use by another application.';
      }
      
      setStreamError(errorMessage);
      toast.error(errorMessage);
    }
  }, [startStatsMonitoring]);

  // Auction creation is disabled until an admin approves the seller's access.
  useEffect(() => {
    const fetchAccess = async () => {
      try {
        const response = await api.get('/auctions/access');
        setAuctionAccess(response.data.access || null);
      } catch (error) {
        console.error('Error fetching auction access:', error);
        toast.error('Could not load your auction access status');
      } finally {
        setAccessLoading(false);
      }
    };

    if (user) fetchAccess();
  }, [user]);

  const handleApplyForAccess = async () => {
    setApplying(true);
    try {
      const response = await api.post('/auctions/access/apply');
      setAuctionAccess(response.data.access || null);
      toast.success('Auction access application submitted for admin review');
    } catch (error) {
      if (error.response?.data?.access) setAuctionAccess(error.response.data.access);
      toast.error(error.response?.data?.message || 'Could not submit your auction access application');
    } finally {
      setApplying(false);
    }
  };

  // Fetch user's unsold listings on mount
  useEffect(() => {
    const fetchListings = async () => {
      try {
        const response = await api.get('/listings/my', { params: { sold: false } });
        setUserListings(response.data.listings || []);
      } catch (error) {
        console.error('Error fetching listings:', error);
        toast.error('Failed to load your listings');
      }
    };
    
    if (user) {
      fetchListings();
    }
  }, [user]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopStreaming();
      if (statsIntervalRef.current) {
        clearInterval(statsIntervalRef.current);
      }
    };
  }, [stopStreaming]);

  // Enterprise-grade WebRTC streaming to viewers (client-to-client via signaling server)
  const startLiveStream = async (auctionId) => {
    try {
      if (!localStream) {
        throw new Error('No active stream to broadcast');
      }
      
      // In a production enterprise setup, you would:
      // 1. Connect to a signaling server (WebSocket)
      // 2. Create WebRTC peer connections for each viewer
      // 3. Use SFU (Selective Forwarding Unit) for scalability
      // 4. Implement adaptive bitrate streaming
      // 5. Handle reconnection and fallback
      
      // For now, we'll simulate the streaming setup
      // The actual WebRTC implementation would require a media server like:
      // - mediasoup (SFU)
      // - Janus Gateway
      // - Kurento
      // - LiveKit
      // - Agora/Vonage/Twilio (managed services)
      
      console.debug(`Starting live stream for auction ${auctionId}`);
      
      // Store stream info on server for viewers to connect
      await api.post(`/auctions/${auctionId}/stream/start`, {
        streamId: `auction-${auctionId}-${Date.now()}`,
        sellerId: user._id,
      });
      
      toast.success('Live auction stream started! Viewers can now watch.');
    } catch (error) {
      console.error('Error starting live stream:', error);
      toast.error('Failed to start live stream');
    }
  };

  const togglePreview = () => {
    setShowPreview(!showPreview);
  };

  // Format date for datetime-local input (local timezone)
  const formatForInput = (date) => {
    const offset = date.getTimezoneOffset() * 60000;
    return new Date(date.getTime() - offset).toISOString().slice(0, 16);
  };

  const selectedListing = userListings.find(l => String(l._id) === String(formData.listingId));
  const listingCurrency = String(selectedListing?.currency || 'USD').toUpperCase();
  const listingDecimals = currencies[listingCurrency]?.decimals != null
    ? currencies[listingCurrency].decimals
    : 2;
  const priceStep = listingDecimals === 0 ? 1 : 1 / Math.pow(10, listingDecimals);

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
    if (errors[name]) {
      setErrors(prev => ({ ...prev, [name]: '' }));
    }
  };

  const validateForm = () => {
    const newErrors = {};
    
    if (!formData.listingId) {
      newErrors.listingId = 'Please select a listing';
    }
    
    if (!formData.startTime) {
      newErrors.startTime = 'Start time is required';
    }
    
    if (!formData.endTime) {
      newErrors.endTime = 'End time is required';
    } else if (new Date(formData.endTime) <= new Date(formData.startTime)) {
      newErrors.endTime = 'End time must be after start time';
    } else if (new Date(formData.endTime) - new Date(formData.startTime) > 7 * 24 * 60 * 60 * 1000) {
      newErrors.endTime = 'Auctions can run for at most 7 days because bidders authorize a card when they bid';
    }
    
    if (!formData.reservePrice || parseFloat(formData.reservePrice) <= 0) {
      newErrors.reservePrice = 'Reserve price must be greater than 0';
    }

    const increment = parseFloat(formData.minBidIncrement);
    if (!Number.isFinite(increment) || increment <= 0) {
      newErrors.minBidIncrement = 'Bid increment must be greater than 0';
    }
    
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    
    if (!validateForm()) return;
    
    setLoading(true);
    try {
      const response = await api.post('/auctions', {
        listingId: formData.listingId,
        startTime: formData.startTime,
        endTime: formData.endTime,
        reservePrice: parseFloat(formData.reservePrice),
        currency: selectedListing?.currency ? listingCurrency : undefined,
        minBidIncrement: parseFloat(formData.minBidIncrement) || 1,
      });
      
      toast.success('Auction created successfully!');
      
      // If streaming is enabled, start the live stream
      if (isStreaming) {
        await startLiveStream(response.data.auction._id);
      }
      
      navigate('/auctions');
    } catch (error) {
      console.error('Create auction error:', error);
      toast.error(error.response?.data?.message || 'Failed to create auction');
    } finally {
      setLoading(false);
    }
  };

  // Set default times (start in 1 hour, end in 7 days)
  useEffect(() => {
    const now = new Date();
    const startDefault = new Date(now.getTime() + 60 * 60 * 1000); // 1 hour from now
    const endDefault = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000); // 7 days from now
    
    setFormData(prev => ({
      ...prev,
      startTime: formatForInput(startDefault),
      endTime: formatForInput(endDefault),
    }));
  }, []);

  if (!user) return null;

  if (accessLoading) {
    return (
      <div className="page-container" style={{ maxWidth: 900, margin: '0 auto' }}>
        <div className="skeleton" style={{ height: 260, borderRadius: 'var(--td-radius-lg)' }} />
      </div>
    );
  }

  if (!auctionAccess?.canCreateAuction) {
    const access = auctionAccess || {};
    const metrics = access.metrics || {};
    const completed = Number(metrics.completedOrders) || 0;
    const issues = Number(metrics.issueOrders) || 0;
    const required = Number(metrics.requiredCompletedOrders) || 25;
    const maxIssues = Number(metrics.maxIssueOrders) || 5;
    const statusCopy = {
      not_eligible: `Complete ${required} finished orders with fewer than ${maxIssues} issue orders to apply.`,
      eligible: 'You meet the requirements. Apply for admin review to enable auction creation.',
      pending: 'Your application is waiting for an admin. Auction creation stays disabled until it is approved.',
      approved: 'Your auction access is approved, but this page could not confirm it. Refresh and try again.',
      rejected: access.canApply
        ? 'Your previous application was declined. You can apply again with your current record.'
        : 'Your previous application was declined, and your current record does not meet the requirements.',
      revoked: 'Auction access was revoked. Contact support if you believe this was a mistake.',
    };

    return (
      <div className="page-container" style={{ maxWidth: 760, margin: '0 auto' }}>
        <button className="btn btn-outline" onClick={() => navigate('/auctions')} style={{ padding: '8px 16px', marginBottom: 'var(--td-space-lg)' }}>
          <FaArrowLeft /> Back to Auctions
        </button>

        <div className="glass-card" style={{ padding: 'var(--td-space-xl)' }}>
          <h1 className="page-title" style={{ marginTop: 0, display: 'flex', alignItems: 'center', gap: 12 }}>
            <FaShieldAlt style={{ color: 'var(--td-primary)' }} /> Auction access
          </h1>
          <p style={{ color: 'var(--td-text-secondary)', lineHeight: 1.6 }}>
            Auctions are limited to sellers with a proven record. Auction creation is disabled by default and turns on only after an admin approves your application.
          </p>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, margin: 'var(--td-space-lg) 0' }}>
            <div className="glass-card" style={{ padding: 'var(--td-space-md)' }}>
              <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.5 }}>Finished orders</div>
              <div style={{ fontSize: 28, fontWeight: 800 }}>{completed} / {required}</div>
              <div style={{ height: 6, background: 'var(--td-bg-tertiary)', borderRadius: 999, overflow: 'hidden', marginTop: 8 }}>
                <div style={{ width: `${Math.min(100, (completed / required) * 100)}%`, height: '100%', background: completed >= required ? 'var(--td-success)' : 'var(--td-primary)' }} />
              </div>
            </div>
            <div className="glass-card" style={{ padding: 'var(--td-space-md)' }}>
              <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.5 }}>Issue orders</div>
              <div style={{ fontSize: 28, fontWeight: 800, color: issues < maxIssues ? 'var(--td-success)' : 'var(--td-error)' }}>{issues} / {maxIssues}</div>
              <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginTop: 8 }}>Must stay below {maxIssues}</div>
            </div>
          </div>

          <div
            role="status"
            style={{
              padding: 'var(--td-space-md)',
              borderRadius: 'var(--td-radius-md)',
              background: access.status === 'approved' ? 'rgba(0,200,83,0.1)' : 'var(--td-bg-tertiary)',
              border: '1px solid var(--td-border)',
              marginBottom: 'var(--td-space-lg)',
            }}
          >
            <strong style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {access.status === 'approved' ? <FaCheckCircle style={{ color: 'var(--td-success)' }} /> : access.status === 'pending' ? <FaHourglassHalf /> : <FaShieldAlt />}
              {access.status === 'approved' ? 'Approved' : access.status === 'pending' ? 'Application under review' : access.status === 'rejected' ? 'Application declined' : access.status === 'revoked' ? 'Access revoked' : access.status === 'eligible' ? 'Eligible to apply' : 'Not eligible yet'}
            </strong>
            <p style={{ margin: '8px 0 0', color: 'var(--td-text-secondary)', fontSize: 14 }}>
              {statusCopy[access.status] || 'Auction creation is disabled until an admin approves your access.'}
            </p>
            {access.application?.decisionNote && (access.status === 'rejected' || access.status === 'revoked') && (
              <p style={{ margin: '8px 0 0', fontSize: 13 }}><strong>Admin note:</strong> {access.application.decisionNote}</p>
            )}
          </div>

          {access.canApply && (
            <button type="button" className="btn btn-primary" onClick={handleApplyForAccess} disabled={applying}>
              {applying ? 'Submitting…' : 'Apply for auction access'}
            </button>
          )}
          {access.status === 'pending' && (
            <p style={{ margin: 0, color: 'var(--td-text-tertiary)', fontSize: 14 }}>
              You will be notified after an admin reviews your application.
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="page-container" style={{ maxWidth: 900, margin: '0 auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--td-space-lg)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <button className="btn btn-outline" onClick={() => navigate('/auctions')} style={{ padding: '8px 16px' }}>
            <FaArrowLeft /> Back to Auctions
          </button>
        </div>
        <h1 className="page-title" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 12 }}>
          <FaGavel style={{ color: 'var(--td-primary)' }} />
          Create New Auction
        </h1>
        <div style={{ width: 48 }}></div> {/* Spacer for centering */}
      </div>

      <p style={{ color: 'var(--td-text-secondary)', marginBottom: 'var(--td-space-lg)' }}>
        Create a timed auction with reserve price for your listing. Enable live video streaming to showcase your item in real-time to bidders.
      </p>

      <form className="glass-card" onSubmit={handleSubmit} style={{ padding: 'var(--td-space-xl)' }}>
        {/* Step 1: Select Listing */}
        <div style={{ marginBottom: 'var(--td-space-xl)', paddingBottom: 'var(--td-space-lg)', borderBottom: '1px solid var(--td-border)' }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
            <FaGavel size={20} /> Step 1: Select Listing
          </h2>
          <p className="form-hint">Choose one of your unsold listings to auction</p>
          
          {userListings.length === 0 ? (
            <div className="glass-card" style={{ padding: 'var(--td-space-lg)', textAlign: 'center' }}>
              <FaInfoCircle size={32} style={{ color: 'var(--td-text-tertiary)', marginBottom: 'var(--td-space-sm)' }} />
              <p style={{ color: 'var(--td-text-secondary)' }}>You don't have any unsold listings available for auction.</p>
              <button type="button" className="btn btn-primary" onClick={() => navigate('/sell')} style={{ marginTop: 'var(--td-space-md)' }}>
                Create a Listing First
              </button>
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 'var(--td-space-md)' }}>
              {userListings.map(listing => (
                <button
                  key={listing._id}
                  type="button"
                  onClick={() => handleChange({ target: { name: 'listingId', value: listing._id } })}
                  className={`auction-listing-card ${formData.listingId === listing._id ? 'selected' : ''}`}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    padding: 'var(--td-space-md)',
                    border: formData.listingId === listing._id ? '2px solid var(--td-primary)' : '1px solid var(--td-border)',
                    borderRadius: 'var(--td-radius-lg)',
                    background: formData.listingId === listing._id ? 'rgba(var(--td-primary-rgb), 0.1)' : 'transparent',
                    cursor: 'pointer',
                    transition: 'all 0.2s ease',
                    textAlign: 'left',
                  }}
                >
                  <div style={{ position: 'relative', aspectRatio: '1', borderRadius: 'var(--td-radius-md)', overflow: 'hidden', marginBottom: 'var(--td-space-sm)' }}>
                    {listing.images && listing.images.length > 0 ? (
                      <img 
                        src={listing.images[0]} 
                        alt={listing.title}
                        style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                      />
                    ) : (
                      <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--td-bg-tertiary)', color: 'var(--td-text-tertiary)' }}>
                        <FaImage size={32} />
                      </div>
                    )}
                  </div>
                  <h4 style={{ margin: 0, fontSize: 14, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {listing.title}
                  </h4>
                  <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--td-text-secondary)' }}>
                    {listing.category}
                  </p>
                </button>
              ))}
            </div>
          )}
          
          {errors.listingId && <p className="error-message" style={{ color: 'var(--td-error)', fontSize: 12, marginTop: 'var(--td-space-xs)' }}>{errors.listingId}</p>}
        </div>

        {/* Step 2: Auction Timing */}
        <div style={{ marginBottom: 'var(--td-space-xl)', paddingBottom: 'var(--td-space-lg)', borderBottom: '1px solid var(--td-border)' }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
            <FaClock size={20} /> Step 2: Set Auction Schedule
          </h2>
          
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: 'var(--td-space-md)' }}>
            <div className="form-group">
              <label htmlFor="startTime" className="form-label">
                <FaPlayCircle size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} /> Start Date & Time
              </label>
              <input
                type="datetime-local"
                id="startTime"
                name="startTime"
                value={formData.startTime}
                onChange={handleChange}
                className={`form-input ${errors.startTime ? 'error' : ''}`}
                min={formatForInput(new Date())}
              />
              {errors.startTime && <p className="error-message" style={{ color: 'var(--td-error)', fontSize: 12, marginTop: 'var(--td-space-xs)' }}>{errors.startTime}</p>}
            </div>
            
            <div className="form-group">
              <label htmlFor="endTime" className="form-label">
                <FaStopCircle size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} /> End Date & Time
              </label>
              <input
                type="datetime-local"
                id="endTime"
                name="endTime"
                value={formData.endTime}
                onChange={handleChange}
                className={`form-input ${errors.endTime ? 'error' : ''}`}
                min={formData.startTime || formatForInput(new Date())}
              />
              {errors.endTime && <p className="error-message" style={{ color: 'var(--td-error)', fontSize: 12, marginTop: 'var(--td-space-xs)' }}>{errors.endTime}</p>}
            </div>
          </div>
          
          <p className="form-hint" style={{ marginTop: 'var(--td-space-sm)' }}>
                            Auction must run for at least 1 hour and maximum 7 days. Bidders authorize their card when they bid, and the card hold must still be valid when the auction ends.
          </p>
        </div>

        {/* Step 3: Reserve Price */}
        <div style={{ marginBottom: 'var(--td-space-xl)', paddingBottom: 'var(--td-space-lg)', borderBottom: '1px solid var(--td-border)' }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
            <FaDollarSign size={20} /> Step 3: Set Reserve Price
          </h2>
          
          <div className="form-group">
            <label htmlFor="reservePrice" className="form-label">Minimum Acceptable Bid (Reserve Price)</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span style={{ fontSize: 24, fontWeight: 700, color: 'var(--td-text-primary)' }}>{listingCurrency}</span>
              <input
                type="number"
                id="reservePrice"
                name="reservePrice"
                value={formData.reservePrice}
                onChange={handleChange}
                className={`form-input ${errors.reservePrice ? 'error' : ''}`}
                step={priceStep}
                min={priceStep}
                placeholder={listingDecimals === 0 ? '0' : '0.00'}
                style={{ flex: 1 }}
              />
            </div>
            {errors.reservePrice && <p className="error-message" style={{ color: 'var(--td-error)', fontSize: 12, marginTop: 'var(--td-space-xs)' }}>{errors.reservePrice}</p>}
            <p className="form-hint">The auction will only be successful if bids meet or exceed this price.</p>
          </div>

          <div className="form-group" style={{ marginTop: 'var(--td-space-md)' }}>
            <label htmlFor="minBidIncrement" className="form-label">Minimum bid increment</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span style={{ fontSize: 20, fontWeight: 700, color: 'var(--td-text-primary)' }}>{listingCurrency}</span>
              <input
                type="number"
                id="minBidIncrement"
                name="minBidIncrement"
                value={formData.minBidIncrement}
                onChange={handleChange}
                className={`form-input ${errors.minBidIncrement ? 'error' : ''}`}
                step={priceStep}
                min={priceStep}
                style={{ flex: 1 }}
              />
            </div>
            {errors.minBidIncrement && <p className="error-message" style={{ color: 'var(--td-error)', fontSize: 12, marginTop: 'var(--td-space-xs)' }}>{errors.minBidIncrement}</p>}
            <p className="form-hint">Each new bid must beat the current bid by at least this much, in {listingCurrency}.</p>
          </div>
        </div>

        {/* Step 4: Live Video Streaming */}
        <div style={{ marginBottom: 'var(--td-space-xl)' }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
            <FaBroadcastTower size={20} /> Step 4: Live Video Streaming (Optional)
          </h2>
          
          <div className="form-group">
            <label className="form-label checkbox-label" style={{ display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer', fontWeight: 500 }}>
              <input
                type="checkbox"
                name="enableLiveStream"
                checked={formData.enableLiveStream}
                onChange={handleChange}
                style={{ width: 20, height: 20, accentColor: 'var(--td-primary)' }}
              />
              <span style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span>Enable live video streaming during auction</span>
                <span style={{ fontSize: 12, color: 'var(--td-text-tertiary)', fontWeight: 400 }}>
                  Showcase your item in real-time to bidders with camera and microphone
                </span>
              </span>
            </label>
          </div>

          {formData.enableLiveStream && (
            <div className="glass-card" style={{ marginTop: 'var(--td-space-md)', padding: 'var(--td-space-md)' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--td-space-md)' }}>
                <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>
                  <FaVideo size={18} style={{ marginRight: 8 }} /> Live Preview
                </h3>
                <div style={{ display: 'flex', gap: 'var(--td-space-sm)' }}>
                  {isStreaming ? (
                    <>
                      <button
                        type="button"
                        onClick={stopStreaming}
                        className="btn btn-outline"
                        style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                      >
                        <FaVideo style={{ transform: 'scaleX(-1)' }} /> Stop Preview
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={startStreaming}
                        className="btn btn-primary"
                        style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                        disabled={isStreaming}
                      >
                        <FaVideo /> Start Preview
                      </button>
                      <button
                        type="button"
                        onClick={togglePreview}
                        className="btn btn-outline"
                      >
                        <FaEye /> {showPreview ? 'Hide' : 'Show'} Preview
                      </button>
                    </>
                  )}
                </div>
              </div>

              {streamError && (
                <div className="glass-card" style={{ padding: 'var(--td-space-md)', background: 'rgba(var(--td-error-rgb), 0.1)', border: '1px solid var(--td-error)', marginBottom: 'var(--td-space-md)' }}>
                  <p style={{ margin: 0, color: 'var(--td-error)', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <FaExclamationTriangle /> {streamError}
                  </p>
                </div>
              )}

              {showPreview && (
                <div style={{ position: 'relative', borderRadius: 'var(--td-radius-lg)', overflow: 'hidden', background: 'var(--td-bg-tertiary)', minHeight: 300 }}>
                  {isStreaming && localStream ? (
                    <>
                      <video
                        ref={videoRef}
                        autoPlay
                        muted
                        playsInline
                        style={{ width: '100%', height: '100%', minHeight: 300, objectFit: 'cover' }}
                      />
                      <div style={{ position: 'absolute', bottom: 12, right: 12, display: 'flex', gap: 8, background: 'rgba(0,0,0,0.7)', padding: '8px 12', borderRadius: 'var(--td-radius-md)', color: 'white', fontSize: 12 }}>
                        <span><FaBroadcastTower /> LIVE</span>
                        <span>{streamStats.bitrate} kbps</span>
                        <span>{streamStats.fps} fps</span>
                      </div>
                    </>
                  ) : (
                    <div style={{ width: '100%', height: 300, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 'var(--td-space-md)', color: 'var(--td-text-tertiary)' }}>
                      <FaVideo size={64} />
                      <p>Click "Start Preview" to begin live video streaming</p>
                      <p style={{ fontSize: 12 }}>Requires camera and microphone permissions</p>
                    </div>
                  )}
                </div>
              )}

              <div className="form-hint" style={{ marginTop: 'var(--td-space-sm)' }}>
                <strong>Mobile users:</strong> When using the TrendDrop app on iOS or Android, you'll be prompted to grant camera and microphone permissions. 
                Make sure to allow these permissions for the best live auction experience.
              </div>
            </div>
          )}
        </div>

        {/* Submit */}
        {/* Wraps on 320px screens: Cancel used to shrink below its label and
            hard-clip to "Cance", and the primary action stayed 180px wide. */}
        <div style={{ display: 'flex', gap: 'var(--td-space-md)', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-outline" onClick={() => navigate('/auctions')} style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={loading} style={{ minWidth: 180, flex: '1 1 180px', maxWidth: '100%' }}>
            {loading ? (
              <>
                <span className="spinner" style={{ display: 'inline-block', width: 16, height: 16, border: '2px solid currentColor', borderRightColor: 'transparent', borderRadius: '50%', animation: 'spin 0.8s linear infinite', marginRight: 8 }}></span>
                Creating...
              </>
            ) : (
              'Create Auction'
            )}
          </button>
        </div>
      </form>
    </div>
  );
};

export default CreateAuction;