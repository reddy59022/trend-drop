import React, { useState, useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useConfirm } from '../context/ConfirmContext';
import { useTheme } from '../context/ThemeContext';
import { toast } from 'react-toastify';
import { countries, formatPrice, displayDate } from '../utils/helpers';
import { countryRequiresState, countryUsesPostalCode } from '../utils/address';
import api from '../services/api';
import { FaUser, FaTruck, FaGlobe, FaCreditCard, FaShieldAlt, FaSave, FaSignOutAlt, FaTrash, FaCamera, FaInstagram, FaTiktok, FaPinterest, FaYoutube, FaTwitter, FaFacebook, FaStore } from 'react-icons/fa';

const currenciesList = [
  'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'INR', 'MXN', 'BRL', 'KRW', 'CNY', 'CHF',
  'SEK', 'NOK', 'DKK', 'NZD', 'SGD', 'HKD', 'THB', 'ZAR', 'AED', 'SAR', 'PLN', 'TRY',
];

// A user record can hold a partial address (older accounts, or one saved field
// at a time). Reading `user.shippingAddress` directly left the other inputs
// with `undefined` values, which React treats as uncontrolled and then warns
// about — and drops — the moment the buyer types.
const EMPTY_SHIPPING_ADDRESS = { fullName: '', street1: '', street2: '', city: '', state: '', postalCode: '', country: 'US', phone: '' };
const EMPTY_PAYOUT_METHOD = { type: '', paypalEmail: '', bankName: '', accountNumber: '', routingNumber: '', accountHolder: '' };

