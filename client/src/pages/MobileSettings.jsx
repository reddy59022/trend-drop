import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { toast } from 'react-toastify';
import api from '../services/api';
import { isNative } from '../services/native';
import { useTheme } from '../context/ThemeContext';
import { formatPrice, countries } from '../utils/helpers';
import { FaBell, FaMapMarkerAlt, FaCamera, FaBarcode, FaFingerprint, FaMobileAlt, FaSave } from 'react-icons/fa';

const DEFAULT_PREFERENCES = {
  pushNotifications: { enabled: true, priceDrop: true, messages: true, offers: true, orderUpdates: true },
  location: { country: 'US', region: '', useForShipping: true },
  quickActions: { cameraSell: true, quickMessage: true, barcodeScan: false },
  biometric: { enabled: false, type: 'none' },
};

function MobileSettings() {
  const { user, registerPushToken } = useAuth();
  // Appearance belongs with the other device preferences: on a phone the
  // theme was only reachable from the "US · USD" pill in the header.
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);
  const [registeringPush, setRegisteringPush] = useState(false);
  const nativeApp = isNative();
  const [preferences, setPreferences] = useState(DEFAULT_PREFERENCES);
  // A failed load used to be swallowed, leaving DEFAULT_PREFERENCES on screen;
  // Save then wrote those defaults over the seller's real stored preferences.
  const [loadError, setLoadError] = useState(false);
  const [shippingEstimate, setShippingEstimate] = useState(null);

  useEffect(() => {
    fetchPreferences();
  }, []);

  const fetchPreferences = async () => {
    setLoadError(false);
    try {
      const res = await api.get('/mobile/preferences');
      const data = res.data || {};
      // Older/partial preference records must not blank out whole sections:
      // each section is merged onto its default before rendering.
      setPreferences({
        ...DEFAULT_PREFERENCES,
        ...data,
        pushNotifications: { ...DEFAULT_PREFERENCES.pushNotifications, ...(data.pushNotifications || {}) },
        location: { ...DEFAULT_PREFERENCES.location, ...(data.location || {}) },
        quickActions: { ...DEFAULT_PREFERENCES.quickActions, ...(data.quickActions || {}) },
        biometric: { ...DEFAULT_PREFERENCES.biometric, ...(data.biometric || {}) },
      });
    } catch (error) {
      console.debug('No existing preferences, using defaults');
      setLoadError(true);
    }
  };

  const getShippingEstimate = async () => {
    try {
      const res = await api.get(`/mobile/shipping-estimate?country=${preferences.location.country}&weight=1`);
      setShippingEstimate(res.data);
    } catch (error) {
      console.error('Failed to get shipping estimate', error);
      toast.error('Could not get the shipping estimate');
    }
  };

  const handleChange = (e) => {
    const { name, value, type, checked } = e.target;
    const keys = name.split('.');
    const key1 = keys[0];
    const key2 = keys[1];
    
    setPreferences(prev => {
      const newPrefs = { ...prev };
      if (key1 && key2) {
        newPrefs[key1] = { ...prev[key1], [key2]: type === 'checkbox' ? checked : value };
      } else {
        newPrefs[key1] = type === 'checkbox' ? checked : value;
      }
      return newPrefs;
    });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      await api.put('/mobile/preferences', preferences);
      toast.success('Mobile settings saved!');
    } catch (err) {
      toast.error('Failed to save settings');
    }
    setLoading(false);
  };

  const handleRegisterPushToken = async () => {
    if (!nativeApp) {
      toast.info('Push notifications are available in the TrendDrop iOS and Android apps.');
      return;
    }
    setRegisteringPush(true);
    try {
      const token = await registerPushToken();
      if (token) toast.success('Push notifications enabled!');
      else toast.error('Push permission was not granted');
    } catch (err) {
      toast.error('Failed to enable push notifications');
    } finally {
      setRegisteringPush(false);
    }
  };

  if (!user) {
    return (
      <div className="page-container">
        <div className="empty-state">
          <div className="empty-state-icon"><FaMobileAlt aria-hidden="true" /></div>
          <h2>Mobile Settings</h2>
          <p>Please login to access mobile features.</p>
          <button className="btn btn-primary" onClick={() => navigate('/login')}>Login</button>
        </div>
      </div>
    );
  }

  return (
    <div className="page-container">
      <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <FaMobileAlt /> Mobile Settings
      </h1>

      <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-lg)' }}>
        <h3 style={{ marginBottom: 'var(--td-space-md)' }}>Appearance</h3>
        <label className="flex-between" style={{ cursor: 'pointer', minHeight: 44 }}>
          <span>Dark mode</span>
          <input
            type="checkbox"
            role="switch"
            checked={theme === 'dark'}
            onChange={toggleTheme}
            aria-label="Dark mode"
          />
        </label>
      </div>

      {loadError && (
        <div className="empty-state" role="alert" style={{ marginBottom: 'var(--td-space-lg)', padding: 'var(--td-space-lg)' }}>
          <h2 style={{ fontSize: 18 }}>Could not load your mobile settings</h2>
          <p>Check your connection and try again. Saving is disabled so the stored settings are not overwritten.</p>
          <button type="button" className="btn btn-primary btn-sm" onClick={fetchPreferences}>Try again</button>
        </div>
      )}

      <form onSubmit={handleSubmit}>
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-lg)' }}>
          <h3 style={{ marginBottom: 'var(--td-space-md)' }}>
            <FaBell /> Push Notifications
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--td-space-sm)' }}>
            <label className="flex-between" style={{ cursor: 'pointer' }}>
              <span>Enable Push Notifications</span>
              <input
                type="checkbox"
                name="pushNotifications.enabled"
                checked={preferences.pushNotifications.enabled}
                onChange={handleChange}
              />
            </label>
            <label className="flex-between" style={{ cursor: 'pointer' }}>
              <span>Price Drop Alerts</span>
              <input
                type="checkbox"
                name="pushNotifications.priceDrop"
                checked={preferences.pushNotifications.priceDrop}
                onChange={handleChange}
              />
            </label>
            <label className="flex-between" style={{ cursor: 'pointer' }}>
              <span>New Messages</span>
              <input
                type="checkbox"
                name="pushNotifications.messages"
                checked={preferences.pushNotifications.messages}
                onChange={handleChange}
              />
            </label>
            <label className="flex-between" style={{ cursor: 'pointer' }}>
              <span>New Offers</span>
              <input
                type="checkbox"
                name="pushNotifications.offers"
                checked={preferences.pushNotifications.offers}
                onChange={handleChange}
              />
            </label>
            <label className="flex-between" style={{ cursor: 'pointer' }}>
              <span>Order Updates</span>
              <input
                type="checkbox"
                name="pushNotifications.orderUpdates"
                checked={preferences.pushNotifications.orderUpdates}
                onChange={handleChange}
              />
            </label>
          </div>
          {nativeApp ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleRegisterPushToken}
              disabled={registeringPush}
              style={{ marginTop: 'var(--td-space-md)' }}
            >
              {registeringPush ? 'Registering…' : 'Register This Device'}
            </button>
          ) : (
            <p style={{ marginTop: 'var(--td-space-md)', fontSize: 13, color: 'var(--td-text-secondary)' }}>
              Push notifications are registered by the TrendDrop iOS and Android apps. This browser cannot register a device token.
            </p>
          )}
        </div>

        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-lg)' }}>
          <h3 style={{ marginBottom: 'var(--td-space-md)' }}>
            <FaMapMarkerAlt /> Location & Shipping
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--td-space-sm)' }}>
            <label className="form-group">
              <span className="form-label">Shipping Country</span>
              <select
                name="location.country"
                value={preferences.location.country}
                onChange={handleChange}
                className="form-input"
              >
                {countries.map((c) => <option key={c.code} value={c.code}>{c.flag} {c.name}</option>)}
              </select>
            </label>
            <label className="flex-between" style={{ cursor: 'pointer' }}>
              <span>Use for Shipping Estimates</span>
              <input
                type="checkbox"
                name="location.useForShipping"
                checked={preferences.location.useForShipping}
                onChange={handleChange}
              />
            </label>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={getShippingEstimate}
              style={{ marginTop: 'var(--td-space-sm)' }}
            >
              Get Shipping Estimate
            </button>
            {shippingEstimate && (
              <div style={{ marginTop: 'var(--td-space-sm)', padding: 'var(--td-space-sm)', background: 'var(--td-surface-secondary)', borderRadius: 'var(--td-radius-sm)' }}>
                <strong>Estimated Shipping:</strong> {formatPrice(shippingEstimate.shippingCost, 'USD')} - {shippingEstimate.estimatedDays} days
              </div>
            )}
          </div>
        </div>

        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-lg)' }}>
          <h3 style={{ marginBottom: 'var(--td-space-md)' }}>
            <FaCamera /> Quick Actions
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--td-space-sm)' }}>
            <label className="flex-between" style={{ cursor: 'pointer' }}>
              <span>Camera-first Selling Flow</span>
              <input
                type="checkbox"
                name="quickActions.cameraSell"
                checked={preferences.quickActions.cameraSell}
                onChange={handleChange}
              />
            </label>
            <label className="flex-between" style={{ cursor: 'pointer' }}>
              <span>Quick Message Templates</span>
              <input
                type="checkbox"
                name="quickActions.quickMessage"
                checked={preferences.quickActions.quickMessage}
                onChange={handleChange}
              />
            </label>
            <label className="flex-between" style={{ cursor: 'pointer' }}>
              <span><FaBarcode /> Barcode Scanner</span>
              <input
                type="checkbox"
                name="quickActions.barcodeScan"
                checked={preferences.quickActions.barcodeScan}
                onChange={handleChange}
              />
            </label>
          </div>
        </div>

        <div className="glass-card" style={{ padding: 'var(--td-space-lg)', marginBottom: 'var(--td-space-lg)' }}>
          <h3 style={{ marginBottom: 'var(--td-space-md)' }}>
            <FaFingerprint /> Biometric Authentication
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--td-space-sm)' }}>
            <label className="flex-between" style={{ cursor: 'pointer' }}>
              <span>Enable Biometric Login</span>
              <input
                type="checkbox"
                name="biometric.enabled"
                checked={preferences.biometric.enabled}
                onChange={handleChange}
              />
            </label>
            <label className="form-group">
              <span className="form-label">Biometric Type</span>
              <select
                name="biometric.type"
                value={preferences.biometric.type}
                onChange={handleChange}
                className="form-input"
              >
                <option value="none">None</option>
                <option value="touch">Touch ID / Fingerprint</option>
                <option value="face">Face ID / Face Unlock</option>
              </select>
            </label>
            <p style={{ fontSize: 12, color: 'var(--td-text-secondary)' }}>
              Note: Available on supported mobile devices only.
            </p>
          </div>
        </div>

        <button
          type="submit"
          className="btn btn-primary btn-block btn-lg"
          disabled={loading || loadError}
        >
          {loading ? <><span className="spinner spinner-sm" /> Saving...</> : <><FaSave /> Save Mobile Settings</>}
        </button>
      </form>
    </div>
  );
}

export default MobileSettings;