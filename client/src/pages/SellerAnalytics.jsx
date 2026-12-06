import React, { useState, useEffect, useCallback, useRef } from 'react';
import api from '../services/api';
import { toast } from 'react-toastify';
import { FaDollarSign, FaEye, FaTag, FaStar, FaPercentage, FaShoppingBag } from 'react-icons/fa';
import { displayDate, formatPrice } from '../utils/helpers';

const SellerAnalytics = () => {
  const [loading, setLoading] = useState(true);
  const [overview, setOverview] = useState(null);
  const [revenueData, setRevenueData] = useState([]);
  const [topListings, setTopListings] = useState([]);
  const [period, setPeriod] = useState('30d');
  // A period change keeps the previous period's numbers mounted (the page is
  // already loaded), so without a busy signal the seller read stale revenue
  // under the new label and could stack requests by tapping repeatedly.
  const [refreshing, setRefreshing] = useState(false);

  // Declared before the effect that uses them. All three are keyed to `period`
  // only, so they stay stable between period changes and the effect below fires
  // on the same trigger as before.
  // Sequence guards: rapid period switching (7D→1Y→30D) fires overlapping
  // requests per fetcher; a slow stale response must not overwrite fresher
  // data or flash errors from a superseded request.
  const overviewSeqRef = useRef(0);
  const revenueSeqRef = useRef(0);
  const topListingsSeqRef = useRef(0);

  const fetchOverview = useCallback(async () => {
    const seq = ++overviewSeqRef.current;
    try {
      const res = await api.get(`/users/me/analytics/overview?period=${period}`);
      if (seq !== overviewSeqRef.current) return; // superseded
      setOverview(res.data.overview);
    } catch (error) {
      if (seq === overviewSeqRef.current) toast.error('Failed to load analytics overview');
    } finally {
      if (seq === overviewSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [period]);

  const fetchRevenue = useCallback(async () => {
    const seq = ++revenueSeqRef.current;
    try {
      const res = await api.get(`/users/me/analytics/revenue?period=${period}`);
      if (seq !== revenueSeqRef.current) return; // superseded
      setRevenueData(res.data.revenue || []);
    } catch (error) {
      // A superseded request (the seller switched period while it was in
      // flight) must not raise an error toast for data nobody is waiting on.
      if (seq !== revenueSeqRef.current) return;
      console.error('Failed to load revenue data:', error);
      toast.error('Could not load revenue data');
    }
  }, [period]);

  const fetchTopListings = useCallback(async () => {
    const seq = ++topListingsSeqRef.current;
    try {
      const res = await api.get(`/users/me/analytics/top-listings?period=${period}`);
      if (seq !== topListingsSeqRef.current) return; // superseded
      setTopListings(res.data.topListings || []);
    } catch (error) {
      if (seq !== topListingsSeqRef.current) return;
      console.error('Failed to load top listings:', error);
      toast.error('Could not load your top listings');
    }
  }, [period]);

  useEffect(() => {
    setRefreshing(true);
    fetchOverview();
    fetchRevenue();
    fetchTopListings();
  }, [period, fetchOverview, fetchRevenue, fetchTopListings]);

  // Analytics are reported in USD (the API says so), but the number beside a
  // seller's revenue must still be labelled in the currency they read the app
  // in — the shared formatter converts from USD like every other money value.
  const formatCurrency = (amount) => formatPrice(amount, 'USD');

  const formatNumber = (num) => {
    const n = Number(num);
    if (!Number.isFinite(n)) return '0';
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return n.toString();
  };

  if (loading) {
    return (
      <div className="page-container" style={{ display: 'flex', justifyContent: 'center', padding: '60px 0' }}>
        <div className="spinner"></div>
      </div>
    );
  }

  return (
    <div className="analytics-page">
      <div className="container">
        <div className="analytics-header">
          <h1>Sales Analytics</h1>
          <div className="period-selector" role="group" aria-label="Analytics period">
            {[['7d', '7D'], ['30d', '30D'], ['90d', '90D'], ['1y', '1Y']].map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={period === value ? 'active' : ''}
                aria-pressed={period === value}
                onClick={() => setPeriod(value)}
                disabled={refreshing}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="metrics-grid" data-analytics-metrics aria-busy={refreshing}>
          <div className="metric-card">
            <div className="metric-icon"><FaDollarSign /></div>
            <div className="metric-content">
              <p className="metric-label">Total Revenue</p>
              <h3 className="metric-value">{formatCurrency(overview?.totalRevenue || 0)}</h3>
              <p className="metric-subtext">{overview?.totalSales || 0} sales</p>
            </div>
          </div>
          <div className="metric-card">
            <div className="metric-icon"><FaShoppingBag /></div>
            <div className="metric-content">
              <p className="metric-label">Avg Order Value</p>
              <h3 className="metric-value">{formatCurrency(overview?.avgOrderValue || 0)}</h3>
            </div>
          </div>
          <div className="metric-card">
            <div className="metric-icon"><FaEye /></div>
            <div className="metric-content">
              <p className="metric-label">Total Views</p>
              <h3 className="metric-value">{formatNumber(overview?.totalViews || 0)}</h3>
            </div>
          </div>
          <div className="metric-card">
            <div className="metric-icon"><FaPercentage /></div>
            <div className="metric-content">
              <p className="metric-label">Conversion Rate</p>
              <h3 className="metric-value">{(Number(overview?.conversionRate) || 0).toFixed(1)}%</h3>
            </div>
          </div>
          <div className="metric-card">
            <div className="metric-icon"><FaStar /></div>
            <div className="metric-content">
              <p className="metric-label">Avg Rating</p>
              <h3 className="metric-value">{(Number(overview?.avgRating) || 0).toFixed(1)}</h3>
              <p className="metric-subtext">{overview?.totalRatings || 0} reviews</p>
            </div>
          </div>
          <div className="metric-card">
            <div className="metric-icon"><FaTag /></div>
            <div className="metric-content">
              <p className="metric-label">Active Listings</p>
              <h3 className="metric-value">{overview?.activeListings || 0}</h3>
              <p className="metric-subtext">{overview?.soldListings || 0} sold</p>
            </div>
          </div>
        </div>

        <div className="charts-row">
          <div className="chart-card">
            <h3>Revenue Over Time</h3>
            <div className="chart-container">
              {revenueData.length > 0 ? (
                <div className="revenue-data">
                  {revenueData.map((d, i) => (
                    <div key={i} className="revenue-item">
                      {d.date}: {formatCurrency(d.revenue)} ({d.sales} sales)
                    </div>
                  ))}
                </div>
              ) : (
                <p className="no-data">No revenue data for this period</p>
              )}
            </div>
          </div>

          <div className="chart-card">
            <h3>Top Performing Listings</h3>
            <div className="chart-container">
              {topListings.length > 0 ? (
                <div className="top-listings-data">
                  {topListings.slice(0, 5).map((l, i) => (
                    <div key={i} className="listing-item">
                      {l.listing?.title || 'Unknown'}: {formatCurrency(l.revenue)}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="no-data">No sales data for this period</p>
              )}
            </div>
          </div>
        </div>

        {overview?.recentActivity?.length > 0 && (
          <div className="recent-activity">
            <h3>Recent Sales</h3>
            <div className="activity-list">
              {overview.recentActivity.map((sale, index) => (
                <div key={index} className="activity-item">
                  <div className="activity-info">
                    <FaShoppingBag />
                    <div>
                      <p className="activity-buyer">{sale.buyer?.name || 'Anonymous Buyer'}</p>
                      <p className="activity-date">
                        {displayDate(sale.createdAt, {
                          month: 'short',
                          day: 'numeric',
                          year: 'numeric',
                        })}
                      </p>
                    </div>
                  </div>
                  <div className="activity-amount">
                    <FaDollarSign />{formatCurrency(sale.sellerEarnings || 0)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default SellerAnalytics;