const languages = [
  { code: 'en', name: 'English' }, { code: 'es', name: 'Español' }, { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' }, { code: 'pt', name: 'Português' },
  { code: 'ja', name: '日本語' }, { code: 'ko', name: '한국어' }, { code: 'zh', name: '中文' },
  { code: 'ar', name: 'العربية' }, { code: 'hi', name: 'हिन्दी' },
];

function Settings() {
  const { user, updateProfile, updateAvatar, logout } = useAuth();
  const theme = useTheme() || {};
  const navigate = useNavigate();
  const confirmDialog = useConfirm();
  const [loading, setLoading] = useState(false);
  const [searchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
  const [activeTab, setActiveTab] = useState(
    ['profile', 'shipping', 'preferences', 'social', 'store', 'payout', 'account'].includes(requestedTab) ? requestedTab : 'profile'
  );
  const [stripeConnect, setStripeConnect] = useState(null);
  const [connectLoading, setConnectLoading] = useState(false);
  const [formData, setFormData] = useState({
    name: '', bio: '', location: '', closetName: '',
    country: 'US', phone: '', phoneCode: '+1', currency: 'USD', language: 'en',
    shippingAddress: { fullName: '', street1: '', street2: '', city: '', state: '', postalCode: '', country: 'US', phone: '' },
    payoutMethod: { type: '', paypalEmail: '', bankName: '', accountNumber: '', routingNumber: '', accountHolder: '' },
    // The social and storefront records are edited on their own tabs but the
    // form submits as one document: leaving them out of state meant every save
    // from another tab sent `{}` and erased what had been stored.
    socialLinks: {},
    store: {},
  });

  useEffect(() => {
    if (user) {
      setFormData({
        name: user.name || '', bio: user.bio || '', location: user.location || '',
        closetName: user.closetName || '', country: user.country || 'US',
        phone: user.phone || '', phoneCode: user.phoneCode || '+1',
        currency: user.currency || 'USD', language: user.language || 'en',
        shippingAddress: { ...EMPTY_SHIPPING_ADDRESS, ...(user.shippingAddress || {}) },
        payoutMethod: { ...EMPTY_PAYOUT_METHOD, ...(user.payoutMethod || {}) },
        socialLinks: { ...(user.socialLinks || {}) },
        store: { ...(user.store || {}) },
      });
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    api.get('/payments/connect/status')
      .then((res) => setStripeConnect(res.data))
      .catch(() => setStripeConnect(null));
  }, [user]);

  const handleConnectStripe = async () => {
    setConnectLoading(true);
    try {
      const res = await api.post('/payments/connect/onboard');
      if (res.data?.url) window.location.href = res.data.url;
      else toast.error('Could not start payout onboarding');
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Could not start payout onboarding');
    } finally {
      setConnectLoading(false);
    }
  };

  const handleChange = (e) => {
    const { name, value } = e.target;
    if (name.startsWith('shippingAddress.')) {
      const field = name.split('.')[1];
      setFormData(prev => ({ ...prev, shippingAddress: { ...prev.shippingAddress, [field]: value } }));
    } else if (name.startsWith('payoutMethod.')) {
      const field = name.split('.')[1];
      setFormData(prev => ({ ...prev, payoutMethod: { ...prev.payoutMethod, [field]: value } }));
    } else if (name.startsWith('socialLinks.')) {
      const field = name.split('.')[1];
      setFormData(prev => ({ ...prev, socialLinks: { ...(prev.socialLinks || {}), [field]: value } }));
    } else if (name.startsWith('store.')) {
      const field = name.split('.')[1];
      setFormData(prev => ({ ...prev, store: { ...(prev.store || {}), [field]: value } }));
    } else {
      setFormData(prev => ({ ...prev, [name]: value }));
      if (name === 'country') {
        const c = countries.find(co => co.code === value);
        if (c) setFormData(prev => ({ ...prev, phoneCode: c.phoneCode }));
      }
    }
  };

  // A ref, not just state: two change events in one tick both read the render
  // closure, and the buyer's second pick started a second upload racing the
  // first. Also refuse anything the server will reject, before sending it.
  const avatarUploadRef = useRef(false);
  const handleAvatarChange = async (e) => {
    const file = e.target.files?.[0];
    // Allow re-picking the same file later: an input keeps its value, so an
    // identical selection would otherwise never fire change again.
    e.target.value = '';
    if (!file) return;
    if (!String(file.type || '').startsWith('image/')) {
      toast.error('Choose an image file for your avatar');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error('Avatar images must be 5 MB or smaller');
      return;
    }
    if (avatarUploadRef.current) return;
    avatarUploadRef.current = true;
    const fd = new FormData();
    fd.append('avatar', file);
    try {
      await updateAvatar(fd);
      toast.success('Avatar updated!');
    } catch (err) { toast.error('Failed to update avatar'); }
    finally { avatarUploadRef.current = false; }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      await updateProfile({
        name: formData.name, bio: formData.bio, location: formData.location,
        closetName: formData.closetName, country: formData.country,
        phone: formData.phone, phoneCode: formData.phoneCode,
        currency: formData.currency, language: formData.language,
        shippingAddress: formData.shippingAddress, payoutMethod: formData.payoutMethod,
        socialLinks: formData.socialLinks || {},
        store: formData.store || {},
      });
      // The choice only lived on the server record: every price kept rendering
      // in the previous currency until the page was reloaded.
      if (formData.currency && formData.currency !== theme.currency
        && typeof theme.changeCurrency === 'function') {
        theme.changeCurrency(formData.currency);
      }
      toast.success('Profile updated!');
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to update profile');
    }
    setLoading(false);
  };

  const handleDeleteAccount = async () => {
    const ok = await confirmDialog({
      title: 'Delete account?',
      message: 'Are you sure you want to delete your account? This cannot be undone.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.delete('/auth/account');
      logout();
      toast.success('Account deleted');
      navigate('/');
    } catch (err) {
      toast.error('Failed to delete');
    }
  };

  const tabs = [
    { id: 'profile', label: 'Profile', icon: <FaUser size={14} /> },
    { id: 'shipping', label: 'Shipping', icon: <FaTruck size={14} /> },
    { id: 'preferences', label: 'Preferences', icon: <FaGlobe size={14} /> },
    { id: 'social', label: 'Social Links', icon: <FaInstagram size={14} /> },
    { id: 'store', label: 'Store', icon: <FaStore size={14} /> },
    { id: 'payout', label: 'Payout', icon: <FaCreditCard size={14} /> },
    { id: 'account', label: 'Account', icon: <FaShieldAlt size={14} /> },
  ];

  const selectedCountry = countries.find(c => c.code === formData.country);

  return (
    <div className="page-container" style={{ maxWidth: 700, margin: '0 auto' }}>
      <h1 className="page-title">Settings</h1>

      {/* Tabs */}
      <div className="tabs" style={{ marginBottom: 'var(--td-space-lg)' }}>
        {tabs.map(tab => (
          <button key={tab.id} className={`tab ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => setActiveTab(tab.id)} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {tab.icon} {tab.label}
          </button>
        ))}
      </div>

      <form onSubmit={handleSubmit} style={{ animation: 'fadeInUp 0.3s ease-out' }}>
        {activeTab === 'profile' && (
          <div className="glass-card" style={{ padding: 'var(--td-space-lg)', display: 'flex', flexDirection: 'column', gap: 'var(--td-space-md)' }}>
            <div className="avatar-upload" style={{ marginBottom: 12 }}>
              <label className="avatar-label" style={{ position: 'relative', display: 'inline-block' }}>
                {/* An invisible file input stretched over the avatar, not
                    display:none or sr-only: the first is unreachable by
                    keyboard and absent from the accessibility tree, and the
                    second leaves a 1x1 hit area that a phone cannot tap (the
                    responsive matrix flags it as a small target). */}
                <input
                  type="file"
                  accept="image/*"
                  aria-label="Upload profile photo"
                  onChange={handleAvatarChange}
                  style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, cursor: 'pointer', zIndex: 2 }}
                />
                <div style={{ position: 'relative' }}>
                  {user?.avatar ? (
                    <img
                      src={user.avatar}
                      alt="Your profile"
                      style={{ width: 100, height: 100, borderRadius: '50%', objectFit: 'cover', border: '3px solid var(--td-primary)' }}
                    />
                  ) : (
                    /* No avatar yet: an image tag with an empty src re-requests the page and
                       shows a broken-image square, so draw initials instead. */
                    <div
                      aria-label="No profile photo yet"
                      style={{ width: 100, height: 100, borderRadius: '50%', border: '3px solid var(--td-primary)', background: 'var(--td-surface-secondary)', color: 'var(--td-text-secondary)', display: 'grid', placeItems: 'center', fontSize: 32, fontWeight: 700 }}
                    >
                      {(user?.name || user?.email || '?').trim().charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div style={{ position: 'absolute', bottom: 0, right: 0, width: 32, height: 32, borderRadius: '50%', background: 'var(--td-primary)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 12 }}>
                    <FaCamera size={14} />
                  </div>
                </div>
              </label>
            </div>
            <div className="form-group"><label className="form-label" htmlFor="set-name">Full Name</label>
            <input id="set-name" name="name" value={formData.name} onChange={handleChange} className="form-input" placeholder="Your name" /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-closetName">Closet Name</label>
            <input id="set-closetName" name="closetName" value={formData.closetName} onChange={handleChange} className="form-input" placeholder="e.g. Vintage Vault" /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-bio">Bio</label>
            <textarea id="set-bio" name="bio" value={formData.bio} onChange={handleChange} className="form-input" placeholder="Tell the world about your style..." rows={3} /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-location">Location</label>
            <input id="set-location" name="location" value={formData.location} onChange={handleChange} className="form-input" placeholder="City, Country" /></div>
          </div>
        )}

        {activeTab === 'shipping' && (
          <div className="glass-card" style={{ padding: 'var(--td-space-lg)', display: 'flex', flexDirection: 'column', gap: 'var(--td-space-md)' }}>
            <p className="form-hint" style={{ margin: 0 }}>
              This is where your items ship from, so it must be your own address. It is required before you can list an item. Once saved you can update it, but it cannot be removed.
            </p>
            <div className="form-group"><label className="form-label" htmlFor="set-shippingAddress-fullName">Full Name</label>
            <input id="set-shippingAddress-fullName" name="shippingAddress.fullName" value={formData.shippingAddress.fullName} onChange={handleChange} className="form-input" placeholder="Recipient name" required aria-required="true" /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-shippingAddress-street1">Street Address</label>
            <input id="set-shippingAddress-street1" name="shippingAddress.street1" value={formData.shippingAddress.street1} onChange={handleChange} className="form-input" placeholder="Street address" required aria-required="true" /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-shippingAddress-street2">Apt/Suite (Optional)</label>
            <input id="set-shippingAddress-street2" name="shippingAddress.street2" value={formData.shippingAddress.street2} onChange={handleChange} className="form-input" placeholder="Apt, Suite, etc." /></div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div className="form-group"><label className="form-label" htmlFor="set-shippingAddress-city">City</label>
            <input id="set-shippingAddress-city" name="shippingAddress.city" value={formData.shippingAddress.city} onChange={handleChange} className="form-input" placeholder="City" required aria-required="true" /></div>
              <div className="form-group"><label className="form-label" htmlFor="set-shippingAddress-state">State</label>
            <input id="set-shippingAddress-state" name="shippingAddress.state" value={formData.shippingAddress.state} onChange={handleChange} className="form-input" placeholder="State/Province" required={countryRequiresState(formData.shippingAddress.country)} aria-required={countryRequiresState(formData.shippingAddress.country)} /></div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div className="form-group"><label className="form-label" htmlFor="set-shippingAddress-postalCode">ZIP / Postal code</label>
            <input id="set-shippingAddress-postalCode" name="shippingAddress.postalCode" value={formData.shippingAddress.postalCode} onChange={handleChange} className="form-input" placeholder={countryUsesPostalCode(formData.shippingAddress.country) ? 'ZIP / Postal code' : 'Not used in this country'} required={countryUsesPostalCode(formData.shippingAddress.country)} aria-required={countryUsesPostalCode(formData.shippingAddress.country)} /></div>
              <div className="form-group"><label className="form-label" htmlFor="set-shippingAddress-country">Country</label>
            <select id="set-shippingAddress-country" name="shippingAddress.country" value={formData.shippingAddress.country} onChange={handleChange} className="form-input">{countries.map(c => <option key={c.code} value={c.code}>{c.flag} {c.name}</option>)}</select></div>
            </div>
            <div className="form-group"><label className="form-label" htmlFor="set-shippingAddress-phone">Phone</label>
            <input id="set-shippingAddress-phone" name="shippingAddress.phone" value={formData.shippingAddress.phone} onChange={handleChange} className="form-input" placeholder="Delivery phone" /></div>
          </div>
        )}

        {activeTab === 'preferences' && (
          <div className="glass-card" style={{ padding: 'var(--td-space-lg)', display: 'flex', flexDirection: 'column', gap: 'var(--td-space-md)' }}>
            <div className="form-group"><label className="form-label" htmlFor="set-country">Country</label>
            <select id="set-country" name="country" value={formData.country} onChange={handleChange} className="form-input">{countries.map(c => <option key={c.code} value={c.code}>{c.flag} {c.name}</option>)}</select></div>
            <div className="form-group"><label className="form-label" htmlFor="set-phone">Phone</label><div style={{ display: 'flex', gap: 8 }}><input value={formData.phoneCode} readOnly aria-label="Country calling code" className="form-input" style={{ width: 80 }} /><input id="set-phone" name="phone" value={formData.phone} onChange={handleChange} className="form-input" placeholder={selectedCountry?.phoneFormat || 'Phone'} style={{ flex: 1 }} /></div></div>
            <div className="form-group"><label className="form-label" htmlFor="set-currency">Currency</label>
            <select id="set-currency" name="currency" value={formData.currency} onChange={handleChange} className="form-input">{currenciesList.map(c => <option key={c} value={c}>{c}</option>)}</select><p className="form-hint">All prices will be displayed in {formData.currency}</p></div>
            <div className="form-group"><label className="form-label" htmlFor="set-language">Language</label>
            <select id="set-language" name="language" value={formData.language} onChange={handleChange} className="form-input">{languages.map(l => <option key={l.code} value={l.code}>{l.name}</option>)}</select></div>
          </div>
        )}

        {activeTab === 'social' && (
          <div className="glass-card" style={{ padding: 'var(--td-space-lg)', display: 'flex', flexDirection: 'column', gap: 'var(--td-space-md)' }}>
            <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)', marginBottom: 8 }}>Connect your social media accounts to your profile.</p>
            <div className="form-group"><label className="form-label" htmlFor="set-socialLinks-instagram"><FaInstagram /> Instagram</label>
            <input id="set-socialLinks-instagram" name="socialLinks.instagram" value={formData.socialLinks?.instagram || ''} onChange={handleChange} className="form-input" placeholder="username (without @)" /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-socialLinks-tiktok"><FaTiktok /> TikTok</label>
            <input id="set-socialLinks-tiktok" name="socialLinks.tiktok" value={formData.socialLinks?.tiktok || ''} onChange={handleChange} className="form-input" placeholder="username" /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-socialLinks-pinterest"><FaPinterest /> Pinterest</label>
            <input id="set-socialLinks-pinterest" name="socialLinks.pinterest" value={formData.socialLinks?.pinterest || ''} onChange={handleChange} className="form-input" placeholder="username" /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-socialLinks-youtube"><FaYoutube /> YouTube</label>
            <input id="set-socialLinks-youtube" name="socialLinks.youtube" value={formData.socialLinks?.youtube || ''} onChange={handleChange} className="form-input" placeholder="channel handle" /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-socialLinks-twitter"><FaTwitter /> Twitter</label>
            <input id="set-socialLinks-twitter" name="socialLinks.twitter" value={formData.socialLinks?.twitter || ''} onChange={handleChange} className="form-input" placeholder="username" /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-socialLinks-facebook"><FaFacebook /> Facebook</label>
            <input id="set-socialLinks-facebook" name="socialLinks.facebook" value={formData.socialLinks?.facebook || ''} onChange={handleChange} className="form-input" placeholder="page or profile name" /></div>
          </div>
        )}

        {activeTab === 'store' && (
          <div className="glass-card" style={{ padding: 'var(--td-space-lg)', display: 'flex', flexDirection: 'column', gap: 'var(--td-space-md)' }}>
            <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)', marginBottom: 8 }}>Customize your storefront appearance.</p>
            <div className="form-group"><label className="form-label" htmlFor="set-store-tagline">Store Tagline</label>
            <input id="set-store-tagline" name="store.tagline" value={formData.store?.tagline || ''} onChange={handleChange} className="form-input" placeholder="A short description of your store" maxLength={200} /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-store-colorTheme">Custom Color Theme</label>
            <input id="set-store-colorTheme" name="store.colorTheme" value={formData.store?.colorTheme || ''} onChange={handleChange} className="form-input" placeholder="e.g. #4CAF50" /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-store-banner">Banner Image URL</label>
            <input id="set-store-banner" name="store.banner" value={formData.store?.banner || ''} onChange={handleChange} className="form-input" placeholder="https://..." /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-store-logo">Store Logo URL</label>
            <input id="set-store-logo" name="store.logo" value={formData.store?.logo || ''} onChange={handleChange} className="form-input" placeholder="https://..." /></div>
            <div className="form-group"><label className="form-label" htmlFor="set-store-returnPolicy">Return Policy</label>
            <textarea id="set-store-returnPolicy" name="store.returnPolicy" value={formData.store?.returnPolicy || ''} onChange={handleChange} className="form-input" placeholder="Describe your return policy..." rows={3} /></div>
          </div>
        )}

        {activeTab === 'payout' && (
          <div className="glass-card" style={{ padding: 'var(--td-space-lg)', display: 'flex', flexDirection: 'column', gap: 'var(--td-space-md)' }}>
            {user?.balance && (
              <div style={{ background: 'var(--td-surface-secondary)', padding: 16, borderRadius: 'var(--td-radius-sm)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div className="flex-between"><span style={{ color: 'var(--td-text-secondary)' }}>Available</span><strong style={{ color: 'var(--td-success)' }}>{formatPrice(user.balance.available, user.currency)}</strong></div>
                <div className="flex-between"><span style={{ color: 'var(--td-text-secondary)' }}>Pending</span><strong>{formatPrice(user.balance.pending, user.currency)}</strong></div>
                <div className="flex-between"><span style={{ color: 'var(--td-text-secondary)' }}>Total Earned</span><strong>{formatPrice(user.balance.totalEarned, user.currency)}</strong></div>
              </div>
            )}
            <div style={{ background: 'var(--td-surface-secondary)', padding: 16, borderRadius: 'var(--td-radius-sm)', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="flex-between">
                <strong>Stripe payout account</strong>
                <span style={{ color: stripeConnect?.payoutsEnabled ? 'var(--td-success)' : 'var(--td-error)' }}>
                  {stripeConnect?.mock ? 'Test payouts enabled' : (stripeConnect?.payoutsEnabled ? 'Ready' : (stripeConnect?.detailsSubmitted ? 'Verification pending' : 'Not connected'))}
                </span>
              </div>
              <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)' }}>
                {stripeConnect?.mock
                  ? 'Stripe Connect is not enabled yet, so cash-outs are simulated against your real test balance. Enable Stripe Connect to switch to live transfers.'
                  : 'Connect a Stripe account so TrendDrop can transfer your earnings to your bank. The payout method below is kept for your records.'}
              </p>
              <button type="button" className="btn btn-primary" onClick={handleConnectStripe} disabled={connectLoading || stripeConnect?.payoutsEnabled}>
                {connectLoading ? 'Opening Stripe…' : (stripeConnect?.payoutsEnabled ? (stripeConnect?.mock ? 'Test payouts enabled' : 'Payouts enabled') : 'Connect Stripe')}
              </button>
            </div>
            <div className="form-group"><label className="form-label" htmlFor="set-payoutMethod-type">Payout Method</label>
            <select id="set-payoutMethod-type" name="payoutMethod.type" value={formData.payoutMethod.type} onChange={handleChange} className="form-input"><option value="">Select method</option><option value="paypal">PayPal</option><option value="bank">Bank Transfer</option></select></div>
            {formData.payoutMethod.type === 'paypal' && <div className="form-group"><label className="form-label" htmlFor="set-payoutMethod-paypalEmail">PayPal Email</label>
            <input id="set-payoutMethod-paypalEmail" name="payoutMethod.paypalEmail" value={formData.payoutMethod.paypalEmail} onChange={handleChange} className="form-input" placeholder="you@paypal.com" /></div>}
            {formData.payoutMethod.type === 'bank' && <>
              <div className="form-group"><label className="form-label" htmlFor="set-payoutMethod-bankName">Bank Name</label>
            <input id="set-payoutMethod-bankName" name="payoutMethod.bankName" value={formData.payoutMethod.bankName} onChange={handleChange} className="form-input" placeholder="Bank name" /></div>
              <div className="form-group"><label className="form-label" htmlFor="set-payoutMethod-accountHolder">Account Holder</label>
            <input id="set-payoutMethod-accountHolder" name="payoutMethod.accountHolder" value={formData.payoutMethod.accountHolder} onChange={handleChange} className="form-input" placeholder="Account holder name" /></div>
              <div className="form-group"><label className="form-label" htmlFor="set-payoutMethod-accountNumber">Account Number</label>
            <input id="set-payoutMethod-accountNumber" name="payoutMethod.accountNumber" value={formData.payoutMethod.accountNumber} onChange={handleChange} className="form-input" placeholder="Account number" /></div>
              <div className="form-group"><label className="form-label" htmlFor="set-payoutMethod-routingNumber">Routing/SWIFT Code</label>
            <input id="set-payoutMethod-routingNumber" name="payoutMethod.routingNumber" value={formData.payoutMethod.routingNumber} onChange={handleChange} className="form-input" placeholder="Routing number" /></div>
            </>}
          </div>
        )}

        {activeTab === 'account' && (
          <div className="glass-card" style={{ padding: 'var(--td-space-lg)', display: 'flex', flexDirection: 'column', gap: 'var(--td-space-md)' }}>
            <div style={{ fontSize: 14, color: 'var(--td-text-secondary)', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <p><strong>Email:</strong> {user?.email}</p>
              <p><strong>Member since:</strong> {user?.createdAt ? displayDate(user.createdAt) : 'N/A'}</p>
            </div>
            <div style={{ borderTop: '1px solid var(--td-border)', paddingTop: 'var(--td-space-md)' }}>
              <div className="settings-danger" style={{ marginTop: 'var(--td-space-md)' }}>
                <h3>Danger Zone</h3>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-outline" onClick={() => { logout(); navigate('/'); }}><FaSignOutAlt size={14} /> Log Out</button>
                  <button type="button" className="btn btn-outline" style={{ color: 'var(--td-error)', borderColor: 'var(--td-error)' }} onClick={handleDeleteAccount}><FaTrash size={14} /> Delete Account</button>
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab !== 'account' && (
          <button type="submit" className="btn btn-primary btn-block btn-lg" disabled={loading} style={{ marginTop: 'var(--td-space-lg)' }}>
            {loading ? <><span className="spinner spinner-sm" /> Saving...</> : <><FaSave /> Save Changes</>}
          </button>
        )}
      </form>
    </div>
  );
}

export default Settings;