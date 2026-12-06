import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../services/api';
import { FaGavel, FaPlus, FaUser, FaTag, FaEye, FaClock, FaCalendarAlt, FaCheckCircle } from 'react-icons/fa';
import { toast } from 'react-toastify';
import { useAuth } from '../context/AuthContext';
import {
  convertAmount, formatPrice, formatPriceRaw, getPreferredCurrency,
  defaultListingImage, displayDateTime,
} from '../utils/helpers';
import { listFrom } from '../utils/payload';
import './AuctionPage.css';

const AuctionPage = () => {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [auctions, setAuctions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('active');
  const [bidAmount, setBidAmount] = useState({});
  const [sort, setSort] = useState('ending');
  // Price filters are typed in the member's own currency and converted to USD
  // for the query, so a euro shopper can enter 50 and get €50 lots back.
  const [minPrice, setMinPrice] = useState('');
  const [maxPrice, setMaxPrice] = useState('');
  const preferredCurrency = getPreferredCurrency();
  // Bids are binding, so only one may be in flight per page: a double tap used
  // to POST twice and buy the lot twice.
  const biddingRef = useRef(false);

  // Auctions are priced in their listing's currency; before the first bid the
  // lot's value is the listing's asking price, not a zero.
  const priceCurrency = (auction) => auction.currency || auction.listing?.currency || 'USD';
  const effectivePrice = (auction) => {
    const bid = Number(auction.currentBid) || 0;
    if (bid > 0) return bid;
    return Number(auction.listing?.price) || 0;
  };
  const bidStep = (auction) => {
    const increment = Number(auction.minBidIncrement);
    return Number.isFinite(increment) && increment > 0 ? increment : 1;
  };
  const nextBidAmount = (auction) => effectivePrice(auction) + bidStep(auction);

  const toUsdFilter = (raw) => {
    const value = parseFloat(raw);
    if (!Number.isFinite(value) || value < 0) return undefined;
    return Math.round(convertAmount(value, preferredCurrency, 'USD') * 100) / 100;
  };

  // Declared before the effect that uses it (and stable while activeTab is
  // unchanged), so the effect still fires on the same trigger as before.
  const fetchAuctions = useCallback(async () => {
    setLoading(true);
    try {
      // Fetch all auctions for the current tab, ordered and priced as chosen.
      const params = { status: activeTab };
      if (sort !== 'ending') params.sort = sort;
      const minUsd = toUsdFilter(minPrice);
      const maxUsd = toUsdFilter(maxPrice);
      if (minUsd !== undefined) params.minPrice = minUsd;
      if (maxUsd !== undefined) params.maxPrice = maxUsd;
      const response = await api.get('/auctions', { params });
      setAuctions(listFrom(response.data, ['auctions']));
    } catch (error) {
      console.error('Error fetching auctions:', error);
      toast.error('Could not load auctions');
    } finally {
      setLoading(false);
    }
  }, [activeTab, sort, minPrice, maxPrice]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    fetchAuctions();
  }, [fetchAuctions]);
  
  const isMyAuction = (auction) => {
    return user && String(auction.seller?._id) === String(user._id);
  };
  
  const formatTimeLeft = (endTime) => {
    const diff = new Date(endTime) - new Date();
    // Invalid/missing endTime makes diff NaN, which would render "NaNh NaNm".
    if (!Number.isFinite(diff) || diff <= 0) return 'Ended';
    const hours = Math.floor(diff / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    return `${hours}h ${minutes}m`;
  };
  
  const handleCreateAuction = () => {
    navigate('/auctions/create');
  };

  const handleBid = async (auctionId) => {
    const amount = bidAmount[auctionId];
    const parsed = parseFloat(amount);
    // `!amount` only rejected an empty string: "0" and negative amounts were
    // parsed and POSTed, surfacing a raw server rejection for a binding bid.
    if (!Number.isFinite(parsed) || parsed <= 0) {
      toast.error('Enter a valid bid amount');
      return;
    }
    if (biddingRef.current) return;
    biddingRef.current = true;

    try {
      const response = await api.post(`/auctions/${auctionId}/bids`, { amount: parsed });
      setAuctions(current => current.map(a => a._id === auctionId ? response.data.auction : a));
      toast.success('Bid placed successfully!');
    } catch (error) {
      console.error('Error placing bid:', error);
      toast.error(error.response?.data?.message || 'Failed to place bid');
    } finally {
      biddingRef.current = false;
    }
  };

  return (
    <div className="auction-page">
      <div className="auction-header">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 'var(--td-space-md)' }}>
          <div>
            <h1 style={{ display: 'flex', alignItems: 'center', gap: 12, margin: 0 }}>
              <FaGavel style={{ color: 'var(--td-primary)' }} />
              Auctions
            </h1>
            <p style={{ margin: 'var(--td-space-xs) 0 0 0', color: 'var(--td-text-secondary)' }}>
              Bid on items with timed auctions and reserve prices
            </p>
          </div>
          <button 
            onClick={handleCreateAuction}
            className="btn btn-primary"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '12px 20px', fontSize: 14, fontWeight: 600 }}
          >
            <FaPlus size={18} />
            Create Auction
          </button>
        </div>
      </div>

      <div className="auction-tabs">
        <button 
          className={activeTab === 'active' ? 'active' : ''}
          onClick={() => setActiveTab('active')}
        >
          Active
        </button>
        <button 
          className={activeTab === 'scheduled' ? 'active' : ''}
          onClick={() => setActiveTab('scheduled')}
        >
          Upcoming
        </button>
        <button 
          className={activeTab === 'closed' ? 'active' : ''}
          onClick={() => setActiveTab('closed')}
        >
          Ended
        </button>
      </div>

      <div
        className="auction-controls"
        style={{
          display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end',
          marginBottom: 'var(--td-space-lg)',
        }}
      >
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
          Sort auctions
          <select
            aria-label="Sort auctions"
            value={sort}
            onChange={(e) => setSort(e.target.value)}
            className="form-input"
            style={{ minWidth: 170 }}
          >
            <option value="ending">Ending soonest</option>
            <option value="newest">Newest</option>
            <option value="price_asc">Price: low to high</option>
            <option value="price_desc">Price: high to low</option>
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
          Min price ({preferredCurrency})
          <input
            type="number"
            min="0"
            aria-label={`Minimum price in ${preferredCurrency}`}
            value={minPrice}
            onChange={(e) => setMinPrice(e.target.value)}
            className="form-input"
            style={{ width: 130 }}
          />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
          Max price ({preferredCurrency})
          <input
            type="number"
            min="0"
            aria-label={`Maximum price in ${preferredCurrency}`}
            value={maxPrice}
            onChange={(e) => setMaxPrice(e.target.value)}
            className="form-input"
            style={{ width: 130 }}
          />
        </label>
      </div>

      {loading ? (
        <div className="loading-spinner">Loading auctions...</div>
      ) : (
        <>
          {/* My Auctions Section (where user is seller) */}
          {user && (
            <div className="auction-section">
              <h2 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 'var(--td-space-md)', color: 'var(--td-primary)' }}>
                <FaUser /> My Auctions
              </h2>
              {auctions.filter(isMyAuction).length > 0 ? (
                <div className="auction-grid">
                  {auctions.filter(isMyAuction).map(auction => (
                    <div key={auction._id} className="auction-card glass-card my-auction">
                      <div className="my-auction-badge">Your Auction</div>
                      <Link to={`/auctions/${auction._id}`}>
                        <img 
                          src={auction.listing?.images?.[0] || defaultListingImage} 
                          alt={auction.listing?.title} 
                          className="auction-image"
                        />
                      </Link>
                      
                      <div className="auction-info">
                        <h3>{auction.listing?.title}</h3>
                        
                        <div className="auction-pricing">
                          <div className="current-bid">
                            <span>{auction.currentBid > 0 ? 'Current Bid:' : 'Starting Bid:'}</span>
                            <strong>{formatPrice(effectivePrice(auction), priceCurrency(auction))}</strong>
                          </div>
                          <div className="reserve-price">
                            <span>Reserve:</span>
                            <span>{formatPrice(auction.reservePrice, priceCurrency(auction))}</span>
                          </div>
                        </div>

                        <div className="time-left">
                          <span>{auction.status === 'active' ? <FaClock aria-hidden="true" /> : auction.status === 'scheduled' ? <FaCalendarAlt aria-hidden="true" /> : <FaCheckCircle aria-hidden="true" />}{' '}
                            {auction.status === 'active' ? `Time left: ${formatTimeLeft(auction.endTime)}` : 
                             auction.status === 'scheduled' ? `Starts: ${displayDateTime(auction.startTime)}` : 
                             'Ended'}</span>
                        </div>

                        {auction.winner && (
                          <div className="auction-winner">
                            Sold to: {auction.winner.name} for {formatPrice(auction.winningBid, auction.winningCurrency || auction.currency || 'USD')}
                          </div>
                        )}
                        
                        {auction.status === 'active' && (
                          <div className="my-auction-stats">
                            <span><FaEye /> {auction.bids?.length || 0} bids</span>
                            <span><FaTag /> {auction.streamInfo?.viewerCount || 0} viewers</span>
                          </div>
                        )}
                        
                        <Link to={`/auctions/${auction._id}`} className="btn btn-primary" style={{ width: '100%', marginTop: 'var(--td-space-sm)', textAlign: 'center' }}>
                          <FaGavel /> Manage Auction
                        </Link>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="no-auctions glass-card" style={{ padding: 'var(--td-space-xl)', textAlign: 'center' }}>
                  <FaGavel size={48} style={{ color: 'var(--td-text-tertiary)', marginBottom: 'var(--td-space-md)' }} />
                  <p style={{ color: 'var(--td-text-secondary)', marginBottom: 'var(--td-space-lg)' }}>
                    You haven't created any {activeTab} auctions yet.
                  </p>
                  <button 
                    onClick={handleCreateAuction}
                    className="btn btn-primary"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}
                  >
                    <FaPlus /> Create Your First Auction
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Other Auctions Section (where user can bid) */}
          <div className="auction-section">
            <h2 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 'var(--td-space-md)', color: 'var(--td-secondary)' }}>
              <FaTag /> Auctions to Bid On
            </h2>
            {auctions.filter(a => !isMyAuction(a)).length > 0 ? (
              <div className="auction-grid">
                {auctions.filter(a => !isMyAuction(a)).map(auction => (
                  <div key={auction._id} className="auction-card glass-card other-auction">
                    <Link to={`/auctions/${auction._id}`}>
                      <img 
                        src={auction.listing?.images?.[0] || defaultListingImage} 
                        alt={auction.listing?.title} 
                        className="auction-image"
                      />
                    </Link>
                    
                    <div className="auction-info">
                      <h3>{auction.listing?.title}</h3>
                      <p className="auction-seller">Seller: {auction.seller?.name}</p>
                      
                      <div className="auction-pricing">
                        <div className="current-bid">
                          <span>{auction.currentBid > 0 ? 'Current Bid:' : 'Starting Bid:'}</span>
                          <strong>{formatPrice(effectivePrice(auction), priceCurrency(auction))}</strong>
                        </div>
                        <div className="reserve-price">
                          <span>Reserve:</span>
                          <span>{formatPrice(auction.reservePrice, priceCurrency(auction))}</span>
                        </div>
                      </div>

                      {auction.status === 'active' && (
                        <div className="time-left">
                          <span><FaClock aria-hidden="true" /> Time left: {formatTimeLeft(auction.endTime)}</span>
                        </div>
                      )}

                      {auction.winner && (
                        <div className="auction-winner">
                          Sold to: {auction.winner.name} for {formatPrice(auction.winningBid, auction.winningCurrency || auction.currency || 'USD')}
                        </div>
                      )}

                      {auction.status === 'active' && user && !isMyAuction(auction) && (
                        <div className="bid-form">
                          <input
                            type="number"
                            min={nextBidAmount(auction)}
                            step={bidStep(auction)}
                            aria-label={`Bid amount for ${auction.title}`}
                            placeholder={`Min: ${formatPriceRaw(nextBidAmount(auction), priceCurrency(auction))}`}
                            value={bidAmount[auction._id] || ''}
                            onChange={(e) => setBidAmount({...bidAmount, [auction._id]: e.target.value})}
                            className="bid-input"
                          />
                          <button 
                            onClick={() => handleBid(auction._id)}
                            className="bid-button"
                          >
                            Place Bid
                          </button>
                        </div>
                      )}
                      
                      {auction.status === 'active' && (!user || isMyAuction(auction)) && (
                        <div className="bid-form" style={{ justifyContent: 'center' }}>
                          <button 
                            onClick={() => user ? null : navigate('/login')}
                            className="btn btn-outline"
                            disabled={!user || isMyAuction(auction)}
                            style={{ width: '100%' }}
                          >
                            {user ? 'Cannot bid on your own auction' : 'Login to Bid'}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="no-auctions glass-card" style={{ padding: 'var(--td-space-xl)', textAlign: 'center' }}>
                <FaTag size={48} style={{ color: 'var(--td-text-tertiary)', marginBottom: 'var(--td-space-md)' }} />
                <p style={{ color: 'var(--td-text-secondary)', marginBottom: 'var(--td-space-lg)' }}>
                  No other auctions available to bid on right now.
                </p>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default AuctionPage;
