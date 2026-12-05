import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate, Link } from 'react-router-dom';
import { getPayoutDashboard, getCommissionInfo, getRatingsBySeller, getBundleRules, createBundleRule, updateBundleRule, deleteBundleRule, getPromos, createPromo, updatePromo, deletePromo, sendOfferToLikers } from '../services/api';
import api from '../services/api';
import StarRating from '../components/StarRating';
import ShopBoostCard from '../components/ShopBoostCard';
import SellerStatusPill from '../components/SellerStatusPill';
import { formatPrice } from '../utils/helpers';
import { useTheme } from '../context/ThemeContext';
import { FaStore, FaDollarSign, FaChartLine, FaHistory, FaRocket, FaQuestionCircle, FaTags, FaBoxes, FaBullhorn, FaTrash, FaPlus, FaEdit, FaCheckCircle, FaSpinner, FaExchangeAlt, FaToggleOn, FaToggleOff } from 'react-icons/fa';
import { toast } from 'react-toastify';

// Platform policy amounts (promo values, minimums, payouts) are authored in the
// settlement currency. Naming it once keeps every label honest: the number is
// displayed in the seller's currency, the label says which unit it was set in.
const SETTLEMENT_CURRENCY = 'USD';

const SellerDashboard = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const { currency } = useTheme();
  const [dashboard, setDashboard] = useState(null);
  const [commissionInfo, setCommissionInfo] = useState(null);
  const [reviews, setReviews] = useState(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('overview');

  // Bundle rules state
  const [bundleRules, setBundleRules] = useState([]);
  const [showBundleForm, setShowBundleForm] = useState(false);
  const [editingBundle, setEditingBundle] = useState(null);
  const [bundleForm, setBundleForm] = useState({ name: '', minQuantity: 2, discountPercent: 10, applicableCategories: [], description: '' });

  // Promo codes state
  const [promos, setPromos] = useState([]);
  const [showPromoForm, setShowPromoForm] = useState(false);
  const [editingPromo, setEditingPromo] = useState(null);
  const [promoForm, setPromoForm] = useState({ code: '', discountType: 'percentage', discountValue: 10, minPurchaseAmount: 0, usageLimit: 0, description: '' });

  // Offers to likers state
  const [listings, setListings] = useState([]);
  const [selectedListing, setSelectedListing] = useState('');
  const [offerToLikersForm, setOfferToLikersForm] = useState({ discountType: 'percentage', discountValue: 10, validHours: 48 });
  const [sendingOffer, setSendingOffer] = useState(false);

  // Auto-respond state (Feature 4)
  const [bulkAutoRespond, setBulkAutoRespond] = useState(false);
  const [savingBulkAutoRespond, setSavingBulkAutoRespond] = useState(false);
  const [bulkAutoRespondPercent, setBulkAutoRespondPercent] = useState(5);
  const [bulkAutoOfferLikers, setBulkAutoOfferLikers] = useState(true);
  const [savingBulkPercent, setSavingBulkPercent] = useState(false);

  useEffect(() => {
    if (!user) { navigate('/login'); return; }
    fetchData();
  }, [user, navigate]); // eslint-disable-line

  const fetchData = async () => {
    try {
      const [dashRes, commRes] = await Promise.all([
        // Fallbacks must mirror the real server rate (COMMISSION_RATE = 0.08):
        // a wrong fallback advertises a fee the platform does not charge.
        getPayoutDashboard().catch(() => ({ data: { commissionRate: 0.08, commissionPercent: 8, totalSales: 0, totalCommission: 0, totalEarnings: 0, pendingBalance: 0, pendingAmount: 0, payoutHistory: [], recentTransactions: [] } })),
        getCommissionInfo().catch(() => ({ data: { commissionPercent: 8, sellerKeeps: '92%', comparedTo: {} } })),
      ]);
      setDashboard(dashRes.data);
      setCommissionInfo(commRes.data);
      try { const revRes = await getRatingsBySeller(user._id); setReviews(revRes.data); } catch { setReviews({ averageRating: 0, count: 0 }); }
      
      // Fetch bundle rules and promos
      fetchBundleRules();
      fetchPromos();
      fetchListings();
    } catch (error) { console.error(error);
    toast.error('Could not load your dashboard'); }
    finally { setLoading(false); }
  };

  const fetchBundleRules = async () => {
    try { const res = await getBundleRules(); setBundleRules(Array.isArray(res.data) ? res.data : []); }
    catch { toast.error('Could not load your bundle rules'); }
  };

  const fetchPromos = async () => {
    try { const res = await getPromos(); setPromos(Array.isArray(res.data) ? res.data : []); }
    // An empty list on failure reads as "no promo codes yet", inviting the
    // seller to recreate codes that already exist.
    catch { toast.error('Could not load your promo codes'); }
  };

  const fetchListings = async () => {
    try {
      const res = await api.get('/listings/user/' + (user._id || user.id));
      const rows = res.data.listings || [];
      setListings(rows);
      // Reflect reality in the bulk toggle: ON when every listing has
      // auto-respond enabled (Feature 4).
      setBulkAutoRespond(rows.length > 0 && rows.every((l) => l.autoRespond?.enabled === true));
    } catch { toast.error('Could not load your listings'); }
  };

  // Bundle CRUD
  const handleCreateBundle = async () => {
    if (!bundleForm.name) return toast.error('Name and discount are required');
    const minQuantity = Number(bundleForm.minQuantity);
    const discountPercent = Number(bundleForm.discountPercent);
    if (!Number.isFinite(minQuantity) || minQuantity < 2) {
      return toast.error('Bundle quantity must be at least 2 items');
    }
    // A 150% bundle discount charges the buyer a negative price.
    if (!Number.isFinite(discountPercent) || discountPercent < 1 || discountPercent > 100) {
      return toast.error('Bundle discount must be between 1 and 100%');
    }
    try {
      if (editingBundle) {
        await updateBundleRule(editingBundle._id, bundleForm);
        toast.success('Bundle rule updated');
      } else {
        await createBundleRule(bundleForm);
        toast.success('Bundle rule created');
      }
      setShowBundleForm(false);
      setEditingBundle(null);
      setBundleForm({ name: '', minQuantity: 2, discountPercent: 10, applicableCategories: [], description: '' });
      fetchBundleRules();
    } catch (error) { toast.error(error.response?.data?.message || 'Error'); }
  };

  const handleEditBundle = (rule) => {
    setEditingBundle(rule);
    setBundleForm({
      name: rule.name,
      minQuantity: rule.minQuantity,
      discountPercent: rule.discountPercent,
      applicableCategories: rule.applicableCategories || [],
      description: rule.description || '',
    });
    setShowBundleForm(true);
  };

  const handleDeleteBundle = async (id) => {
    try { await deleteBundleRule(id); toast.success('Bundle rule deleted'); fetchBundleRules(); } catch { toast.error('Error deleting bundle rule'); }
  };

  // Promo CRUD
  const handleCreatePromo = async () => {
    if (!promoForm.code) return toast.error('Code and discount value are required');
    const discountValue = Number(promoForm.discountValue);
    if (!Number.isFinite(discountValue) || discountValue <= 0) {
      return toast.error('Discount value must be greater than 0');
    }
    // More than 100% off would make every discounted order negative.
    if (promoForm.discountType === 'percentage' && discountValue > 100) {
      return toast.error('A percentage promo cannot exceed 100%');
    }
    try {
      if (editingPromo) {
        await updatePromo(editingPromo._id, promoForm);
        toast.success('Promo code updated');
      } else {
        await createPromo(promoForm);
        toast.success('Promo code created');
      }
      setShowPromoForm(false);
      setEditingPromo(null);
      setPromoForm({ code: '', discountType: 'percentage', discountValue: 10, minPurchaseAmount: 0, usageLimit: 0, description: '' });
      fetchPromos();
    } catch (error) { toast.error(error.response?.data?.message || 'Error'); }
  };

  const handleEditPromo = (promo) => {
    setEditingPromo(promo);
    setPromoForm({
      code: promo.code,
      discountType: promo.discountType,
      discountValue: promo.discountValue,
      minPurchaseAmount: promo.minPurchaseAmount || 0,
      usageLimit: promo.usageLimit || 0,
      description: promo.description || '',
    });
    setShowPromoForm(true);
  };

  const handleDeletePromo = async (id) => {
    try { await deletePromo(id); toast.success('Promo code deleted'); fetchPromos(); } catch { toast.error('Error deleting promo code'); }
  };

  // Send offer to likers
  const handleSendOfferToLikers = async () => {
    if (!selectedListing) return toast.error('Select a listing');
    const discountValue = Number(offerToLikersForm.discountValue);
    if (!Number.isFinite(discountValue) || discountValue <= 0) {
      return toast.error('Discount must be greater than 0');
    }
    if (offerToLikersForm.discountType === 'percentage' && discountValue > 100) {
      return toast.error('A percentage discount cannot exceed 100%');
    }
    const offerListing = listings.find((l) => String(l._id) === String(selectedListing));
    const listPrice = Number(offerListing?.price);
    if (offerToLikersForm.discountType === 'fixed' && Number.isFinite(listPrice) && discountValue >= listPrice) {
      return toast.error('A fixed discount must be less than the listing price');
    }
    setSendingOffer(true);
    try {
      await sendOfferToLikers({
        listingId: selectedListing,
        discountType: offerToLikersForm.discountType,
        discountValue: Number(offerToLikersForm.discountValue),
        validHours: Number(offerToLikersForm.validHours),
      });
      toast.success('Exclusive offer sent to all likers!');
      setSelectedListing('');
    } catch (error) { toast.error(error.response?.data?.message || 'Error sending offer'); }
    finally { setSendingOffer(false); }
  };

  // Auto-respond bulk toggle (Feature 4)
  const handleBulkToggleAutoRespond = async () => {
    setSavingBulkAutoRespond(true);
    try {
      await api.patch('/listings/bulk/auto-respond', { enabled: !bulkAutoRespond });
      setBulkAutoRespond(!bulkAutoRespond);
      toast.success(`Auto-respond ${!bulkAutoRespond ? 'enabled' : 'disabled'} for all listings`);
      fetchListings();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Configure auto-respond on each listing via the Edit page.');
    }
    setSavingBulkAutoRespond(false);
  };

  // Auto-respond bulk update as a percentage off list price (Feature 4).
  // Enables auto-respond for ALL listings with minPrice = price × (1 - percent/100).
  // Default 5% (seller accepts offers at 95% of list price). User can enter any number 0–100.
  // autoOfferToLikers (default ON): likers instantly receive an accepted offer at minPrice.
  const handleBulkUpdateAutoPercent = async () => {
    const pct = Number(bulkAutoRespondPercent);
    if (isNaN(pct) || pct < 0 || pct > 100) {
      toast.error('Enter a percentage between 0 and 100');
      return;
    }
    setSavingBulkPercent(true);
    try {
      const res = await api.patch('/listings/bulk/auto-respond', {
        enabled: true,
        percentOff: pct,
        autoOfferToLikers: bulkAutoOfferLikers,
      });
      setBulkAutoRespond(true);
      toast.success(res.data.message || `Auto-respond enabled for all listings (${pct}% off)`);
      fetchListings();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to bulk-update auto-respond.');
    }
        setSavingBulkPercent(false);
  };

  // The offer-to-likers discount applies to the selected listing in its own
  // currency; the form labels the amount with that currency instead of "$".
  const selectedOfferListing = listings.find(l => String(l._id) === String(selectedListing));



  if (loading) return (
    <div className="page-container">
      <h1 className="page-title"><FaStore /> Seller Dashboard</h1>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 16 }}>
        {[...Array(3)].map((_, i) => <div key={i} className="skeleton" style={{ height: 100, borderRadius: 'var(--td-radius-lg)' }} />)}
      </div>
    </div>
  );

  if (!dashboard) return <div className="page-container"><div className="empty-state"><h2>Failed to load</h2></div></div>;

  // Seller-facing cards. The platform's commission cut (dashboard.totalCommission)
  // is intentionally NOT shown to sellers — it's an internal/platform figure.
  // Money accuracy: Total Sales is gross, Your Earnings is realized (completed),
  // Pending Payout is owed-but-not-yet-released.
  const stats = [
    { label: 'Total Sales', value: formatPrice(dashboard.totalSales || 0, SETTLEMENT_CURRENCY), color: 'var(--td-primary)', icon: <FaDollarSign />, caption: 'Gross sales volume, before commission' },
    { label: 'Your Earnings', value: formatPrice(dashboard.totalEarnings || 0, SETTLEMENT_CURRENCY), color: 'var(--td-success)', icon: <FaChartLine />, caption: 'Already released to your balance' },
    { label: 'Pending Payout', value: formatPrice(dashboard.pendingBalance ?? dashboard.pendingAmount ?? 0, SETTLEMENT_CURRENCY), color: 'var(--td-warning)', icon: <FaHistory />, caption: 'Owed to you, released after delivery' },
  ];

  const tabs = [
    { id: 'overview', label: 'Overview', icon: FaStore },
    { id: 'bundles', label: 'Bundle Rules', icon: FaBoxes },
    { id: 'promos', label: 'Promo Codes', icon: FaTags },
    { id: 'offer-likers', label: 'Offers to Likers', icon: FaBullhorn },
    { id: 'auto-respond', label: 'Auto Respond', icon: FaExchangeAlt },
  ];

  const categories = ['Women', 'Men', 'Kids', 'Electronics', 'Home', 'Beauty', 'Accessories'];

  return (
    <div className="page-container" style={{ maxWidth: 960, margin: '0 auto' }}>
      <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}><FaStore /> Seller Dashboard</h1>
      <div style={{ marginBottom: 12 }}><SellerStatusPill /></div>

      {/* Tabs. Not a `.tabs` rail: that rail is a horizontally scrollable pill,
          and on iPhone Safari the wrapped rows inside it were clipped, so the
          sections after Overview could not be reached. `.dashboard-tabs` is a
          plain wrap on desktop and a two-column grid on phones. */}
      <div className="dashboard-tabs">
        {tabs.map(tab => (
          <button
            key={tab.id}
            type="button"
            className={`btn ${activeTab === tab.id ? 'btn-primary' : 'btn-outline'}`}
            aria-pressed={activeTab === tab.id}
            onClick={() => setActiveTab(tab.id)}
          >
            <tab.icon size={14} style={{ marginRight: 6 }} />{tab.label}
          </button>
        ))}
      </div>

      {/* ===== TAB: Overview ===== */}
      {activeTab === 'overview' && (
        <>
          {/* Commission Banner */}
          {commissionInfo && (
            <div className="commission-section" style={{ borderRadius: 'var(--td-radius-xl)', marginBottom: 'var(--td-space-lg)', animation: 'fadeInUp 0.3s ease-out' }}>
              <div style={{ textAlign: 'center' }}>
                <div style={{ fontSize: 14, opacity: 0.9, marginBottom: 4 }}>TrendDrop Commission</div>
                <div style={{ fontSize: 48, fontWeight: 800, marginBottom: 4 }}>Only {commissionInfo.commissionPercent}%</div>
                <div style={{ fontSize: 16, marginBottom: 16 }}>You keep {commissionInfo.sellerKeeps} of every sale</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, background: 'rgba(255,255,255,0.12)', borderRadius: 'var(--td-radius-md)', padding: 16, maxWidth: 400, margin: '0 auto' }}>
                  {Object.entries(commissionInfo.comparedTo || {}).map(([platform, rate]) => (
                    <div key={platform} style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 11, textTransform: 'uppercase', opacity: 0.8, marginBottom: 4, letterSpacing: 1 }}>{platform}</div>
                      <div style={{ fontSize: platform === 'trenddrop' ? 22 : 18, fontWeight: platform === 'trenddrop' ? 800 : 600 }}>{rate}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Stats Grid */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 16, marginBottom: 'var(--td-space-lg)' }}>
            {stats.map((stat, i) => (
              <div key={i} className="glass-card" style={{ padding: 'var(--td-space-lg)', textAlign: 'center', animation: `fadeInUp 0.3s ease-out ${i * 0.05}s both` }}>
                <div style={{ color: stat.color, marginBottom: 8 }}>{stat.icon}</div>
                <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>{stat.label}</div>
                <div style={{ fontSize: 24, fontWeight: 800, color: stat.color }}>{stat.value}</div>
                {stat.caption && (
                  <div style={{ fontSize: 11, color: 'var(--td-text-tertiary)', marginTop: 4, lineHeight: 1.35 }}>{stat.caption}</div>
                )}
              </div>
            ))}
          </div>

          {/* Feature 3 — Boost Whole Shop toggle */}
          <ShopBoostCard />

          {/* Reviews & Quick Links */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 'var(--td-space-lg)' }}>
            {reviews && (
              <div className="glass-card" style={{ padding: 'var(--td-space-lg)', display: 'flex', alignItems: 'center', gap: 16 }}>
                <div style={{ fontSize: 36, fontWeight: 800, color: 'var(--td-primary)' }}>{reviews.averageRating?.toFixed(1) || '0.0'}</div>
                <div><StarRating rating={reviews.averageRating || 0} size={18} readonly /><div style={{ fontSize: 13, color: 'var(--td-text-tertiary)', marginTop: 4 }}>{reviews.count || 0} reviews</div></div>
              </div>
            )}
            <div className="glass-card" style={{ padding: 'var(--td-space-lg)', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <h4 style={{ fontSize: 14, fontWeight: 600, color: 'var(--td-text-secondary)' }}>Quick Actions</h4>
              <Link to="/sell" className="btn btn-primary btn-sm btn-block"><FaRocket size={14} /> List New Item</Link>
              <button className="btn btn-outline btn-sm btn-block" onClick={() => setActiveTab('bundles')}><FaBoxes size={14} /> Manage Bundle Rules</button>
              <button className="btn btn-outline btn-sm btn-block" onClick={() => setActiveTab('promos')}><FaTags size={14} /> Manage Promo Codes</button>
            </div>
          </div>

          {/* Payout History */}
          <div className="glass-card" style={{ overflow: 'hidden', marginBottom: 'var(--td-space-lg)' }}>
            <div style={{ padding: 'var(--td-space-md) var(--td-space-lg)', borderBottom: '1px solid var(--td-border)', fontWeight: 700, fontSize: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
              <FaHistory size={16} /> Payout History
            </div>
            {dashboard.payoutHistory?.length === 0 ? (
              <div className="empty-state" style={{ padding: 'var(--td-space-xxl)' }}>
                <div className="empty-state-icon"><FaDollarSign aria-hidden="true" /></div>
                <h3>No payouts yet</h3>
                <p>Complete your first sale to see payouts here</p>
              </div>
            ) : (
              dashboard.payoutHistory?.map((p, i) => (
                <div key={i} style={{ padding: 'var(--td-space-md) var(--td-space-lg)', borderBottom: i < dashboard.payoutHistory.length - 1 ? '1px solid var(--td-border-light)' : 'none', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{p.listing?.title || 'Sale'}</div>
                    <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>Sale: {formatPrice(p.salePrice, p.currency || currency)} • Fee: {formatPrice(p.commissionAmount, p.currency || currency)}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontWeight: 700, color: 'var(--td-success)', fontSize: 16 }}>+{formatPrice(p.payoutAmount, p.currency || currency)}</div>
                    <div style={{ fontSize: 11, color: 'var(--td-text-tertiary)' }}>{(p.paidAt || p.createdAt) ? new Date(p.paidAt || p.createdAt).toLocaleDateString('en-US', { timeZone: 'UTC' }) : ''}</div>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* How Payouts Work */}
          <div className="glass-card" style={{ padding: 'var(--td-space-lg)' }}>
            <h3 style={{ fontSize: 16, fontWeight: 700, marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8 }}><FaQuestionCircle /> How Payouts Work</h3>
            <div style={{ fontSize: 14, color: 'var(--td-text-secondary)', lineHeight: 2 }}>
              <div>1️⃣ <strong>List your item</strong> — It's free to list</div>
              <div>2️⃣ <strong>Buyer purchases</strong> — Payment is held securely</div>
              <div>3️⃣ <strong>Ship within 7 days</strong> — Use prepaid shipping label</div>
              <div>4️⃣ <strong>Buyer confirms delivery</strong> — Funds are released</div>
              <div>5️⃣ <strong>Get paid</strong> — Only {commissionInfo?.commissionPercent || 8}% commission deducted</div>
            </div>
          </div>
        </>
      )}

      {/* ===== TAB: Bundle Rules ===== */}
      {activeTab === 'bundles' && (
        <div className="glass-card" style={{ overflow: 'hidden' }}>
          <div style={{ padding: 'var(--td-space-md) var(--td-space-lg)', borderBottom: '1px solid var(--td-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontWeight: 700, fontSize: 16, display: 'flex', alignItems: 'center', gap: 8 }}><FaBoxes /> Bundle Rules</span>
            <button className="btn btn-primary btn-sm" onClick={() => { setEditingBundle(null); setBundleForm({ name: '', minQuantity: 2, discountPercent: 10, applicableCategories: [], description: '' }); setShowBundleForm(!showBundleForm); }}>
              <FaPlus size={12} /> {showBundleForm ? 'Cancel' : 'New Rule'}
            </button>
          </div>

          {/* Create/Edit form */}
          {showBundleForm && (
            <div style={{ padding: 'var(--td-space-lg)', borderBottom: '1px solid var(--td-border-light)', background: 'var(--td-surface-2)' }}>
              <h4 style={{ marginBottom: 12 }}>{editingBundle ? 'Edit Bundle Rule' : 'Create Bundle Rule'}</h4>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <input className="form-input" aria-label="Bundle rule name" placeholder="Rule name (e.g., Summer Bundle)" value={bundleForm.name} onChange={e => setBundleForm({...bundleForm, name: e.target.value})} />
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span>Buy</span>
                  <input className="form-input" type="number" min={2} aria-label="Bundle minimum item quantity" style={{ width: 70 }} value={bundleForm.minQuantity} onChange={e => setBundleForm({...bundleForm, minQuantity: Number(e.target.value)})} />
                  <span>+ items, get</span>
                  <input className="form-input" type="number" min={1} max={100} aria-label="Bundle discount percent" style={{ width: 70 }} value={bundleForm.discountPercent} onChange={e => setBundleForm({...bundleForm, discountPercent: Number(e.target.value)})} />
                  <span>% off</span>
                </div>
              </div>
              <div style={{ marginTop: 12 }}>
                <label style={{ fontSize: 13, color: 'var(--td-text-tertiary)', marginBottom: 6, display: 'block' }}>Applicable Categories (leave empty for all):</label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {categories.map(cat => (
                    <label key={cat} className="checkbox-label" style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4, fontSize: 13 }}>
                      <input type="checkbox" checked={bundleForm.applicableCategories.includes(cat)} onChange={e => {
                        const cats = bundleForm.applicableCategories;
                        setBundleForm({...bundleForm, applicableCategories: e.target.checked ? [...cats, cat] : cats.filter(c => c !== cat)});
                      }} />
                      {cat}
                    </label>
                  ))}
                </div>
              </div>
              <textarea className="form-input" aria-label="Bundle description" style={{ marginTop: 12, minHeight: 60 }} placeholder="Description shown to buyers (optional)" value={bundleForm.description} onChange={e => setBundleForm({...bundleForm, description: e.target.value})} />
              <button className="btn btn-primary btn-sm" style={{ marginTop: 12 }} onClick={handleCreateBundle}>
                {editingBundle ? 'Update Rule' : 'Create Rule'}
              </button>
            </div>
          )}

          {/* Bundle rules list */}
          {bundleRules.length === 0 && !showBundleForm ? (
            <div className="empty-state" style={{ padding: 'var(--td-space-xxl)' }}>
              <div className="empty-state-icon"><FaBoxes aria-hidden="true" /></div>
              <h3>No bundle rules yet</h3>
              <p>Create bundle discounts like "Buy 2+ items, get 15% off"</p>
            </div>
          ) : (
            bundleRules.map(rule => (
              <div key={rule._id} style={{ padding: 'var(--td-space-md) var(--td-space-lg)', borderBottom: '1px solid var(--td-border-light)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{rule.name}</div>
                  <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>
                    Buy {rule.minQuantity}+ items → {rule.discountPercent}% off
                    {rule.applicableCategories?.length > 0 && ` (${rule.applicableCategories.join(', ')})`}
                    {rule.usageCount > 0 && ` • Used ${rule.usageCount} times`}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn btn-outline btn-sm" onClick={() => handleEditBundle(rule)} aria-label="Edit bundle rule"><FaEdit size={12} /></button>
                  <button className="btn btn-outline btn-sm" style={{ color: 'var(--td-error)' }} onClick={() => handleDeleteBundle(rule._id)} aria-label="Delete bundle rule"><FaTrash size={12} /></button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* ===== TAB: Promo Codes ===== */}
      {activeTab === 'promos' && (
        <div className="glass-card" style={{ overflow: 'hidden' }}>
          <div style={{ padding: 'var(--td-space-md) var(--td-space-lg)', borderBottom: '1px solid var(--td-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontWeight: 700, fontSize: 16, display: 'flex', alignItems: 'center', gap: 8 }}><FaTags /> Promo Codes</span>
            <button className="btn btn-primary btn-sm" onClick={() => { setEditingPromo(null); setPromoForm({ code: '', discountType: 'percentage', discountValue: 10, minPurchaseAmount: 0, usageLimit: 0, description: '' }); setShowPromoForm(!showPromoForm); }}>
              <FaPlus size={12} /> {showPromoForm ? 'Cancel' : 'New Promo'}
            </button>
          </div>

          {/* Create/Edit promo form */}
          {showPromoForm && (
            <div style={{ padding: 'var(--td-space-lg)', borderBottom: '1px solid var(--td-border-light)', background: 'var(--td-surface-2)' }}>
              <h4 style={{ marginBottom: 12 }}>{editingPromo ? 'Edit Promo Code' : 'Create Promo Code'}</h4>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <input className="form-input" aria-label="Promo code" placeholder="Code (e.g., SAVE10)" value={promoForm.code} onChange={e => setPromoForm({...promoForm, code: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '')})} />
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <select className="form-input" aria-label="Promo discount type" style={{ width: 'auto' }} value={promoForm.discountType} onChange={e => setPromoForm({...promoForm, discountType: e.target.value})}>
                    <option value="percentage">% Off</option>
                    <option value="fixed">{`Amount off (${SETTLEMENT_CURRENCY})`}</option>
                  </select>
                  <input className="form-input" type="number" min={0.01} step={promoForm.discountType === 'percentage' ? 1 : 0.01} aria-label="Promo discount value" style={{ width: 80 }} value={promoForm.discountValue} onChange={e => setPromoForm({...promoForm, discountValue: Number(e.target.value)})} />
                </div>
              </div>
              <div style={{ display: 'flex', gap: 12, marginTop: 12, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ fontSize: 13 }}>{`Min purchase (${SETTLEMENT_CURRENCY}):`}</span>
                  <input className="form-input" type="number" min={0} aria-label="Promo minimum purchase amount" style={{ width: 80 }} value={promoForm.minPurchaseAmount} onChange={e => setPromoForm({...promoForm, minPurchaseAmount: Number(e.target.value)})} />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ fontSize: 13 }}>Usage limit:</span>
                  <input className="form-input" type="number" min={0} aria-label="Promo usage limit" style={{ width: 80 }} value={promoForm.usageLimit} onChange={e => setPromoForm({...promoForm, usageLimit: Number(e.target.value)})} />
                  <span style={{ fontSize: 11, color: 'var(--td-text-tertiary)' }}>(0 = unlimited)</span>
                </div>
              </div>
              <textarea className="form-input" aria-label="Promo description" style={{ marginTop: 12, minHeight: 60 }} placeholder="Description (optional)" value={promoForm.description} onChange={e => setPromoForm({...promoForm, description: e.target.value})} />
              <button className="btn btn-primary btn-sm" style={{ marginTop: 12 }} onClick={handleCreatePromo}>
                {editingPromo ? 'Update Promo' : 'Create Promo'}
              </button>
            </div>
          )}

          {/* Promo codes list */}
          {promos.length === 0 && !showPromoForm ? (
            <div className="empty-state" style={{ padding: 'var(--td-space-xxl)' }}>
              <div className="empty-state-icon"><FaTags aria-hidden="true" /></div>
              <h3>No promo codes yet</h3>
              <p>Create codes like SAVE10 or SUMMER20 for your buyers</p>
            </div>
          ) : (
            promos.map(promo => (
              <div key={promo._id} style={{ padding: 'var(--td-space-md) var(--td-space-lg)', borderBottom: '1px solid var(--td-border-light)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14, display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="badge badge-primary">{promo.code}</span>
                    <span style={{ fontSize: 12, color: promo.isActive ? 'var(--td-success)' : 'var(--td-text-tertiary)' }}>
                      {promo.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>
                    {promo.discountType === 'percentage' ? `${promo.discountValue}% off` : `${formatPrice(promo.discountValue, SETTLEMENT_CURRENCY)} off`}
                    {promo.usageLimit > 0 && ` • Used ${promo.usageCount}/${promo.usageLimit}`}
                    {promo.minPurchaseAmount > 0 && ` • Min ${formatPrice(promo.minPurchaseAmount, SETTLEMENT_CURRENCY)}`}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn btn-outline btn-sm" onClick={() => handleEditPromo(promo)} aria-label={`Edit promo ${promo.code || ''}`.trim()}><FaEdit size={12} /></button>
                  <button className="btn btn-outline btn-sm" style={{ color: 'var(--td-error)' }} onClick={() => handleDeletePromo(promo._id)} aria-label={`Delete promo ${promo.code || ''}`.trim()}><FaTrash size={12} /></button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* ===== TAB: Offers to Likers ===== */}
      {activeTab === 'offer-likers' && (
        <div className="glass-card" style={{ padding: 'var(--td-space-lg)' }}>
          <h3 style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}><FaBullhorn /> Send Offer to Likers</h3>
          <p style={{ fontSize: 14, color: 'var(--td-text-tertiary)', marginBottom: 16 }}>
            Send a time-limited exclusive discount to everyone who liked a listing. Max 1 per week.
          </p>

          <div style={{ marginBottom: 12 }}>
            <label htmlFor="seller-dashboard-select-listing" style={{ fontSize: 13, fontWeight: 600, marginBottom: 4, display: 'block' }}>Select Listing</label>
            <select id="seller-dashboard-select-listing" className="form-input" value={selectedListing} onChange={e => setSelectedListing(e.target.value)}>
              <option value="">Choose a listing...</option>
              {listings.map(l => (
                <option key={l._id} value={l._id}>{l.title} ({formatPrice(l.price, l.currency || 'USD')})</option>
              ))}
            </select>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 12 }}>
            <div>
              <label htmlFor="seller-dashboard-discount-type" style={{ fontSize: 13, fontWeight: 600, marginBottom: 4, display: 'block' }}>Discount Type</label>
              <select id="seller-dashboard-discount-type" className="form-input" value={offerToLikersForm.discountType} onChange={e => setOfferToLikersForm({...offerToLikersForm, discountType: e.target.value})}>
                <option value="percentage">Percentage (%)</option>
                {/* A fixed discount is taken off the listing in its own
                    currency, so the option must not claim dollars. */}
                <option value="fixed">Fixed Amount</option>
              </select>
            </div>
            <div>
              <label htmlFor="seller-dashboard-discount-value" style={{ fontSize: 13, fontWeight: 600, marginBottom: 4, display: 'block' }}>
                Discount Value{offerToLikersForm.discountType === 'fixed' && selectedOfferListing
                  ? ` (${(selectedOfferListing.currency || 'USD').toUpperCase()})`
                  : ''}
              </label>
              <input id="seller-dashboard-discount-value" className="form-input" type="number" min={1} value={offerToLikersForm.discountValue} onChange={e => setOfferToLikersForm({...offerToLikersForm, discountValue: e.target.value})} />
            </div>
          </div>

          <div style={{ marginBottom: 16 }}>
            <label htmlFor="seller-dashboard-valid-for" style={{ fontSize: 13, fontWeight: 600, marginBottom: 4, display: 'block' }}>Valid For (hours)</label>
            <select id="seller-dashboard-valid-for" className="form-input" style={{ width: 150 }} value={offerToLikersForm.validHours} onChange={e => setOfferToLikersForm({...offerToLikersForm, validHours: e.target.value})}>
              <option value={24}>24 hours</option>
              <option value={48}>48 hours</option>
              <option value={72}>72 hours</option>
            </select>
          </div>

          <button className="btn btn-primary" disabled={!selectedListing || sendingOffer} onClick={handleSendOfferToLikers}>
            {sendingOffer ? <><FaSpinner className="spin" /> Sending...</> : <><FaBullhorn /> Send Offer to Likers</>}
          </button>
        </div>
      )}

      {/* ===== TAB: Auto Respond (Feature 4) ===== */}
      {activeTab === 'auto-respond' && (
        <div className="glass-card" style={{ padding: 'var(--td-space-xl)', borderRadius: 'var(--td-radius-xl)' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16, marginBottom: 20 }}>
            <div style={{ width: 48, height: 48, borderRadius: 'var(--td-radius-lg)', background: 'linear-gradient(135deg, var(--td-primary) 0%, var(--td-primary-light) 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', flexShrink: 0 }}>
              <FaExchangeAlt size={20} />
            </div>
            <div style={{ flex: 1 }}>
              <h3 style={{ fontSize: 18, fontWeight: 800, margin: 0, marginBottom: 4 }}>Auto Respond &amp; Smart Offers</h3>
              <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)', margin: 0, lineHeight: 1.5 }}>
                Automatically accept offers at or above your minimum price. Send instant offers to everyone who likes your listings.
              </p>
            </div>
          </div>

          {/* Bulk toggle */}
          <div style={{ padding: 'var(--td-space-md)', background: 'var(--td-surface-secondary)', borderRadius: 'var(--td-radius-md)', marginBottom: 20, border: '1px solid var(--td-border)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 2 }}>Auto-Respond All Listings</div>
                <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>Automatically accept offers at or above the listing price</div>
              </div>
              <button className={`btn ${bulkAutoRespond ? 'btn-primary' : 'btn-outline'}`} onClick={handleBulkToggleAutoRespond} disabled={savingBulkAutoRespond} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {savingBulkAutoRespond ? <FaSpinner className="spin" /> : bulkAutoRespond ? <FaToggleOn size={16} /> : <FaToggleOff size={16} />}
                {bulkAutoRespond ? 'Enabled' : 'Disabled'}
              </button>
            </div>
          </div>

          {/* Bulk update as percentage off list price */}
          <div style={{ padding: 'var(--td-space-md)', background: 'var(--td-surface-secondary)', borderRadius: 'var(--td-radius-md)', marginBottom: 20, border: '1px solid var(--td-border)' }}>
            <div style={{ marginBottom: 8 }}>
              <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 2 }}>Bulk Update Minimum Price</div>
              <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>Set auto-respond minimum for ALL listings as a percentage off the list price. Default 5%.</div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label htmlFor="bulk-auto-respond-pct" style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap' }}>Discount</label>
                <input
                  id="bulk-auto-respond-pct"
                  className="form-input"
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  value={bulkAutoRespondPercent}
                  onChange={e => setBulkAutoRespondPercent(e.target.value)}
                  placeholder="5"
                  style={{ width: 80 }}
                  aria-label="Bulk auto-respond percentage off list price"
                />
                <span style={{ fontSize: 13, fontWeight: 600 }}>%</span>
              </div>
              <button className="btn btn-primary" onClick={handleBulkUpdateAutoPercent} disabled={savingBulkPercent} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {savingBulkPercent ? <FaSpinner className="spin" /> : <FaCheckCircle />}
                {savingBulkPercent ? 'Updating...' : 'Update All'}
              </button>
              <div style={{ fontSize: 11, color: 'var(--td-text-tertiary)' }}>
                {listings.length > 0 ? `Will set min price to ${100 - Number(bulkAutoRespondPercent || 0)}% of list price for ${listings.length} listing${listings.length === 1 ? '' : 's'}.` : 'No listings to update.'}
              </div>
            </div>
            <label htmlFor="bulk-auto-offer-likers" style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, cursor: 'pointer' }}>
              <input
                id="bulk-auto-offer-likers"
                type="checkbox"
                checked={bulkAutoOfferLikers}
                onChange={e => setBulkAutoOfferLikers(e.target.checked)}
                style={{ accentColor: 'var(--td-primary)', width: 16, height: 16 }}
              />
              <span style={{ fontSize: 12, color: 'var(--td-text-secondary)' }}><FaExchangeAlt aria-hidden="true" /> Auto-offer to likers — likers instantly receive an accepted offer at the minimum price</span>
            </label>
          </div>

          {/* Per-listing auto-respond status */}
          <h4 style={{ fontSize: 14, fontWeight: 700, marginBottom: 12 }}>Per-Listing Auto Respond</h4>
          {listings.length === 0 ? (
            <div className="empty-state" style={{ padding: 30 }}>
              <div className="empty-state-icon"><FaBoxes aria-hidden="true" /></div>
              <h3>No listings yet</h3>
              <p>Create a listing to enable auto-respond for it.</p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {listings.map(l => {
                const ar = l.autoRespond || {};
                const isEnabled = ar.enabled === true;
                return (
                  <div key={l._id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: 'var(--td-space-md)', borderRadius: 'var(--td-radius-md)', border: '1px solid var(--td-border)', background: isEnabled ? 'rgba(16,217,142,0.04)' : 'var(--td-surface)' }}>
                    <div style={{ width: 36, height: 36, borderRadius: 'var(--td-radius-sm)', background: 'var(--td-surface-tertiary)', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', flexShrink: 0 }}>
                      {l.images && l.images[0] ? <img src={l.images[0]} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : <FaStore size={14} color="var(--td-text-tertiary)" />}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.title}</div>
                      <div style={{ fontSize: 11, color: 'var(--td-text-tertiary)' }}>
                        {formatPrice(l.price, l.currency || 'USD')}
                        {isEnabled && ar.minPrice ? ` \u00b7 min ${formatPrice(ar.minPrice, l.currency || 'USD')}` : ''}
                        {isEnabled && ar.autoOfferToLikers ? ' \u00b7 \ud83d\udce8 auto-offer to likers' : ''}
                      </div>
                    </div>
                    <span style={{ fontSize: 11, fontWeight: 700, padding: '3px 10px', borderRadius: 'var(--td-radius-full)', background: isEnabled ? 'var(--td-success)' : 'var(--td-surface-tertiary)', color: isEnabled ? '#fff' : 'var(--td-text-tertiary)', whiteSpace: 'nowrap' }}>
                      {isEnabled ? 'ON' : 'OFF'}
                    </span>
                    <Link to={'/listing/' + l._id + '/edit'} className="btn btn-outline btn-sm" style={{ fontSize: 11 }}>Configure</Link>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default SellerDashboard;