import { defaultListingImage, formatPrice, timeAgo } from "../utils/helpers";
import { demoThumbnail, demoThumbnailSrcSet, CARD_IMAGE_SIZES } from "../utils/images";
import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'react-toastify';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { FaExchangeAlt, FaArrowUp, FaCheck, FaTimes, FaGavel, FaClock, FaComment, FaBolt, FaInbox, FaPaperPlane } from 'react-icons/fa';
import { io } from 'socket.io-client';
import { getSocketBaseURL } from '../services/native';
import CounterOfferModal from '../components/CounterOfferModal';

const Offers = () => {
  const { user, token: authToken } = useAuth();
  const [activeTab, setActiveTab] = useState('received');
  const [receivedOffers, setReceivedOffers] = useState([]);
  const [sentOffers, setSentOffers] = useState([]);
  const [loading, setLoading] = useState(true);
  // A failed load rendered "No offers received", which looks like an empty
  // inbox rather than an error.
  const [error, setError] = useState(false);
  // Per-offer in-flight guard: Accept/Decline move money, and a double click
  // used to send two PATCHes for the same offer.
  const [pendingOfferId, setPendingOfferId] = useState(null);

  // Offers expire on a wall clock, not on a page reload. Re-evaluate expiry
  // while the page stays open so a lapsed offer never keeps its action buttons.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(iv);
  }, []);

  // Counter-offer modal state
  const [counterOfferModal, setCounterOfferModal] = useState({
    isOpen: false,
    offer: null,
    type: null // 'received' (seller) or 'sent' (buyer)
  });

  // Socket.io for real-time offer notifications
  useEffect(() => {
    if (!user) return;
    fetchOffers();

    // Connect to socket for real-time updates. Token comes from auth context
    // (raw localStorage access can throw in restricted WebViews).
    const token = authToken;
    if (token) {
      const socket = io(getSocketBaseURL(), {
        auth: { token },
      });

      // Listen for offer updates
      socket.on('notification:new', (notification) => {
        if (notification.type === 'offer') {
          fetchOffers({ silent: true });
          toast.info(`New offer update: ${notification.message}`);
        }
      });

      return () => {
        socket.disconnect();
      };
    }
  }, [user]); // eslint-disable-line

  const fetchOffers = async ({ silent } = {}) => {
    if (!silent) setLoading(true);
    setError(false);
    try {
      const [received, sent] = await Promise.all([api.get('/offers/received'), api.get('/offers/sent')]);
      // A malformed or legacy body (an object instead of a list) used to reach
      // `.map` and blank the whole inbox; treat it as no offers.
      setReceivedOffers(Array.isArray(received.data) ? received.data : []);
      setSentOffers(Array.isArray(sent.data) ? sent.data : []);
    } catch (err) {
      console.error(err);
      toast.error('Could not load offers');
      setError(true);
    }
    setLoading(false);
  };

  const runOfferAction = async (offerId, payload, successMessage, failureMessage) => {
    // One action per offer at a time: Accept moves money, and a double click
    // used to send the same PATCH twice.
    if (pendingOfferId) return;
    setPendingOfferId(offerId);
    try {
      await api.patch(payload);
      toast.success(successMessage);
      fetchOffers({ silent: true });
    } catch (error) {
      toast.error(error.response?.data?.message || failureMessage);
    } finally {
      setPendingOfferId(null);
    }
  };

  const handleAccept = (offerId) => runOfferAction(
    offerId, `/offers/${offerId}/accept`, 'Offer accepted!', 'Failed to accept',
  );
  
  const handleSellerAcceptBuyerCounter = (offerId) => runOfferAction(
    offerId, `/offers/${offerId}/seller-accept-buyer-counter`, 'Counter accepted!', 'Failed to accept counter',
  );

  // Buyer accepting the seller's counter moves money too, so it needs the
  // same one-request-per-offer guard as the seller-side actions.
  const handleBuyerAcceptCounter = (offerId) => runOfferAction(
    offerId, `/offers/${offerId}/accept-counter`, 'Counter accepted!', 'Failed',
  );
  
  const handleDecline = (offerId) => runOfferAction(
    offerId, `/offers/${offerId}/decline`, 'Offer declined', 'Failed',
  );

  // Open counter-offer modal for seller
  const handleSellerCounter = (offer) => {
    setCounterOfferModal({
      isOpen: true,
      offer,
      type: 'received'
    });
  };

  // Open counter-offer modal for buyer
  const handleBuyerCounter = (offer) => {
    setCounterOfferModal({
      isOpen: true,
      offer,
      type: 'sent'
    });
  };

  // Handle counter-offer submission from modal
  const handleCounterSubmitted = () => {
    fetchOffers();
  };

  const closeCounterModal = () => {
    setCounterOfferModal({
      isOpen: false,
      offer: null,
      type: null
    });
  };

  if (!user) return (
    <div className="page-container">
      <div className="empty-state">
        <div className="empty-state-icon"><FaComment aria-hidden="true" /></div>
        <h2>Offers</h2>
        <p>Sign in to manage your offers</p>
        <Link to="/login" className="btn btn-primary btn-lg">Sign In</Link>
      </div>
    </div>
  );

  if (loading) return (
    <div className="page-container">
      <h1 className="page-title"><FaGavel /> Offers</h1>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>{[...Array(3)].map((_, i) => <div key={i} className="skeleton" style={{ height: 120, borderRadius: 'var(--td-radius-lg)' }} />)}</div>
    </div>
  );

  const getStatusColor = (status) => {
    const map = { accepted: 'status-success', completed: 'status-success', declined: 'status-declined', countered: 'status-countered', buyer_countered: 'status-countered', expired: 'status-expired' };
    return map[status] || 'status-pending';
  };

  const getStatusLabel = (s) => ({ pending: 'Pending', accepted: 'Accepted', declined: 'Declined', countered: 'Countered', buyer_countered: 'You Countered', completed: 'Completed', expired: 'Expired' }[s] || s);

  // Expiry is a wall-clock instant. A missing or unparsable date used to
  // produce NaN: `at > NaN` was always false, so the offer kept its Accept /
  // Counter / Decline buttons forever and the countdown read "NaNm left".
  // No trustworthy expiry means the offer is not actionable.
  const OFFER_LIFETIME_MS = 24 * 60 * 60 * 1000;
  const getExpiryTime = (offer) => {
    if (offer.expiresAt) {
      const explicit = new Date(offer.expiresAt).getTime();
      return Number.isFinite(explicit) ? explicit : Number.NaN;
    }
    // Pending offers live 24 hours from creation or the last counter.
    const base = offer.updatedAt || offer.createdAt;
    if (!base) return null;
    const parsed = new Date(base).getTime();
    return Number.isFinite(parsed) ? parsed + OFFER_LIFETIME_MS : Number.NaN;
  };

  const isOfferExpired = (offer, at = now) => {
    if (offer.status === 'pending' || offer.status === 'countered' || offer.status === 'buyer_countered') {
      const expiryTime = getExpiryTime(offer);
      return expiryTime === null || !Number.isFinite(expiryTime) || at > expiryTime;
    }
    // Accepted offers expire after acceptedUntil window
    if (offer.status === 'accepted' && offer.acceptedUntil) {
      const until = new Date(offer.acceptedUntil).getTime();
      return Number.isFinite(until) ? at > until : false;
    }
    return false;
  };

  const getTimeRemaining = (offer, at = now) => {
    const expiryTime = getExpiryTime(offer);
    if (expiryTime === null || !Number.isFinite(expiryTime)) return 'Expired';
    const diff = expiryTime - at;
    if (diff <= 0) return 'Expired';
    const hours = Math.floor(diff / (1000 * 60 * 60));
    const mins = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    return hours > 0 ? `${hours}h ${mins}m left` : `${mins}m left`;
  };

  const renderOfferCard = (offer, type) => {
    // If offer is completed/declined/expired, no action buttons
    const offerIsExpired = isOfferExpired(offer);
    const isTerminalState = offer.status === 'completed' || offer.status === 'declined' || offer.status === 'expired' || offerIsExpired;

    return (
      <div key={offer._id} className="offer-card" style={{ animation: 'fadeInUp 0.3s ease-out' }}>
        <Link to={`/listing/${offer.listing?._id}`} className="offer-image">
          <img
            src={demoThumbnail(offer.listing?.images?.[0]) || offer.listing?.images?.[0] || defaultListingImage}
            srcSet={demoThumbnailSrcSet(offer.listing?.images?.[0]) || undefined}
            sizes={demoThumbnail(offer.listing?.images?.[0]) ? CARD_IMAGE_SIZES : undefined}
            alt=""
            loading="lazy"
            decoding="async"
          />
        </Link>
        <div className="offer-details">
          <h4>{offer.listing?.title}</h4>
          <p style={{ color: 'var(--td-text-secondary)' }}>{type === 'received' ? `From: ${offer.buyer?.name}` : `To: ${offer.seller?.name}`}</p>
          <div style={{ display: 'flex', gap: 16, alignItems: 'center', marginTop: 8 }}>
            <div><span style={{ fontSize: 11, color: 'var(--td-text-tertiary)' }}>Offered</span><br /><strong style={{ fontSize: 16, color: 'var(--td-primary)' }}>{formatPrice(offer.amount, offer.currency || 'USD')}</strong></div>
            {offer.counterAmount && offer.status !== 'accepted' && (
              <div><span style={{ fontSize: 11, color: 'var(--td-text-tertiary)' }}>Counter</span><br /><strong style={{ fontSize: 16, color: 'var(--td-accent)' }}>{formatPrice(offer.counterAmount, offer.currency || 'USD')}</strong></div>
            )}
            {offer.status === 'accepted' && offer.acceptedPrice && (
              <div><span style={{ fontSize: 11, color: 'var(--td-text-tertiary)' }}>Final</span><br /><strong style={{ fontSize: 16, color: 'var(--td-success)' }}>{formatPrice(offer.acceptedPrice, offer.currency || 'USD')}</strong></div>
            )}
          </div>
          {/* Counter-offer history indicator */}
          {offer.counterHistory && offer.counterHistory.length > 0 && (
            <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--td-text-tertiary)' }}>
              <FaExchangeAlt size={9} /> {offer.counterHistory.length} counter{offer.counterHistory.length > 1 ? 's' : ''} exchanged
            </div>
          )}
          <span className={`offer-status ${getStatusColor(offer.status)}`} style={{ marginTop: 8 }}>{getStatusLabel(offer.status)}</span>
          {/* Feature 4 — auto-respond provenance: flag auto-accepted / auto-countered
              offers so sellers and buyers can tell they were handled instantly. */}
          {offer.autoResponded && (
            <span className="offer-status" style={{ marginTop: 4, background: 'rgba(0, 200, 83, 0.12)', color: 'var(--td-success)', fontSize: 11 }}>
              <FaBolt aria-hidden="true" /> Auto-respond {offer.status === 'accepted' ? '(auto-accepted)' : offer.status === 'countered' ? '(auto-countered)' : ''}
            </span>
          )}
          {(offer.status === 'pending' || offer.status === 'countered' || offer.status === 'buyer_countered') && !isOfferExpired(offer) && (
            <p style={{ fontSize: 11, color: 'var(--td-text-tertiary)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
              <FaClock size={10} /> {getTimeRemaining(offer)}
            </p>
          )}
          {isOfferExpired(offer) && (offer.status === 'pending' || offer.status === 'countered' || offer.status === 'buyer_countered') && (
            <p style={{ fontSize: 11, color: 'var(--td-error)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
              <FaClock size={10} /> Expired - send a new offer
            </p>
          )}
          {offer.status === 'accepted' && offer.acceptedUntil && (
            <p style={{ fontSize: 11, color: isOfferExpired(offer) ? 'var(--td-error)' : 'var(--td-text-secondary)', marginTop: 4 }}>
              {isOfferExpired(offer) ? <><FaClock aria-hidden="true" /> Purchase window expired</> : (() => {
                // Under an hour, "0h remaining" reads as already expired.
                const minutesLeft = Math.max(0, Math.ceil((new Date(offer.acceptedUntil).getTime() - now) / 60000));
                const label = minutesLeft >= 60
                  ? `${Math.floor(minutesLeft / 60)}h ${minutesLeft % 60}m`
                  : `${minutesLeft}m`;
                return <><FaClock aria-hidden="true" /> Purchase window: {label} remaining</>;
              })()}
            </p>
          )}
          <p className="offer-time">{timeAgo(offer.createdAt)}</p>
          <Link to="/messages" style={{ fontSize: 11, color: 'var(--td-primary)', display: 'inline-flex', alignItems: 'center', gap: 4, marginTop: 4 }}>
            <FaComment size={10} /> {type === 'received' ? 'Message Buyer' : 'View Conversation'}
          </Link>
        </div>
        {/* Actions */}
        {/* Received offers - seller actions */}
        {type === 'received' && !isTerminalState && offer.status === 'pending' && (
          <div className="offer-actions">
            <button className="btn btn-primary btn-sm" onClick={() => handleAccept(offer._id)}><FaCheck size={12} /> Accept</button>
            <button className="btn btn-outline btn-sm" onClick={() => handleSellerCounter(offer)}><FaExchangeAlt size={12} /> Counter</button>
            <button className="btn btn-sm" onClick={() => handleDecline(offer._id)} style={{ color: 'var(--td-error)' }}><FaTimes size={12} /> Decline</button>
          </div>
        )}
        {type === 'received' && !isTerminalState && offer.status === 'buyer_countered' && (
          <div className="offer-actions">
            <button className="btn btn-primary btn-sm" onClick={() => handleSellerAcceptBuyerCounter(offer._id)}><FaCheck size={12} /> Accept Counter</button>
            <button className="btn btn-outline btn-sm" onClick={() => handleSellerCounter(offer)}><FaExchangeAlt size={12} /> Counter Again</button>
            <button className="btn btn-sm" onClick={() => handleDecline(offer._id)} style={{ color: 'var(--td-error)' }}><FaTimes size={12} /> Decline</button>
          </div>
        )}
        {type === 'received' && offer.status === 'accepted' && (
          <div className="offer-actions">
            <span className="offer-status status-success" style={{ padding: '4px 12px' }}><FaCheck aria-hidden="true" /> Accepted - Waiting for buyer</span>
          </div>
        )}
        {type === 'received' && offer.status === 'countered' && (
          <div className="offer-actions">
            <span className="offer-status status-countered" style={{ padding: '4px 12px' }}>Awaiting buyer response...</span>
          </div>
        )}
        {/* Sent offers - buyer actions */}
        {type === 'sent' && !isTerminalState && offer.status === 'countered' && (
          <div className="offer-actions">
            <button className="btn btn-primary btn-sm" onClick={() => handleBuyerAcceptCounter(offer._id)}>
              <FaCheck size={12} /> Accept
            </button>
            <button className="btn btn-outline btn-sm" onClick={() => handleBuyerCounter(offer)}>
              <FaArrowUp size={12} /> Counter
            </button>
          </div>
        )}
        {type === 'sent' && offer.status === 'buyer_countered' && !isTerminalState && (
          <div className="offer-actions">
            <span className="offer-status status-countered" style={{ padding: '4px 12px' }}>Awaiting seller response...</span>
          </div>
        )}
        {/* Accepted offers - show purchase action for buyer */}
        {type === 'sent' && offer.status === 'accepted' && !isOfferExpired(offer) && (
          <div className="offer-actions">
            <Link to={`/listing/${offer.listing?._id}`} className="btn btn-primary btn-sm">
              Proceed to Purchase
            </Link>
          </div>
        )}
        {type === 'sent' && isOfferExpired(offer) && (
          <div className="offer-actions">
            <span className="offer-status status-expired" style={{ padding: '4px 12px' }}><FaClock aria-hidden="true" /> Offer expired - make a new offer</span>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="page-container">
      <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}><FaExchangeAlt /> Offers</h1>

      {error && (
        <div className="empty-state" role="alert" style={{ marginBottom: 'var(--td-space-lg)' }}>
          <h2>Could not load offers</h2>
          <p>Check your connection and try again.</p>
          <button type="button" className="btn btn-primary" onClick={() => fetchOffers()}>Try again</button>
        </div>
      )}

      <div className="tabs" style={{ marginBottom: 'var(--td-space-lg)' }}>
        <button className={`tab ${activeTab === 'received' ? 'active' : ''}`} onClick={() => setActiveTab('received')}>
          Received ({receivedOffers.length})
        </button>
        <button className={`tab ${activeTab === 'sent' ? 'active' : ''}`} onClick={() => setActiveTab('sent')}>
          Sent ({sentOffers.length})
        </button>
      </div>

      <div className="offers-list">
        {error ? null : activeTab === 'received' ? (
          receivedOffers.length === 0 ? (
            <div className="empty-state" style={{ animation: 'fadeInUp 0.4s ease-out' }}>
              <div className="empty-state-icon"><FaInbox aria-hidden="true" /></div>
              <h2>No offers received</h2>
              <p>When buyers make offers on your items, they'll appear here.</p>
            </div>
          ) : receivedOffers.map(o => renderOfferCard(o, 'received'))
        ) : (
          sentOffers.length === 0 ? (
            <div className="empty-state" style={{ animation: 'fadeInUp 0.4s ease-out' }}>
              <div className="empty-state-icon"><FaPaperPlane aria-hidden="true" /></div>
              <h2>No offers sent</h2>
              <p>Browse listings and make offers on items you love.</p>
              <Link to="/search" className="btn btn-primary">Browse Items</Link>
            </div>
          ) : sentOffers.map(o => renderOfferCard(o, 'sent'))
        )}
      </div>

      {/* Counter Offer Modal */}
      <CounterOfferModal
        isOpen={counterOfferModal.isOpen}
        onClose={closeCounterModal}
        offer={counterOfferModal.offer}
        type={counterOfferModal.type}
        onCounterSubmitted={handleCounterSubmitted}
      />
    </div>
  );
};

export default Offers;
