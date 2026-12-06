import React, { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { io } from 'socket.io-client';
import { FaGavel, FaClock, FaArrowLeft, FaVideo, FaBroadcastTower, FaEye, FaTrophy, FaComment, FaVideoSlash, FaCheckCircle, FaTimes } from 'react-icons/fa';
import api from '../services/api';
import { getSocketBaseURL } from '../services/native';
import { useAuth } from '../context/AuthContext';
import { toast } from 'react-toastify';
import { formatPrice, formatPriceRaw, displayDateTime } from '../utils/helpers';
import MediaCarousel from '../components/MediaCarousel';
import CommentSection from '../components/CommentSection';
import useDialogA11y from '../hooks/useDialogA11y';
import { Elements } from '@stripe/react-stripe-js';
import { loadStripe } from '@stripe/stripe-js';
import StripeCheckoutForm from '../components/StripeCheckoutForm';

// STUN servers for WebRTC - helps establish direct peer connection
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const AuctionDetail = () => {
  const { id } = useParams();
  const { user, token: authToken } = useAuth();
  const navigate = useNavigate();
  const [auction, setAuction] = useState(null);
  const [loading, setLoading] = useState(true);
  const [bidAmount, setBidAmount] = useState('');
  const [pendingPayment, setPendingPayment] = useState(null);
  const [showPayModal, setShowPayModal] = useState(false);
  const [stripePromise, setStripePromise] = useState(null);
  const stripePromiseRef = useRef(null);
  const [showBidModal, setShowBidModal] = useState(false);
  const [bidStep, setBidStep] = useState('consent');
  const [bidConsent, setBidConsent] = useState(false);
  const [bidQuote, setBidQuote] = useState(null);
  const [bidBusy, setBidBusy] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [localStream, setLocalStream] = useState(null);
  const [streamError, setStreamError] = useState(null);
  const [isViewingStream, setIsViewingStream] = useState(false);
  const [viewerCount, setViewerCount] = useState(0);
  const videoRef = useRef(null);
  const viewerVideoRef = useRef(null);
  const socketRef = useRef(null);
  const peerConnectionsRef = useRef(new Map()); // For seller: viewerId -> RTCPeerConnection
  const remotePeerRef = useRef(null); // For viewer: RTCPeerConnection to seller
  // [event, handler] pairs registered on the SHARED socket, so they can be
  // detached when the stream stops, a new stream starts, or the page leaves.
  const streamListenersRef = useRef([]);
  const localStreamRef = useRef(null);
  const { dialogProps } = useDialogA11y({
    isOpen: showBidModal,
    onClose: () => setShowBidModal(false),
    titleId: 'auction-bid-confirm-title',
  });

  // Wire up local stream to video element once it exists in the DOM
  // Critical fix: videoRef.current is null at the moment setIsStreaming(true) is called
  // because the <video> element isn't rendered yet. This effect runs AFTER render.
  useEffect(() => {
    // Snapshot the node once: videoRef.current may point at a different element
    // (or null) by the time the cleanup below runs.
    const videoEl = videoRef.current;
    if (localStream && videoEl) {
      videoEl.srcObject = localStream;
      videoEl.play()
        .then(() => console.debug('Local video stream playing'))
        .catch(err => {
          console.error('Error playing local video:', err);
          // Retry with muted autoplay (some browsers require it)
          videoEl.muted = true;
          videoEl.play().catch(e => console.error('Retry play failed:', e));
        });
    }
    return () => {
      if (videoEl) {
        videoEl.srcObject = null;
      }
    };
  }, [localStream, isStreaming]);

  // Wire up remote viewer video stream once it exists in the DOM
  useEffect(() => {
    if (isViewingStream && viewerVideoRef.current) {
      const videoEl = viewerVideoRef.current;
      if (!videoEl.srcObject && remotePeerRef.current?.remoteStream) {
        videoEl.srcObject = remotePeerRef.current.remoteStream;
        videoEl.play().catch(e => console.error('Viewer video play failed:', e));
      }
    }
  }, [isViewingStream, auction?.streamInfo?.isLive]);

  // Which auction the page shows right now. A response for an auction the
  // visitor has already navigated away from is dropped and the panel resets
  // first, so the previous lot's bid, reserve and countdown can never appear
  // as if they belonged to the auction in the URL.
  const auctionIdRef = useRef(id);
  auctionIdRef.current = id;

  useEffect(() => {
    setAuction(null);
    setLoading(true);
    fetchAuction();
    // eslint-disable-next-line
  }, [id]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      detachStreamListeners();
      stopAllStreams();
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
    // eslint-disable-next-line
  }, []);


  const ensureStripe = async () => {
    if (stripePromiseRef.current) return stripePromiseRef.current;
    const res = await api.get('/payments/publishable-key');
    if (!res.data.configured || !String(res.data.publishableKey || '').startsWith('pk_')) {
      throw new Error('Card payments are not configured');
    }
    const promise = loadStripe(res.data.publishableKey);
    stripePromiseRef.current = promise;
    setStripePromise(promise);
    return promise;
  };

  const openAuctionPayment = async () => {
    setShowPayModal(true);
    try {
      await ensureStripe();
    } catch (error) {
      console.error('Stripe init error:', error);
      toast.error('Could not start payment');
      setShowPayModal(false);
    }
  };

  const openBidModal = () => {
    setBidStep('consent');
    setBidConsent(false);
    setBidQuote(null);
    setShowBidModal(true);
  };

  const closeBidModal = () => {
    setShowBidModal(false);
    setBidStep('consent');
    setBidConsent(false);
    setBidQuote(null);
  };

  // Step 1 -> 2: quote the full win total and create a card hold for it. The
  // hold is created only after the bidder has read and accepted the binding
  // bid terms.
  const prepareBidAuthorization = async () => {
    if (!user) { navigate('/login'); return; }
    const amount = parseFloat(bidAmount);
    if (!amount || amount < effectiveMinBid) {
      toast.error(`Minimum bid is ${formatPriceRaw(effectiveMinBid, auction.currency || 'USD')}`);
      return;
    }
    if (!(user?.shippingAddress?.street1 || user?.shippingAddress?.street) || !user?.shippingAddress?.country) {
      toast.error('Add your delivery address in Settings before bidding.');
      return;
    }
    setBidBusy(true);
    try {
      await ensureStripe();
      const res = await api.post(`/auctions/${id}/bid-intent`, {
        amount,
        currency: auction.currency || 'USD',
        shippingAddress: user.shippingAddress,
      });
      setBidQuote(res.data);
      setBidStep('card');
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || 'Could not authorize this bid');
    } finally {
      setBidBusy(false);
    }
  };

  // Step 2: confirm the card against the hold, then submit the binding bid with
  // the authorization id. If the bid loses the race, the server refuses it and
  // the hold is released; the bidder is asked to try the new minimum.
  const submitAuthorizedBid = async (paymentMethod) => {
    if (!bidQuote) return false;
    try {
      const stripe = await ensureStripe();
      const { error, paymentIntent } = await stripe.confirmCardPayment(bidQuote.clientSecret, {
        payment_method: paymentMethod.id,
      });
      if (error) {
        toast.error(error.message);
        return false;
      }
      const res = await api.post(`/auctions/${id}/bids`, {
        amount: bidQuote.breakdown.itemAmount,
        currency: bidQuote.currency,
        paymentIntentId: paymentIntent.id,
        consent: true,
        shippingAddress: bidQuote.shippingAddress,
      });
      setAuction(res.data.auction);
      setBidAmount('');
      closeBidModal();
      toast.success('Bid placed. If you win, your authorized card is charged automatically.');
      return true;
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to place bid');
      return false;
    }
  };

  const handlePayWin = async (paymentMethod) => {
    try {
      const intentRes = await api.post(`/auctions/${auctionIdRef.current}/payment-intent`);
      const stripe = await stripePromiseRef.current;
      const { error, paymentIntent } = await stripe.confirmCardPayment(intentRes.data.clientSecret, {
        payment_method: paymentMethod.id,
      });
      if (error) {
        toast.error(error.message);
        return false;
      }
      await api.post(`/auctions/${auctionIdRef.current}/pay`, {
        paymentIntentId: paymentIntent.id,
        shippingAddress: user?.shippingAddress,
      });
      toast.success('Auction paid — the seller will ship your item.');
      setShowPayModal(false);
      await fetchAuction();
      return true;
    } catch (error) {
      toast.error(error.response?.data?.message || 'Payment failed');
      return false;
    }
  };

  const fetchAuction = async () => {
    const requestedId = id;
    try {
      const res = await api.get(`/auctions/${requestedId}`);
      if (auctionIdRef.current !== requestedId) return;
      setAuction(res.data.auction);
      setPendingPayment(res.data.pendingPayment || null);
      setViewerCount(res.data.auction.streamInfo?.viewerCount || 0);
    } catch (error) {
      if (auctionIdRef.current !== requestedId) return;
      console.error('Fetch auction error:', error);
      toast.error('Auction not found');
      navigate('/auctions');
    } finally {
      if (auctionIdRef.current === requestedId) setLoading(false);
    }
  };

  // ============ SOCKET CONNECTION ============
  const connectSocket = () => {
    if (socketRef.current?.connected) return socketRef.current;

    // Token comes from auth context (raw localStorage access can throw in
    // restricted WebViews).
    const token = authToken;
    const socket = io(getSocketBaseURL(), {
      auth: { token },
      transports: ['websocket', 'polling'],
    });
    
    socket.on('connect', () => {
      console.debug('Socket connected for live stream');
    });
    
    socket.on('disconnect', () => {
      console.debug('Socket disconnected');
    });
    
    socketRef.current = socket;
    return socket;
  };

  // Register a stream listener AND remember it: connectSocket reuses one
  // shared socket, so a rejoin/restart used to stack a second handler for
  // every event (one offer answered twice, viewer counts drifting) and the
  // handlers kept firing setState for a stream the page had left.
  const onStreamEvent = (socket, event, handler) => {
    socket.on(event, handler);
    streamListenersRef.current.push([event, handler]);
  };

  const detachStreamListeners = () => {
    const socket = socketRef.current;
    if (socket) {
      streamListenersRef.current.forEach(([event, handler]) => {
        try { socket.off(event, handler); } catch (e) { /* transport without off */ }
      });
    }
    streamListenersRef.current = [];
  };

  // ============ SELLER STREAM LOGIC ============
  const handleStartStream = async () => {
    if (!user || String(user._id) !== String(auction?.seller?._id)) return;
    
    try {
      setStreamError(null);
      // Get local camera/mic stream
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: 'user' },
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
      } catch (err) {
        // Fallback: try without facingMode constraint (works on all devices)
        stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
      }
      
      localStreamRef.current = stream;
      setLocalStream(stream);
      setIsStreaming(true);
      
      // Connect to socket for signaling
      const socket = connectSocket();
      detachStreamListeners();
      
      // Notify server stream started
      const streamRes = await api.post(`/auctions/${id}/stream/start`, {
        streamId: `auction-${id}-${Date.now()}`,
        sellerId: user._id,
      });
      
      // Update local auction state so streamIsLive is immediately true
      setAuction(prev => prev ? {
        ...prev,
        streamInfo: {
          ...(prev.streamInfo || {}),
          isLive: true,
          streamId: streamRes.data?.streamInfo?.streamId || `auction-${id}-${Date.now()}`,
          startedAt: new Date().toISOString(),
          sellerId: user._id,
        },
      } : prev);
      
      // Seller joins stream room so viewers can signal connection
      socket.emit('stream:join', { auctionId: id });
      
      // ===== Handle viewers joining - create peer connection per viewer =====
      onStreamEvent(socket, 'stream:viewer-joined', ({ auctionId, userId, userName }) => {
        if (auctionId !== id) return;
        console.debug(`Viewer ${userName} joined stream room`);
        setViewerCount(prev => prev + 1);
        createPeerConnectionForViewer(userId);
      });
      
      // Viewer answers our offer
      onStreamEvent(socket, 'stream:answer', ({ auctionId, answer, viewerId }) => {
        if (auctionId !== id) return;
        console.debug('Received answer from viewer:', viewerId);
        const pc = peerConnectionsRef.current.get(String(viewerId));
        if (pc) {
          pc.setRemoteDescription(new RTCSessionDescription(answer))
            .catch(err => console.error('Error setting remote description:', err));
        }
      });
      
      // ICE candidates from viewers
      onStreamEvent(socket, 'stream:ice-candidate', ({ auctionId, candidate, fromUserId }) => {
        if (auctionId !== id) return;
        console.debug('Received ICE from viewer:', fromUserId);
        const pc = peerConnectionsRef.current.get(String(fromUserId));
        if (pc && candidate) {
          pc.addIceCandidate(new RTCIceCandidate(candidate))
            .catch(err => console.error('Error adding ICE candidate:', err));
        }
      });
      
      // Viewer disconnected
      onStreamEvent(socket, 'stream:viewer-left', ({ userId }) => {
        const pc = peerConnectionsRef.current.get(String(userId));
        if (pc) {
          pc.close();
          peerConnectionsRef.current.delete(String(userId));
          setViewerCount(prev => Math.max(0, prev - 1));
        }
      });
      
      toast.success('Live stream started!');
    } catch (error) {
      console.error('Stream error:', error);
      let msg = 'Failed to start stream';
      if (error.name === 'NotAllowedError') msg = 'Camera/mic access denied';
      else if (error.name === 'NotFoundError') msg = 'No camera/mic found';
      else if (error.name === 'NotReadableError') msg = 'Camera/mic in use';
      setStreamError(msg);
      toast.error(msg);
    }
  };

  // Seller creates a peer connection for a new viewer
  const createPeerConnectionForViewer = (viewerId) => {
    try {
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      
      // Add local tracks
      localStreamRef.current?.getTracks().forEach(track => {
        pc.addTrack(track, localStreamRef.current);
      });
      
      // Handle ICE candidates - send to viewer
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          socketRef.current.emit('stream:ice-candidate', {
            auctionId: id,
            candidate: event.candidate,
            toUserId: viewerId,
          });
        }
      };
      
      // Handle connection state
      pc.onconnectionstatechange = () => {
        console.debug(`Peer connection to viewer ${viewerId}: ${pc.connectionState}`);
        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          peerConnectionsRef.current.delete(String(viewerId));
          setViewerCount(prev => Math.max(0, prev - 1));
        }
      };
      
      // Create offer
      pc.createOffer()
        .then(offer => pc.setLocalDescription(offer))
        .then(() => {
          socketRef.current.emit('stream:offer', {
            auctionId: id,
            offer: pc.localDescription,
          });
        })
        .catch(err => console.error('Error creating offer:', err));
      
      peerConnectionsRef.current.set(String(viewerId), pc);
    } catch (error) {
      console.error('Error creating peer connection for viewer:', error);
    }
  };

  // ============ VIEWER STREAM LOGIC ============
  const joinStreamAsViewer = async () => {
    try {
      if (!user) return;
      
      setStreamError(null);
      
      // Connect to socket
      const socket = connectSocket();
      detachStreamListeners();
      
      // Setup viewer peer connection
      setupViewerPeerConnection();
      
      // IMPORTANT: Register socket listeners BEFORE emitting stream:join
      // to avoid race condition where seller's SDP offer arrives before listener is ready
      onStreamEvent(socket, 'stream:offer', async ({ auctionId, offer, sellerId }) => {
        if (auctionId !== id) return;
        console.debug('Received offer from seller');
        
        try {
          // Create/update peer connection
          const pc = setupViewerPeerConnection(sellerId);
          
          // Set remote description from seller's offer
          await pc.setRemoteDescription(new RTCSessionDescription(offer));
          
          // Create answer
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          
          // Send answer back to seller
          socket.emit('stream:answer', {
            auctionId: id,
            answer: pc.localDescription,
            toSellerId: sellerId,
          });
        } catch (error) {
          console.error('Error handling stream offer:', error);
        }
      });
      
      // ICE candidates from seller
      onStreamEvent(socket, 'stream:ice-candidate', ({ auctionId, candidate, fromUserId }) => {
        if (auctionId !== id) return;
        console.debug('Received ICE from seller');
        if (remotePeerRef.current) {
          remotePeerRef.current.addIceCandidate(new RTCIceCandidate(candidate))
            .catch(err => console.error('Error adding ICE:', err));
        }
      });
      
      // Stream ended
      onStreamEvent(socket, 'stream:ended', ({ auctionId }) => {
        if (auctionId !== id) return;
        toast.info('Live stream has ended');
        setIsViewingStream(false);
        if (remotePeerRef.current) {
          remotePeerRef.current.close();
          remotePeerRef.current = null;
        }
      });
      
      // NOW join the stream room - all listeners are registered
      socket.emit('stream:join', { auctionId: id });
      
      setIsViewingStream(true);
      toast.success('Joined live stream!');
    } catch (error) {
      console.error('Join stream error:', error);
      setStreamError('Failed to join live stream');
    }
  };

  // Viewer creates/gets peer connection
  const setupViewerPeerConnection = (sellerId = null) => {
    if (remotePeerRef.current) return remotePeerRef.current;
    
    try {
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      
      // Handle remote stream
      pc.ontrack = (event) => {
        console.debug('Received remote track:', event.streams[0]);
        remotePeerRef.current.remoteStream = event.streams[0];
        if (viewerVideoRef.current) {
          viewerVideoRef.current.srcObject = event.streams[0];
          viewerVideoRef.current.play().catch(e => console.error('Viewer play error:', e));
        }
        setIsViewingStream(true);
      };
      
      // Handle ICE candidates - send to seller
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          socketRef.current?.emit('stream:ice-candidate', {
            auctionId: id,
            candidate: event.candidate,
            toUserId: sellerId,
          });
        }
      };
      
      pc.onconnectionstatechange = () => {
        console.debug(`Viewer peer connection state: ${pc.connectionState}`);
        if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
          console.debug('Connection lost to seller');
        }
      };
      
      remotePeerRef.current = pc;
      return pc;
    } catch (error) {
      console.error('Error setting up viewer peer connection:', error);
      return null;
    }
  };

  // ============ BID PLACEMENT ============

  // ============ STOP STREAM ============
  const handleStopStream = async () => {
    // Stop all peer connections (broadcasting to viewers)
    stopAllStreams();
    
    try {
      await api.post(`/auctions/${id}/stream/stop`);
      socketRef.current?.emit('stream:end', { auctionId: id });
    } catch (e) {}
    toast.success('Stream ended');
  };
  
  const stopAllStreams = () => {
    // Leaving the stream must also stop listening to it.
    detachStreamListeners();
    // Close all seller peer connections
    peerConnectionsRef.current.forEach(pc => {
      try { pc.close(); } catch (e) {}
    });
    peerConnectionsRef.current.clear();
    
    // Close viewer peer connection
    if (remotePeerRef.current) {
      try { remotePeerRef.current.close(); } catch (e) {}
      remotePeerRef.current = null;
    }
    
    // Stop local tracks
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach(track => track.stop());
      localStreamRef.current = null;
    }
    
    setLocalStream(null);
    setIsStreaming(false);
    setIsViewingStream(false);
    if (videoRef.current) videoRef.current.srcObject = null;
    if (viewerVideoRef.current) viewerVideoRef.current.srcObject = null;
  };

  if (loading) return (
    <div className="page-container">
      <div style={{ display: 'flex', gap: 40, maxWidth: 1200, margin: '0 auto' }}>
        <div className="skeleton skeleton-image" style={{ flex: 1, aspectRatio: 1 }} />
        <div style={{ flex: 1 }}>
          <div className="skeleton skeleton-text-lg" />
          <div className="skeleton skeleton-text" style={{ width: '40%' }} />
          <div className="skeleton skeleton-text" />
          <div className="skeleton skeleton-text" />
        </div>
      </div>
    </div>
  );

  if (!auction) return null;

  const isSeller = user && String(user._id) === String(auction.seller?._id);
  const isActive = auction.status === 'active';
  const isEnded = auction.status === 'closed' || auction.status === 'cancelled';
  // An unparsable endTime used to make every value below NaN, and the timer
  // read "NaNh NaNm". No trustworthy end date counts as no time left.
  const endTime = new Date(auction.endTime).getTime();
  const timeLeft = Number.isFinite(endTime) ? endTime - Date.now() : null;
  const hoursLeft = timeLeft === null ? 0 : Math.max(0, Math.floor(timeLeft / (1000 * 60 * 60)));
  const minutesLeft = timeLeft === null ? 0 : Math.max(0, Math.floor((timeLeft % (1000 * 60 * 60)) / (1000 * 60)));

  // The step is the seller's, in this auction's currency (¥100, €5, $1): a
  // hardcoded +1 is a real advance on a $10 lot and a rounding error on a
  // ¥30000 one.
  const bidIncrement = Number(auction.minBidIncrement) > 0 ? Number(auction.minBidIncrement) : 1;
  // API amounts can arrive as numeric strings (Decimal128 serialisation):
  // `'50' + 5` is "505", which displayed — and accepted — a minimum bid ten
  // times the real step.
  const currentBid = Number(auction.currentBid) || 0;
  const reservePrice = Number(auction.reservePrice) || 0;
  const minBid = Math.round((currentBid + bidIncrement) * 1e6) / 1e6;
  const mustMeetReserve = currentBid <= reservePrice && minBid < reservePrice;
  const effectiveMinBid = mustMeetReserve ? reservePrice : minBid;
  const streamIsLive = auction.streamInfo?.isLive;

  return (
    <div className="page-container">
      <button className="back-btn" onClick={() => navigate('/auctions')}>
        <FaArrowLeft /> Back to Auctions
      </button>

      <div className="auction-detail">
        {/* Left - Image/Video */}
        <div className="auction-detail-left">
          <MediaCarousel images={auction.listing?.images} videoUrl={auction.listing?.videoUrl} />
          
          {/* Live Stream Section */}
          <div className="glass-card" style={{ marginTop: 'var(--td-space-md)', padding: 'var(--td-space-md)' }}>
            <h3 style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 'var(--td-space-md)' }}>
              <FaBroadcastTower style={{ color: streamIsLive || isStreaming ? 'var(--td-error)' : 'var(--td-primary)' }} /> 
              Live Stream {streamIsLive && <span style={{ fontSize: 12, background: 'var(--td-error)', color: 'white', padding: '2px 8px', borderRadius: 12 }}>LIVE</span>}
            </h3>
            
            {/* SELLER VIEW */}
            {isSeller && isActive && (
              <>
                {!isStreaming ? (
                  <button onClick={handleStartStream} className="btn btn-primary" style={{ width: '100%' }}>
                    <FaVideo /> Start Live Stream
                  </button>
                ) : (
                  <div>
                    <div style={{ position: 'relative' }}>
                      <video ref={videoRef} autoPlay muted playsInline style={{ width: '100%', borderRadius: 'var(--td-radius-lg)', background: '#000' }} />
                      <div style={{ position: 'absolute', top: 8, left: 8, display: 'flex', gap: 8 }}>
                        <span style={{ background: 'var(--td-error)', color: 'white', fontSize: 12, padding: '4px 8px', borderRadius: 12, fontWeight: 700 }}>● LIVE</span>
                        <span style={{ background: 'rgba(0,0,0,0.6)', color: 'white', fontSize: 12, padding: '4px 8px', borderRadius: 12 }}>
                          <FaEye /> {viewerCount} watching
                        </span>
                      </div>
                    </div>
                    <div style={{ marginTop: 'var(--td-space-sm)', display: 'flex', gap: 'var(--td-space-sm)' }}>
                      <button onClick={handleStopStream} className="btn btn-error" style={{ flex: 1 }}>
                        <FaVideoSlash /> Stop Stream
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
            
            {/* VIEWER VIEW */}
            {streamIsLive && user && !isSeller && (
              <>
                {!isViewingStream ? (
                  <button onClick={joinStreamAsViewer} className="btn btn-primary" style={{ width: '100%' }}>
                    <FaVideo /> Join Live Stream
                  </button>
                ) : (
                  <div>
                    <div style={{ position: 'relative' }}>
                      <video ref={viewerVideoRef} autoPlay playsInline style={{ width: '100%', borderRadius: 'var(--td-radius-lg)', background: '#000', aspectRatio: '16/9' }} />
                      <div style={{ position: 'absolute', top: 8, left: 8, display: 'flex', gap: 8 }}>
                        <span style={{ background: 'var(--td-error)', color: 'white', fontSize: 12, padding: '4px 8px', borderRadius: 12, fontWeight: 700 }}>● LIVE</span>
                      </div>
                    </div>
                    <p className="form-hint" style={{ marginTop: 'var(--td-space-sm)', textAlign: 'center' }}>
                      Watching live stream... If video doesn't appear, the seller may have ended it.
                    </p>
                  </div>
                )}
              </>
            )}
            
            {/* STREAM STATUS FOR NON-INTERACTING USERS */}
            {streamIsLive && !isSeller && !user && (
              <div>
                <button onClick={() => navigate('/login')} className="btn btn-primary" style={{ width: '100%' }}>
                  <FaVideo /> Login to Watch Live
                </button>
              </div>
            )}
            
            {streamError && <p style={{ color: 'var(--td-error)', fontSize: 12, marginTop: 8 }}>{streamError}</p>}
            
            <p className="form-hint" style={{ marginTop: 'var(--td-space-sm)' }}>
              {isSeller ? 'Stream your auction live to bidders. Viewers will see your camera feed in real-time.' : 
               streamIsLive ? 'Watch the seller stream this auction live.' : 
               'When the seller goes live, you can watch the stream here.'}
            </p>
          </div>
        </div>

        {/* Right - Details */}
        <div className="auction-detail-right">
          {/* Status Badge */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 'var(--td-space-md)', flexWrap: 'wrap' }}>
            <span className={`auction-status-badge ${auction.status}`}>
              {auction.status === 'scheduled' ? <><FaClock aria-hidden="true" /> Upcoming</> :
               auction.status === 'active' ? <><FaBroadcastTower aria-hidden="true" /> Live</> :
               auction.status === 'closed' ? <><FaCheckCircle aria-hidden="true" /> Ended</> : <><FaTimes aria-hidden="true" /> Cancelled</>}
            </span>
            {auction.currency && (
              <span className="currency-badge">{auction.currency}</span>
            )}
            {streamIsLive && <span style={{ color: 'var(--td-error)', fontWeight: 700, fontSize: 13 }}>● Streaming Now</span>}
          </div>

          <h1>{auction.listing?.title}</h1>
          
          {/* Pricing */}
          <div className="auction-pricing-detail">
            <div className="price-row current">
              <span>Current Bid</span>
              <strong>{formatPrice(auction.currentBid, auction.currency || 'USD')}</strong>
            </div>
            <div className="price-row reserve">
              <span>Reserve Price</span>
              <strong>{formatPrice(auction.reservePrice, auction.currency || 'USD')}</strong>
              {auction.currentBid < auction.reservePrice && <span className="reserve-not-met">Reserve not met</span>}
            </div>
            {auction.currentBid > 0 && (
              <div className="price-row bid-count">
                <span>Total Bids</span>
                <strong>{auction.bids?.length || 0}</strong>
              </div>
            )}
          </div>

          {/* Timer */}
          {isActive && (
            <div className="auction-timer glass-card" style={{ padding: 'var(--td-space-md)', margin: 'var(--td-space-md) 0' }}>
              <FaClock style={{ marginRight: 8 }} />
              <strong>Time Remaining: </strong>
              <span className="timer-value">{hoursLeft}h {minutesLeft}m</span>
            </div>
          )}

          {/* Winner */}
          {auction.winner && isEnded && (
            <div className="auction-winner glass-card" style={{ padding: 'var(--td-space-md)', margin: 'var(--td-space-md) 0', borderLeft: '4px solid var(--td-success)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <FaTrophy style={{ color: 'var(--td-success)' }} />
                <strong>Auction Ended - Winner:</strong>
              </div>
              <p>{auction.winner.name} won with a bid of {formatPrice(auction.winningBid, auction.winningCurrency || auction.currency || 'USD')}</p>
            </div>
          )}


          {/* Winning bid payment - the auction winner settles the unpaid win */}
          {pendingPayment && !pendingPayment.paid && (
            <div className="auction-winner glass-card" style={{ padding: 'var(--td-space-md)', margin: 'var(--td-space-md) 0', borderLeft: '4px solid var(--td-primary)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <FaTrophy style={{ color: 'var(--td-primary)' }} />
                <strong>You won this auction</strong>
              </div>
              {pendingPayment.paid ? (
                <p style={{ margin: 0 }}>
                  <FaCheckCircle style={{ color: 'var(--td-success)', marginRight: 6 }} />
                  Your authorized card was charged {formatPrice(pendingPayment.amount, pendingPayment.currency)} including shipping. Your order is confirmed and cannot be cancelled.
                </p>
              ) : (
                <>
                  <p>Pay {formatPrice(pendingPayment.amount, pendingPayment.currency)} to complete your order and let the seller ship it.</p>
                  <button className="btn btn-primary" onClick={openAuctionPayment}>
                    Pay {formatPrice(pendingPayment.amount, pendingPayment.currency)}
                  </button>
                </>
              )}
            </div>
          )}

          {/* Seller Info */}
          <div className="seller-card glass-card" style={{ padding: 'var(--td-space-md)', marginBottom: 'var(--td-space-md)' }}>
            <Link to={`/profile/${auction.seller?._id}`} className="seller-info" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div className="seller-avatar" style={{ width: 56, height: 56, borderRadius: '50%', background: 'var(--td-primary)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white', fontWeight: 700, fontSize: 20 }}>
                {auction.seller?.name?.[0]?.toUpperCase()}
              </div>
              <div>
                <h4 style={{ margin: 0 }}>{auction.seller?.name}</h4>
                <p style={{ margin: 4, color: 'var(--td-text-secondary)', fontSize: 14 }}>Seller</p>
              </div>
            </Link>
          </div>

          {/* Bid Form */}
          {isActive && user && !isSeller && (
            <div className="bid-form glass-card" style={{ padding: 'var(--td-space-lg)' }}>
              <h3 style={{ marginBottom: 'var(--td-space-md)', display: 'flex', alignItems: 'center', gap: 8 }}>
                <FaGavel /> Place Your Bid
              </h3>
              <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
                <span style={{ fontSize: 20, fontWeight: 700, color: 'var(--td-primary)' }}>
                  {auction.currency || 'USD'}
                </span>
                <input
                  type="number"
                  min={effectiveMinBid}
                  step={bidIncrement}
                  aria-label="Your bid amount"
                  placeholder={`Min: ${formatPriceRaw(effectiveMinBid, auction.currency || 'USD')}`}
                  value={bidAmount}
                  onChange={(e) => setBidAmount(e.target.value)}
                  className="form-input"
                  style={{ flex: 1, maxWidth: 200, fontSize: 18 }}
                />
                <button 
                  onClick={openBidModal}
                  className="btn btn-primary"
                  style={{ padding: '14px 28px', fontSize: 16 }}
                  disabled={!bidAmount || parseFloat(bidAmount) < effectiveMinBid}
                >
                  Bid Now
                </button>
              </div>
              <p className="form-hint" style={{ marginTop: 'var(--td-space-sm)' }}>
                Minimum bid: {formatPriceRaw(effectiveMinBid, auction.currency || 'USD')}
                {' (≈ '}
                {formatPrice(effectiveMinBid, auction.currency || 'USD')}
                {')'}
                {mustMeetReserve && ' (must meet reserve)'}
              </p>
            </div>
          )}

          {isSeller && isActive && (
            <div className="seller-actions glass-card" style={{ padding: 'var(--td-space-md)', marginBottom: 'var(--td-space-md)' }}>
              <p style={{ margin: 0, color: 'var(--td-text-secondary)' }}>
                You are the seller. <strong>{auction.bids?.length || 0} bids</strong> so far. 
                Current high: <strong>{formatPrice(auction.currentBid, auction.currency || 'USD')}</strong>
              </p>
            </div>
          )}

          {(isEnded || isSeller) && !isActive && (
            <div className="glass-card" style={{ padding: 'var(--td-space-md)', marginBottom: 'var(--td-space-md)', background: 'rgba(var(--td-text-tertiary-rgb), 0.1)' }}>
              <p style={{ margin: 0, color: 'var(--td-text-secondary)' }}>
                {isEnded ? 'This auction has ended.' : 'Auction not yet started.'}
              </p>
            </div>
          )}

          {/* Listing Details */}
          <div className="listing-details glass-card" style={{ padding: 'var(--td-space-lg)' }}>
            <h3 style={{ marginBottom: 'var(--td-space-md)' }}>Item Details</h3>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 'var(--td-space-md)' }}>
              {auction.listing?.category && (
                <div><strong>Category:</strong> {auction.listing.category}</div>
              )}
              {auction.listing?.brand && (
                <div><strong>Brand:</strong> {auction.listing.brand}</div>
              )}
              {auction.listing?.size && (
                <div><strong>Size:</strong> {auction.listing.size}</div>
              )}
              {auction.listing?.condition && (
                <div><strong>Condition:</strong> {auction.listing.condition}</div>
              )}
              <div><strong>Auction Started:</strong> {displayDateTime(auction.startTime)}</div>
              <div><strong>Auction Ends:</strong> {displayDateTime(auction.endTime)}</div>
            </div>
          </div>

          {/* Description */}
          {auction.listing?.description && (
            <div className="glass-card" style={{ padding: 'var(--td-space-lg)' }}>
              <h3 style={{ marginBottom: 'var(--td-space-md)' }}>Description</h3>
              <p>{auction.listing.description}</p>
            </div>
          )}

          {/* Bid History */}
          {auction.bids && auction.bids.length > 0 && (
            <div className="glass-card" style={{ padding: 'var(--td-space-lg)' }}>
              <h3 style={{ marginBottom: 'var(--td-space-md)', display: 'flex', alignItems: 'center', gap: 8 }}>
                <FaComment /> Bid History ({auction.bids.length})
              </h3>
              <div style={{ maxHeight: 300, overflowY: 'auto' }}>
                {auction.bids
                  .slice()
                  .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
                  .map((bid, i) => (
                    <div key={i} className="bid-history-item" style={{ display: 'flex', justifyContent: 'space-between', padding: 'var(--td-space-sm) 0', borderBottom: '1px solid var(--td-border)' }}>
                      <span>{bid.bidder?.name || 'Anonymous'}</span>
                      <strong>{formatPrice(bid.amount, bid.currency || auction.currency || 'USD')}</strong>
                    </div>
                  ))}
              </div>
            </div>
          )}

          {/* Comments */}
          <CommentSection listingId={id} comments={auction.listing?.comments || []} onCommentsUpdate={() => {}} />
        </div>
      </div>

      {/* Bid Confirmation Modal */}
      {showBidModal && (
        <div className="modal-overlay" onClick={closeBidModal}>
          <div {...dialogProps} className="modal-content glass-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 460, padding: 'var(--td-space-xl)', outline: 'none' }}>
            <h3 id="auction-bid-confirm-title" style={{ marginBottom: 'var(--td-space-md)' }}>
              {bidStep === 'consent' ? 'Before you bid' : 'Authorize your card'}
            </h3>

            {bidStep === 'consent' ? (
              <>
                <p style={{ marginBottom: 12 }}>
                  You are placing a bid of <strong>{formatPriceRaw(parseFloat(bidAmount) || 0, auction.currency || 'USD')}</strong>.
                </p>
                <ul style={{ margin: '0 0 14px 18px', padding: 0, color: 'var(--td-text-secondary)', fontSize: 14, lineHeight: 1.6 }}>
                  <li><strong>Bids are binding.</strong> You cannot retract or cancel a bid.</li>
                  <li>Your card is authorized now for the bid plus <strong>shipping</strong> and the buyer-protection fee shown next.</li>
                  <li>If you win, that card is <strong>charged automatically</strong> when the auction ends and the order is placed for you. A won auction cannot be cancelled.</li>
                  <li>The seller pays the platform fee; shipping is bought by the platform and added to your total.</li>
                </ul>
                <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)', marginBottom: 14 }}>
                  Delivery address: {user?.shippingAddress?.street1 || user?.shippingAddress?.street}, {user?.shippingAddress?.city} {user?.shippingAddress?.postalCode || user?.shippingAddress?.zip}, {user?.shippingAddress?.country}
                  {!(user?.shippingAddress?.street1 || user?.shippingAddress?.street) && <> — add one in <Link to="/settings?tab=shipping">Settings</Link> first.</>}
                </p>
                <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 14, marginBottom: 18, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={bidConsent}
                    onChange={(e) => setBidConsent(e.target.checked)}
                    style={{ marginTop: 3 }}
                    aria-label="I understand bids are binding and my card will be charged if I win"
                  />
                  <span>I understand this bid is binding, my card will be authorized for the full total, and a won auction is charged automatically and cannot be cancelled.</span>
                </label>
                <div style={{ display: 'flex', gap: 'var(--td-space-md)', justifyContent: 'flex-end' }}>
                  <button className="btn btn-outline" onClick={closeBidModal}>Cancel</button>
                  <button className="btn btn-primary" onClick={prepareBidAuthorization} disabled={!bidConsent || bidBusy || !(user?.shippingAddress?.street1 || user?.shippingAddress?.street) || !user?.shippingAddress?.country}>
                    {bidBusy ? 'Preparing…' : 'Continue to card'}
                  </button>
                </div>
              </>
            ) : bidQuote && (
              <>
                <div style={{ background: 'var(--td-surface-2)', borderRadius: 'var(--td-radius-sm)', padding: 12, marginBottom: 14, fontSize: 14 }}>
                  <div className="flex-between"><span>Bid</span><strong>{formatPrice(bidQuote.breakdown.itemAmount, bidQuote.currency)}</strong></div>
                  <div className="flex-between"><span>Shipping (label)</span><strong>{formatPrice(bidQuote.breakdown.shippingCost, bidQuote.currency)}</strong></div>
                  <div className="flex-between"><span>Buyer protection</span><strong>{formatPrice(bidQuote.breakdown.buyerProtectionFee, bidQuote.currency)}</strong></div>
                  <div className="flex-between" style={{ borderTop: '1px solid var(--td-border)', marginTop: 8, paddingTop: 8 }}>
                    <span>Authorized total</span><strong>{formatPrice(bidQuote.breakdown.totalPaid, bidQuote.currency)}</strong>
                  </div>
                  <p style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--td-text-tertiary)' }}>
                    Held on your card now, not charged. If you win it is captured automatically.
                  </p>
                </div>
                {stripePromise ? (
                  <Elements stripe={stripePromise}>
                    <StripeCheckoutForm
                      amount={bidQuote.breakdown.totalPaid}
                      currency={bidQuote.currency}
                      totalAmount={formatPrice(bidQuote.breakdown.totalPaid, bidQuote.currency)}
                      buttonText={`Authorize ${formatPrice(bidQuote.breakdown.totalPaid, bidQuote.currency)} & Bid`}
                      shippingInfo={bidQuote.shippingAddress}
                      onSuccess={submitAuthorizedBid}
                      successTitle="Card authorized"
                      successMessage="Your bid is placed. If you win, this card is charged automatically for the amount shown."
                    />
                  </Elements>
                ) : (
                  <p role="status">Loading secure payment…</p>
                )}
                <button className="btn btn-ghost" style={{ marginTop: 10 }} onClick={() => setBidStep('consent')}>Back</button>
              </>
            )}
          </div>
        </div>
      )}

      {showPayModal && (
        <div className="modal-overlay" onClick={() => setShowPayModal(false)}>
          <div className="modal-content glass-card" role="dialog" aria-modal="true" aria-label="Pay for your auction win" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 420, padding: 'var(--td-space-xl)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--td-space-md)' }}>
              <h3 style={{ margin: 0 }}>Pay for your win</h3>
              <button className="btn btn-ghost" aria-label="Close payment" onClick={() => setShowPayModal(false)}><FaTimes /></button>
            </div>
            <p style={{ color: 'var(--td-text-secondary)', marginBottom: 'var(--td-space-md)' }}>
              {formatPrice(pendingPayment.amount, pendingPayment.currency)} secures your winning bid.
            </p>
            {stripePromise ? (
              <Elements stripe={stripePromise}>
                <StripeCheckoutForm
                  amount={pendingPayment.amount}
                  currency={pendingPayment.currency}
                  buttonText={`Pay ${formatPrice(pendingPayment.amount, pendingPayment.currency)}`}
                  shippingInfo={user?.shippingAddress}
                  onSuccess={handlePayWin}
                />
              </Elements>
            ) : (
              <p role="status">Loading secure payment…</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default AuctionDetail;