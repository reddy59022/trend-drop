import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { FaCode, FaDownload, FaChartBar, FaShareSquare } from 'react-icons/fa';
import api from '../services/api';
import { toast } from 'react-toastify';

const EnterpriseApi = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [registeringWebhook, setRegisteringWebhook] = useState(false);
  // The access check failing used to be invisible: the page then rendered the
  // whole suite as if the account were entitled.
  const [loadError, setLoadError] = useState('');
  const exportingRef = useRef(new Set());
  const [exporting, setExporting] = useState('');

  useEffect(() => {
    if (!user) {
      navigate('/login');
      return;
    }
    fetchData();
  }, [user, navigate]);

  const fetchData = async () => {
    setLoading(true);
    setLoadError('');
    try {
      // Fetched to validate the enterprise key/scopes; the payload itself is
      // not rendered anywhere on this page.
      await api.get('/enterprise/listings');
    } catch (error) {
      console.error('Error fetching data:', error);
      setLoadError(error.response?.data?.message || 'Could not load your API data');
    } finally {
      setLoading(false);
    }
  };

  const handleExport = async (type) => {
    if (exportingRef.current.has(type)) return;
    exportingRef.current.add(type);
    setExporting(type);
    try {
      const res = await api.post('/enterprise/export', { type });
      const recordCount = Number(res?.data?.recordCount);
      toast.success(Number.isFinite(recordCount)
        ? `Export ready: ${recordCount} records`
        : 'Export ready');
    } catch (error) {
      toast.error(error.response?.data?.message || 'Export failed');
    } finally {
      exportingRef.current.delete(type);
      setExporting('');
    }
  };

  const handleRegisterWebhook = async () => {
    let parsed;
    try {
      parsed = new URL(webhookUrl);
    } catch (_) {
      toast.error('Enter a valid HTTPS webhook URL');
      return;
    }
    if (parsed.protocol !== 'https:') {
      toast.error('Webhook URL must use HTTPS');
      return;
    }
    // Credentials in the userinfo section (https://user:pass@host) would be
    // stored and echoed back with every delivery; refuse them outright.
    if (parsed.username || parsed.password) {
      toast.error('Webhook URL must not contain credentials');
      return;
    }
    setRegisteringWebhook(true);
    try {
      await api.post('/enterprise/webhook', {
        url: parsed.toString(),
        events: ['order.created', 'order.updated']
      });
      toast.success('Webhook registered!');
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to register webhook');
    } finally {
      setRegisteringWebhook(false);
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
        <FaCode /> Enterprise API Suite
      </h1>

      {loadError && (
        <div role="alert" className="glass-card" style={{ padding: 16, marginBottom: 20, border: '1px solid var(--td-error)', color: 'var(--td-error)', fontSize: 13 }}>
          {loadError}
          <button type="button" className="btn btn-outline btn-sm" style={{ marginLeft: 10 }} onClick={() => fetchData()}>Try again</button>
        </div>
      )}

      <div className="glass-card" style={{ padding: 24, marginBottom: 24 }}>
        <h3 style={{ marginTop: 0 }}>API Access</h3>
        <p>
          Enterprise endpoints use your authenticated TrendDrop session. Access is limited to
          your own listings and orders; no separate API key is issued in the web app.
        </p>
        <p>Rate Limit: 1000 requests/hour</p>
      </div>

      <div className="glass-card" style={{ padding: 24, marginBottom: 24 }}>
        <h3 style={{ marginTop: 0 }}>Webhook endpoint</h3>
        <label htmlFor="enterprise-webhook-url" className="form-label">HTTPS URL</label>
        <input
          id="enterprise-webhook-url"
          type="url"
          className="form-input"
          value={webhookUrl}
          onChange={(e) => setWebhookUrl(e.target.value)}
          placeholder="https://your-app.com/webhook"
          style={{ marginBottom: 12 }}
        />
        <button onClick={handleRegisterWebhook} className="btn btn-primary" disabled={!webhookUrl || registeringWebhook}>
          <FaShareSquare /> {registeringWebhook ? 'Registering…' : 'Register Webhook'}
        </button>
      </div>

      <div style={{ display: 'flex', gap: 16, marginBottom: 24, flexWrap: 'wrap' }}>
        <button onClick={() => handleExport('listings')} className="btn btn-primary" disabled={exporting === 'listings'}>
          <FaDownload /> {exporting === 'listings' ? 'Exporting…' : 'Export Listings'}
        </button>
        <button onClick={() => handleExport('orders')} className="btn btn-primary" disabled={exporting === 'orders'}>
          <FaDownload /> {exporting === 'orders' ? 'Exporting…' : 'Export Orders'}
        </button>
      </div>

      <h3 style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
        <FaChartBar /> Available Endpoints
      </h3>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 16 }}>
        <div className="glass-card" style={{ padding: 16 }}>
          <h4><FaDownload /> GET /api/enterprise/listings</h4>
          <p>Get all seller listings (up to 100)</p>
        </div>
        <div className="glass-card" style={{ padding: 16 }}>
          <h4><FaDownload /> GET /api/enterprise/orders</h4>
          <p>Get order transaction data</p>
        </div>
        <div className="glass-card" style={{ padding: 16 }}>
          <h4><FaShareSquare /> POST /api/enterprise/webhook</h4>
          <p>Register webhook endpoints</p>
        </div>
        <div className="glass-card" style={{ padding: 16 }}>
          <h4><FaDownload /> POST /api/enterprise/export</h4>
          <p>Download bulk data exports</p>
        </div>
      </div>
    </div>
  );
};

export default EnterpriseApi;