import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { FaGlobeAmericas, FaSave, FaBox, FaInfoCircle } from 'react-icons/fa';
import api from '../services/api';
import { getFeatureFlags } from '../services/features';
import { toast } from 'react-toastify';

const CrossBorder = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState({
    country: user?.country || 'US',
    currency: user?.currency || 'USD',
    taxId: '',
    shippingPartners: [],
  });
  const [availableCountries, setAvailableCountries] = useState([]);
  const [intlShippingEnabled, setIntlShippingEnabled] = useState(true);
  // A failed load used to leave the local defaults on screen, and Save then
  // wrote them over the account's stored settings.
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  useEffect(() => {
    if (!user) {
      navigate('/login');
      return;
    }
    fetchData();
    Promise.resolve(getFeatureFlags())
      .then((flags) => setIntlShippingEnabled(flags?.internationalShippingEnabled !== false))
      .catch(() => { /* keep enabled by default */ });
  }, [user, navigate]);

  const fetchData = async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const [settingsRes, countriesRes] = await Promise.all([
        api.get('/cross-border'),
        api.get('/cross-border/countries'),
      ]);
      setSettings(settingsRes.data || {});
      setAvailableCountries(countriesRes.data || []);
    } catch (error) {
      console.error('Error fetching cross-border data:', error);
      setLoadError(true);
      toast.error('Could not load your international settings');
    } finally {
      setLoading(false);
    }
  };

  const handleSave = async () => {
    if (savingRef.current || loadError) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await api.put('/cross-border', settings);
      fetchData();
    } catch (error) {
      console.error('Error saving settings:', error);
      toast.error('Could not save settings');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="page-container" style={{ maxWidth: 800, margin: '0 auto' }}>
        <div className="skeleton" style={{ height: 60, borderRadius: 'var(--td-radius-lg)', marginBottom: 20 }} />
        <div className="skeleton" style={{ height: 400, borderRadius: 'var(--td-radius-lg)' }} />
      </div>
    );
  }

  return (
    <div className="page-container" style={{ maxWidth: 800, margin: '0 auto' }}>
      <h1 style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 24 }}>
        <FaGlobeAmericas /> International Selling
      </h1>

      <div className="glass-card" style={{ padding: 24 }}>
        {loadError && (
          <div role="alert" style={{ marginBottom: 16, padding: '12px 16px', borderRadius: 'var(--td-radius-sm)', border: '1px solid var(--td-error)', color: 'var(--td-error)', fontSize: 13 }}>
            Could not load your international settings. Saving is disabled until they load so your stored values are not overwritten.
            <button type="button" className="btn btn-outline btn-sm" style={{ marginLeft: 10 }} onClick={() => fetchData()}>Try again</button>
          </div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
          <div className="form-group">
            <label htmlFor="cross-border-country" className="form-label">Country</label>
            <select id="cross-border-country"
              value={settings.country}
              onChange={e => setSettings({...settings, country: e.target.value})}
              className="form-input"
            >
              {availableCountries.map(c => (
                <option key={c.code} value={c.code}>{c.name}</option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label htmlFor="cross-border-currency" className="form-label">Currency</label>
            <input id="cross-border-currency"
              type="text"
              value={settings.currency}
              onChange={e => setSettings({...settings, currency: e.target.value})}
              className="form-input"
              placeholder="USD"
            />
          </div>

          <div className="form-group">
            <label htmlFor="cross-border-tax-id" className="form-label">Tax ID (Optional)</label>
            <input id="cross-border-tax-id"
              type="text"
              value={settings.taxId || ''}
              onChange={e => setSettings({...settings, taxId: e.target.value})}
              className="form-input"
              placeholder="Tax identification number"
            />
          </div>
        </div>

        <div style={{ marginTop: 24 }}>
          <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FaBox /> Shipping Partners
          </h3>
          <p style={{ color: 'var(--td-text-secondary)', fontSize: 14 }}>
            Connect with international shipping partners for seamless cross-border sales
          </p>
          {!intlShippingEnabled && (
            <div
              style={{
                marginTop: 12,
                padding: '12px 16px',
                borderRadius: 'var(--td-radius-sm)',
                border: '1px solid var(--td-border)',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                fontSize: 13,
                color: 'var(--td-text-secondary)',
              }}
            >
              <FaInfoCircle size={16} style={{ color: 'var(--td-primary)' }} />
              <span>
                International shipping is currently disabled on the platform.
                Cross-country sales will be enabled soon.
              </span>
            </div>
          )}
        </div>

        <div style={{ marginTop: 24, display: 'flex', gap: 12 }}>
          <button onClick={handleSave} className="btn btn-primary" disabled={saving || loadError}>
            <FaSave /> {saving ? 'Saving…' : 'Save Settings'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default CrossBorder;