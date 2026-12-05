import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { FaGem, FaHistory, FaGift, FaStar } from 'react-icons/fa';
import { toast } from 'react-toastify';
import api from '../services/api';
import { convertAmount, convertAmountFloor, displayDate, formatPriceRaw } from '../utils/helpers';

const LoyaltyProgram = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [loyalty, setLoyalty] = useState(null);
  // A failed load fell through to the member card with 0 points, which reads
  // as "your balance is gone" rather than "we could not reach the server".
  const [error, setError] = useState(false);
  const [redeemAmount, setRedeemAmount] = useState('100');
  const [redeeming, setRedeeming] = useState(false);
  const accountCurrency = loyalty?.currency || user?.currency || 'USD';

  useEffect(() => {
    if (!user) {
      navigate('/login');
      return;
    }
    fetchData();
  }, [user, navigate]);

  const fetchData = async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get('/loyalty');
      setLoyalty(res.data);
    } catch (error) {
      console.error('Error fetching loyalty data:', error);
      toast.error('Could not load your rewards');
      setError(true);
    } finally {
      setLoading(false);
    }
  };

  const getTierColor = (tier) => {
    switch (tier) {
      case 'Platinum': return 'var(--td-primary)';
      case 'Gold': return 'var(--td-warning)';
      default: return 'var(--td-success)';
    }
  };

  const handleRedeem = async (event) => {
    event.preventDefault();
    const points = Number(redeemAmount);
    if (!Number.isInteger(points) || points <= 0) {
      toast.error('Enter a whole number of points');
      return;
    }
    if (points > (loyalty?.points || 0)) {
      toast.error('You do not have that many points');
      return;
    }
    setRedeeming(true);
    try {
      const res = await api.post('/loyalty/redeem', { amount: points });
      toast.success(`${formatPriceRaw(res.data.credit, res.data.currency || accountCurrency)} added to your account credit`);
      setRedeemAmount('100');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to redeem points');
    } finally {
      setRedeeming(false);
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
        <FaGem /> Customer Loyalty Program
      </h1>

      {error && (
        <div className="empty-state" role="alert" style={{ marginBottom: 24 }}>
          <h2>Could not load your rewards</h2>
          <p>Your points are safe. Check your connection and try again.</p>
          <button type="button" className="btn btn-primary" onClick={() => fetchData()}>Try again</button>
        </div>
      )}

      {!error && (<div className="glass-card" style={{ padding: 24, marginBottom: 24 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 24 }}>
          <div style={{ 
            width: 80, 
            height: 80, 
            borderRadius: '50%', 
            background: getTierColor(loyalty?.tier),
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}>
            <FaStar size={32} color="white" />
          </div>
          <div>
            <h2 style={{ margin: 0 }}>{loyalty?.tier || 'Silver'} Member</h2>
            <p style={{ margin: 0, color: 'var(--td-text-secondary)' }}>
              {loyalty?.points || 0} Lifetime points
            </p>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 16 }}>
          <div>
            <h4 style={{ marginBottom: 8 }}>How points work</h4>
            <ul style={{ listStyle: 'none', padding: 0 }}>
              <li>• 1 point per {formatPriceRaw(convertAmount(1, 'USD', accountCurrency), accountCurrency)} of item price</li>
              <li>• Awarded after a purchase completes</li>
              <li>• Gold at 5,000 · Platinum at 10,000</li>
            </ul>
          </div>
          <div>
            <h4 style={{ marginBottom: 8 }}>Status</h4>
            <p>Points are awarded by TrendDrop when an order completes — never by a page request.</p>
          </div>
        </div>

        <form onSubmit={handleRedeem} style={{ marginTop: 20, display: 'flex', gap: 12, alignItems: 'end', flexWrap: 'wrap' }}>
          <div>
            <label htmlFor="loyalty-redeem-points" className="form-label">Redeem points as account credit</label>
            <input
              id="loyalty-redeem-points"
              type="number"
              min="1"
              step="1"
              max={loyalty?.points || 0}
              className="form-input"
              value={redeemAmount}
              onChange={(event) => setRedeemAmount(event.target.value)}
            />
            <small style={{ color: 'var(--td-text-secondary)', display: 'block', marginTop: 4 }}>
              {/* Floored like the server payout: rounding up here would promise
                  credit (e.g. £0.01 for one point) the server refuses to pay. */}
              {Math.max(0, Math.floor(Number(redeemAmount) || 0))} points ={' '}
              {formatPriceRaw(convertAmountFloor(Math.max(0, Math.floor(Number(redeemAmount) || 0)) / 100, 'USD', accountCurrency), accountCurrency)} account credit
            </small>
          </div>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={redeeming || !(loyalty?.points > 0)}
          >
            {redeeming ? 'Converting…' : 'Convert to credit'}
          </button>
        </form>
      </div>)}

      {!error && (
        <>
      <h3 style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
        <FaHistory /> Points History
      </h3>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 16 }}>
        {loyalty?.pointsHistory?.map((entry, idx) => (
          <div key={idx} className="glass-card" style={{ padding: 16 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
              <span>{entry.reason}</span>
              <span style={{ 
                color: entry.amount > 0 ? 'var(--td-success)' : 'var(--td-error)',
                fontWeight: 600
              }}>
                {entry.amount > 0 ? '+' : ''}{entry.amount}
              </span>
            </div>
            <small style={{ color: 'var(--td-text-secondary)' }}>
              {displayDate(entry.createdAt)}
            </small>
          </div>
        ))}

        {(!loyalty?.pointsHistory || loyalty.pointsHistory.length === 0) && (
          <div className="glass-card" style={{ padding: 40, gridColumn: '1/-1', textAlign: 'center' }}>
            <FaGift size={64} style={{ opacity: 0.3, marginBottom: 16 }} />
            <h3>No points history yet</h3>
            <p>Complete a purchase to start earning loyalty points.</p>
          </div>
        )}
      </div>
        </>
      )}
    </div>
  );
};

export default LoyaltyProgram;