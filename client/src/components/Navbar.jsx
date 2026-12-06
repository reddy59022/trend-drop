import React, { useState, useEffect, useRef } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useCart } from '../context/CartContext';
import { useTheme } from '../context/ThemeContext';
import api from '../services/api';
import { currencies as CURRENCY_MAP, formatPrice, getCurrencyByCountry } from '../utils/helpers';
import { 
  FaSearch, 
  FaBars, 
  FaTimes, 
  FaBell, 
  FaHeart, 
  FaEnvelope, 
  FaShoppingBag,
  FaUser,
  FaCog,
  FaSignOutAlt,
  FaMoon,
  FaSun,
  FaGlobe,
  FaStore,
  FaExchangeAlt,
  FaStar,
  FaShieldAlt,
  FaClipboardCheck,
  FaPlusCircle,
  FaGavel,
  FaUndo,
  FaUserPlus,
  FaAward,
  FaTag,
  FaFemale,
  FaMale,
  FaChild,
  FaMobileAlt,
  FaCouch,
  FaSpa,
  FaTshirt,
} from 'react-icons/fa';

// Currency dropdown: curated popular list first; the ACTIVE currency is
// always prepended so an IP-auto-selected currency (e.g. CHF/SEK/NOK from
// the visitor's country) is visible and selectable even when it is outside
// the popular set. Symbols/names come from the shared helpers map that
// mirrors server config/currencies.js — single source of truth.
const POPULAR_CURRENCIES = [
  'USD', 'EUR', 'GBP', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK',
  'JPY', 'INR', 'CAD', 'AUD', 'BRL', 'CNY', 'KRW',
];

const currencyOptions = (active) => {
  const codes = active && POPULAR_CURRENCIES.indexOf(active) === -1
    ? [active, ...POPULAR_CURRENCIES]
    : POPULAR_CURRENCIES.slice();
  return codes
    .filter((code) => CURRENCY_MAP[code])
    .map((code) => ({ code, symbol: CURRENCY_MAP[code].symbol, name: CURRENCY_MAP[code].name }));
};

// Country dropdown: launch markets from GET /marketplace/countries, with a
// static fallback for API failures and the auto-detected country prepended
// whenever it is not already listed (e.g. a visitor from an upcoming market).
const FALLBACK_COUNTRIES = [
  { code: 'US', name: 'United States', currency: 'USD', flag: '🇺🇸' },
  { code: 'GB', name: 'United Kingdom', currency: 'GBP', flag: '🇬🇧' },
  { code: 'DE', name: 'Germany', currency: 'EUR', flag: '🇪🇺' },
  { code: 'FR', name: 'France', currency: 'EUR', flag: '🇫🇷' },
  { code: 'IT', name: 'Italy', currency: 'EUR', flag: '🇮🇹' },
  { code: 'ES', name: 'Spain', currency: 'EUR', flag: '🇪🇸' },
  { code: 'NL', name: 'Netherlands', currency: 'EUR', flag: '🇳🇱' },
  { code: 'CH', name: 'Switzerland', currency: 'CHF', flag: '🇨🇭' },
  { code: 'SE', name: 'Sweden', currency: 'SEK', flag: '🇸🇪' },
];

const languages = [
  { code: 'en', name: 'English', flag: '🇺🇸' },
  { code: 'es', name: 'Español', flag: '🇪🇸' },
  { code: 'fr', name: 'Français', flag: '🇫🇷' },
  { code: 'de', name: 'Deutsch', flag: '🇩🇪' },
  { code: 'pt', name: 'Português', flag: '🇧🇷' },
  { code: 'ja', name: '日本語', flag: '🇯🇵' },
  { code: 'ko', name: '한국어', flag: '🇰🇷' },
  { code: 'zh', name: '中文', flag: '🇨🇳' },
  { code: 'ar', name: 'العربية', flag: '🇸🇦' },
  { code: 'hi', name: 'हिन्दी', flag: '🇮🇳' },
];

const Navbar = () => {
  const { user, logout } = useAuth();
  const { cart } = useCart();
  const { theme, toggleTheme, language, changeLanguage, currency, changeCurrency, country, changeCountry } = useTheme();
  // The cart context can be momentarily null (provider teardown, a stored value
  // that failed to parse). MobileTabBar already guards this; the header did not
  // and took the whole shell down with `null.reduce`.
  const cartCount = (cart || []).reduce((sum, i) => sum + (i?.quantity || 0), 0);
  const navigate = useNavigate();
  const location = useLocation();
  
  const [searchQuery, setSearchQuery] = useState('');
  const [searchSuggestions, setSearchSuggestions] = useState([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [shopOpen, setShopOpen] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [countriesList, setCountriesList] = useState([]);
  
  const searchRef = useRef(null);
  const isFirstRender = useRef(true);
  const dropdownRef = useRef(null);
  const prefsRef = useRef(null);
  const prefsPanelRef = useRef(null);
  const prefsTriggerRef = useRef(null);
  const menuToggleRef = useRef(null);
  const userMenuTriggerRef = useRef(null);
  const shopTriggerRef = useRef(null);
  const restorePrefsFocus = useRef(false);
  const navRef = useRef(null);

  // Publish the navbar's real rendered height as --td-navbar-h.
  // The shell's top padding used to be hard-coded (142px on phones, 132px on
  // tablets) while the navbar itself grows by the device safe-area inset and
  // wraps the search field to a second row. On a notched iPhone the page title
  // ended up underneath the navbar. Measuring is the only value that stays
  // correct across iPhone SE → iPad, portrait/landscape, and large text.
  useEffect(() => {
    const el = navRef.current;
    if (!el) return undefined;
    const apply = () => {
      // ceil, never round: sub-pixel layout must not leave the page 1-2px
      // short and let the navbar's bottom border sit on the first heading.
      const height = Math.ceil(el.getBoundingClientRect().height);
      if (height > 0) {
        document.documentElement.style.setProperty('--td-navbar-h', `${height}px`);
      }
    };
    apply();
    window.addEventListener('resize', apply);
    window.addEventListener('orientationchange', apply);

    let observer = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(apply);
      // border-box is required: the navbar grows by its safe-area padding
      // without its content box changing, and the default content-box
      // observation never fires for a padding-only change.
      observer.observe(el, { box: 'border-box' });
    }

    return () => {
      window.removeEventListener('resize', apply);
      window.removeEventListener('orientationchange', apply);
      if (observer) observer.disconnect();
    };
  }, []);

  // Track scroll for glass effect
  useEffect(() => {
    const handleScroll = () => {
      setScrolled(window.scrollY > 10);
    };
    window.addEventListener('scroll', handleScroll);
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  // Fetch unread notifications count
  useEffect(() => {
    if (user) {
      const fetchUnread = async () => {
        try {
          const res = await api.get('/notifications?limit=1&unread=true');
          // The list reports two numbers: X-Total-Count is the paged total of
          // the filtered list (so a client can page it) and X-Unread-Count is
          // the badge. Reading the paging total showed every notification the
          // filter matched as "unread". Older servers only sent the total.
          const unreadHeader = res.headers && (res.headers['x-unread-count']
            || res.headers['x-total-count']);
          if (unreadHeader) {
            // Non-numeric header values parse to NaN and would render a
            // "NaN" badge — fall back to 0.
            setUnreadNotifications(parseInt(unreadHeader, 10) || 0);
          } else if (res.data && res.data.unreadCount) {
            setUnreadNotifications(Number(res.data.unreadCount) || 0);
          }
        } catch (e) {
          // Silently fail
        }
      };
      fetchUnread();
    }
  }, [user]);

  // Fetch the launch-market list for the country selector. On failure the
  // static fallback (plus the detected country) still renders the selector.
  useEffect(() => {
    let mounted = true;
    api.get('/marketplace/countries')
      .then((res) => {
        if (mounted && Array.isArray(res.data) && res.data.length) setCountriesList(res.data);
      })
      .catch(() => { /* fallback list is used */ });
    return () => { mounted = false; };
  }, []);

  const countryOptions = (() => {
    const base = countriesList.length ? countriesList : FALLBACK_COUNTRIES;
    const list = base.filter((c) => c && c.code);
    if (country && !list.some((c) => c.code === country)) {
      return [{ code: country, name: country, currency: getCurrencyByCountry(country), flag: '🏳️' }, ...list];
    }
    return list;
  })();

  // Debounced search autocomplete
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }

    const handler = setTimeout(async () => {
      const trimmed = searchQuery.trim();
      if (trimmed.length >= 2) {
        try {
          const res = await api.get(`/listings/search?q=${encodeURIComponent(trimmed)}&limit=5`);
          setSearchSuggestions(res.data.listings || []);
          setShowSuggestions(true);
        } catch (e) {
          setSearchSuggestions([]);
        }
      } else {
        setSearchSuggestions([]);
        setShowSuggestions(false);
      }
    }, 300);

    return () => clearTimeout(handler);
  }, [searchQuery]);

  // Close suggestions on outside click
  useEffect(() => {
    const handleClick = (e) => {
      if (searchRef.current && !searchRef.current.contains(e.target)) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  // Close the preferences panel on outside click or Escape (popover contract)
  useEffect(() => {
    const handleClick = (e) => {
      if (prefsRef.current && !prefsRef.current.contains(e.target)) {
        setPrefsOpen(false);
      }
    };
    const handleKey = (e) => {
      if (e.key === 'Escape') {
        restorePrefsFocus.current = true;
        setPrefsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, []);

  // The preferences panel is a popover, not a modal (no aria-modal, no focus
  // trap), but opening it must still move focus in so its name is announced
  // and Tab continues from its first control rather than through the page
  // behind it. Closing with Escape or the close button hands focus back to
  // the trigger that opened it; a click outside leaves focus where the buyer
  // clicked.
  useEffect(() => {
    if (!prefsOpen) return undefined;
    const trigger = prefsTriggerRef.current;
    prefsPanelRef.current?.focus();
    return () => {
      if (restorePrefsFocus.current) {
        restorePrefsFocus.current = false;
        trigger?.focus();
      }
    };
  }, [prefsOpen]);

  const handleSearch = (e) => {
    e.preventDefault();
    if (searchQuery.trim()) {
      navigate(`/search?q=${encodeURIComponent(searchQuery.trim())}`);
      setSearchQuery('');
      setShowSuggestions(false);
    }
  };

  const handleLogout = () => {
    logout();
    navigate('/');
    setDropdownOpen(false);
    // Logging out from the phone drawer used to leave the sheet open over the
    // signed-out home page.
    setMenuOpen(false);
  };

  const closeAllMenus = () => {
    setMenuOpen(false);
    setDropdownOpen(false);
    setShopOpen(false);
    setPrefsOpen(false);
  };

  // The drawer covers the screen, so it owes an overlay's contract: the page
  // behind it must not scroll, Escape must close it, and focus must come back
  // to the button that opened it (otherwise a keyboard user is stranded at
  // the top of the document). A body flag also stands the floating tab bar
  // down, since it would sit on top of the drawer's last rows.
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    document.body.classList.toggle('nav-drawer-open', menuOpen);
    if (!menuOpen) return () => document.body.classList.remove('nav-drawer-open');

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKey = (event) => {
      if (event.key !== 'Escape') return;
      setMenuOpen(false);
      menuToggleRef.current?.focus();
    };
    document.addEventListener('keydown', handleKey);

    return () => {
      document.removeEventListener('keydown', handleKey);
      document.body.style.overflow = previousOverflow;
      document.body.classList.remove('nav-drawer-open');
    };
  }, [menuOpen]);

  // Menus are popovers too: Escape dismisses the account menu and the Shop
  // mega-menu and hands focus back to the trigger that opened them. Without
  // this the only way out was a mouse click somewhere else on the page.
  useEffect(() => {
    if (!dropdownOpen && !shopOpen) return undefined;
    const handleKey = (event) => {
      if (event.key !== 'Escape') return;
      if (dropdownOpen) {
        setDropdownOpen(false);
        userMenuTriggerRef.current?.focus();
      }
      if (shopOpen) {
        setShopOpen(false);
        shopTriggerRef.current?.focus();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [dropdownOpen, shopOpen]);

  // One list of account destinations feeds both the desktop dropdown and the
  // phone drawer, so the two can never drift apart.
  const accountLinks = user ? [
    { to: `/profile/${user.id || user._id}`, label: 'My Profile', icon: FaUser },
    { to: `/closet/${user.id || user._id}`, label: 'My Closet', icon: FaTshirt },
    { to: '/seller-dashboard', label: 'Seller Dashboard', icon: FaStore },
    // Onboarding / documents / trust window in one place, one tap away.
    { to: '/seller/status', label: 'Seller Status', icon: FaClipboardCheck },
    { to: '/offers', label: 'Offers', icon: FaExchangeAlt },
    { to: '/transactions', label: 'Transactions', icon: FaShieldAlt },
    { to: '/auctions', label: 'Auctions', icon: FaGavel },
    { to: '/returns', label: 'Returns', icon: FaUndo },
    { to: '/referrals', label: 'Referrals', icon: FaUserPlus },
    { to: '/seller-badges', label: 'Seller Badges', icon: FaAward },
    { to: '/price-suggestion', label: 'Price Suggestion', icon: FaTag },
    { to: '/fraud-protection', label: 'Fraud Protection', icon: FaShieldAlt },
    { to: '/wishlist', label: 'Wishlist', icon: FaHeart },
    { to: '/reviews', label: 'Reviews', icon: FaStar },
    { to: '/settings', label: 'Settings', icon: FaCog },
    ...(user.role === 'admin' || user.role === 'moderator'
      ? [{ to: '/admin', label: 'Admin', icon: FaShieldAlt }]
      : []),
  ] : [];

  // Check if a route is active
  const isActive = (path) => {
    if (path === '/') return location.pathname === '/';
    return location.pathname.startsWith(path);
  };

  return (
    <nav className={`navbar ${scrolled ? 'scrolled' : ''}`} ref={navRef}>
      <div className="navbar-container">
        {/* Logo */}
        <Link to="/" className="navbar-logo" onClick={closeAllMenus}>
          <span className="td-logo-mark">
            <svg viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg">
              <circle cx="16" cy="16" r="16" fill="url(#logo-gradient)" />
              <path d="M10 22V12l6-4 6 4v10H10z" fill="white" opacity="0.95" />
              <path d="M12 18h8v4h-8z" fill="white" />
              <defs>
                <linearGradient id="logo-gradient" x1="0" y1="0" x2="32" y2="32">
                  <stop stopColor="#6C3BFF" />
                  <stop offset="0.55" stopColor="#8B5CFF" />
                  <stop offset="1" stopColor="#FF6BC1" />
                </linearGradient>
              </defs>
            </svg>
          </span>
          <span className="logo-text">TrendDrop</span>
        </Link>

        {/* Search */}
        <form className="search-form" onSubmit={handleSearch} ref={searchRef}>
          <FaSearch className="search-icon" />
          <input
            type="text"
            placeholder={`${language === 'ar' ? 'ابحث عن العلامات التجارية...' : 'Search brands, items...'}`}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onFocus={() => searchSuggestions.length > 0 && setShowSuggestions(true)}
            className="search-input"
            aria-label="Search"
          />
          
          {/* Search Suggestions */}
          {showSuggestions && searchSuggestions.length > 0 && (
            <div className="search-suggestions" aria-label="Search suggestions">
              {searchSuggestions.map((item) => (
                <button
                  key={item._id}
                  type="button"
                  className="search-suggestion-item"
                  onClick={() => {
                    navigate(`/listing/${item._id}`);
                    setSearchQuery('');
                    setShowSuggestions(false);
                  }}
                >
                  {item.images?.[0] && (
                    <img src={item.images[0]} alt="" className="search-suggestion-img" />
                  )}
                  <div className="search-suggestion-info">
                    <span className="search-suggestion-title">{item.title}</span>
                    <span className="search-suggestion-price">
                      {formatPrice(item.price, item.currency || 'USD')}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </form>

        {/* Desktop Menu */}
        <div className={`navbar-menu ${menuOpen ? 'active' : ''}`}>
          {/* Drawer top bar. On a short (landscape) phone the sheet goes
              full-screen over the header, so it needs its own close control. */}
          <div className="drawer-topbar">
            <span className="drawer-title">Menu</span>
            <button
              type="button"
              className="drawer-close"
              onClick={() => setMenuOpen(false)}
              aria-label="Close menu"
            >
              <FaTimes />
            </button>
          </div>
          <Link 
            to="/feed" 
            className={`nav-link ${isActive('/feed') ? 'active' : ''}`}
            onClick={() => setMenuOpen(false)}
          >
            Feed
          </Link>
          <Link 
            to="/search" 
            className={`nav-link ${isActive('/search') ? 'active' : ''}`}
            onClick={() => setMenuOpen(false)}
          >
            Browse
          </Link>
          {/* Shop — category mega-menu (the catalog is the product; it must be
              reachable in one click from anywhere, not only via the search box) */}
          <div className="nav-dropdown">
            <button
              ref={shopTriggerRef}
              className="nav-dropdown-trigger"
              onClick={() => setShopOpen(!shopOpen)}
              aria-label="Shop categories"
              aria-haspopup="menu"
              aria-expanded={shopOpen}
            >
              Shop
            </button>

            {shopOpen && (
              <div className="nav-mega-menu" role="menu">
                <div className="dropdown-header">Shop by category</div>
                <div className="nav-mega-grid">
                  {[
                    { name: 'Women', icon: <FaFemale /> },
                    { name: 'Men', icon: <FaMale /> },
                    { name: 'Kids', icon: <FaChild /> },
                    { name: 'Electronics', icon: <FaMobileAlt /> },
                    { name: 'Home', icon: <FaCouch /> },
                    { name: 'Beauty', icon: <FaSpa /> },
                    { name: 'Accessories', icon: <FaShoppingBag /> },
                    { name: 'Clothing', icon: <FaTshirt /> },
                  ].map((cat) => (
                    <Link
                      key={cat.name}
                      to={`/search?category=${cat.name}`}
                      className="nav-mega-item"
                      role="menuitem"
                      onClick={() => { setShopOpen(false); setMenuOpen(false); }}
                    >
                      <span aria-hidden="true">{cat.icon}</span>
                      {cat.name}
                    </Link>
                  ))}
                </div>
                <Link to="/search" className="nav-mega-all" role="menuitem" onClick={() => { setShopOpen(false); setMenuOpen(false); }}>
                  Browse everything →
                </Link>
              </div>
            )}
          </div>

          <Link 
            to="/sell" 
            className="nav-link sell-link"
            onClick={() => setMenuOpen(false)}
          >
            <FaPlusCircle size={14} /> Sell
          </Link>

          {/* Theme has lived only behind the "US · USD" pill. On a phone that
              is easy to miss, so the hamburger menu carries its own row. */}
          <button
            type="button"
            className="nav-link mobile-menu-theme"
            onClick={toggleTheme}
            aria-pressed={theme === 'dark'}
          >
            {theme === 'dark' ? <FaSun size={14} /> : <FaMoon size={14} />}
            {theme === 'dark' ? 'Light mode' : 'Dark mode'}
          </button>

          {user ? (
            <>
              {/* Notification Bell */}
              {/* The badge count is visible text inside the link, so it must be
                  part of the accessible name (WCAG 2.5.3). */}
              <Link to="/notifications" className="nav-icon-link" title="Notifications" aria-label={unreadNotifications > 0 ? `Notifications, ${unreadNotifications} unread` : 'Notifications'} onClick={() => setMenuOpen(false)}>
                <FaBell />
                {unreadNotifications > 0 && (
                  <span className="nav-icon-badge">
                    {unreadNotifications > 99 ? '99+' : unreadNotifications}
                  </span>
                )}
              </Link>

              {/* Wishlist */}
              <Link to="/wishlist" className="nav-icon-link" title="Wishlist" aria-label="Wishlist" onClick={() => setMenuOpen(false)}>
                <FaHeart />
              </Link>

              {/* Messages */}
              <Link to="/messages" className="nav-icon-link" title="Messages" aria-label="Messages" onClick={() => setMenuOpen(false)}>
                <FaEnvelope />
              </Link>

              {/* Cart */}
              <Link to="/cart" className="nav-icon-link" title="Cart" aria-label={cartCount > 0 ? `Cart, ${cartCount} ${cartCount === 1 ? 'item' : 'items'}` : 'Cart'} onClick={() => setMenuOpen(false)}>
                <FaShoppingBag />
                {cartCount > 0 && (
                  <span className="nav-icon-badge">{cartCount}</span>
                )}
              </Link>

              {/* Profile Dropdown */}
              <div className="nav-dropdown user-menu" ref={dropdownRef}>
                {/* The visible first name must be part of the accessible name
                    (WCAG 2.5.3 Label in Name), so voice control can say it. */}
                <button
                  ref={userMenuTriggerRef}
                  className="nav-dropdown-trigger user-menu-trigger"
                  onClick={() => setDropdownOpen(!dropdownOpen)}
                  aria-label={`Profile menu, ${user.name?.split(' ')[0] || 'account'}`}
                  aria-haspopup="menu"
                  aria-expanded={dropdownOpen}
                >
                  <img
                    src={user.avatar || `https://ui-avatars.com/api/?name=${encodeURIComponent(user.name || 'U')}&background=6C3BFF&color=fff&size=68`}
                    alt={user.name}
                    className="nav-avatar"
                  />
                  <span className="nav-username">{user.name?.split(' ')[0]}</span>
                </button>
                
                {dropdownOpen && (
                  <div className="nav-dropdown-menu">
                    {accountLinks.map(({ to, label, icon: Icon }) => (
                      <Link
                        key={label}
                        to={to}
                        className="dropdown-item"
                        onClick={() => { setDropdownOpen(false); setMenuOpen(false); }}
                      >
                        <Icon size={14} /> {label}
                      </Link>
                    ))}
                    <button className="dropdown-item logout-btn" onClick={handleLogout}>
                      <FaSignOutAlt size={14} /> Logout
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="auth-links">
              <Link to="/login" className="nav-link" onClick={() => setMenuOpen(false)}>
                Login
              </Link>
              <Link to="/register" className="nav-link register-btn" onClick={() => setMenuOpen(false)}>
                Join
              </Link>
            </div>
          )}

          {/* Phone drawer. At <=768px the desktop profile dropdown is hidden
              (it opened clipped inside this short scroll sheet), so every
              account area is a full-width labelled row here instead. */}
          {user && (
            <div className="navbar-mobile-account">
              <span className="mobile-drawer-heading">Account</span>
              {accountLinks.map(({ to, label, icon: Icon }) => (
                <Link key={label} to={to} className="dropdown-item" onClick={() => setMenuOpen(false)}>
                  <Icon size={16} /> {label}
                </Link>
              ))}
              <button type="button" className="dropdown-item logout-btn" onClick={handleLogout}>
                <FaSignOutAlt size={16} /> Logout
              </button>
            </div>
          )}
        </div>

        {/* Right-side global controls — one consolidated preferences popover
            (country + currency + language + theme) instead of four competing
            utility buttons next to the account menu (UI/UX audit item 5). */}
        <div className="navbar-global-controls">
          <div className="nav-dropdown" ref={prefsRef}>
            <button
              ref={prefsTriggerRef}
              className="nav-icon-link global-btn prefs-trigger"
              onClick={() => setPrefsOpen(!prefsOpen)}
              title="Region, currency & language"
              aria-label={`Region & language preferences: ${country || '—'} ${currency || 'USD'}`}
              aria-haspopup="dialog"
              aria-expanded={prefsOpen}
            >
              <FaGlobe size={14} />
              <span className="prefs-codes">{country || '—'} · {currency || 'USD'}</span>
            </button>

            {prefsOpen && (
              <div
                className="nav-dropdown-menu prefs-panel"
                role="dialog"
                aria-label="Region & preferences"
                ref={prefsPanelRef}
                tabIndex={-1}
              >
                <div className="prefs-header">
                  <span className="dropdown-header">Region & preferences</span>
                  <button
                    className="prefs-close"
                    onClick={() => {
                      restorePrefsFocus.current = true;
                      setPrefsOpen(false);
                    }}
                    aria-label="Close preferences"
                  >
                    <FaTimes size={12} />
                  </button>
                </div>

                <button
                  className="prefs-theme-row"
                  onClick={toggleTheme}
                  title={theme === 'dark' ? 'Light mode' : 'Dark mode'}
                  aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
                >
                  {theme === 'dark' ? <FaSun size={14} /> : <FaMoon size={14} />}
                  <span>{theme === 'dark' ? 'Light mode' : 'Dark mode'}</span>
                </button>

                <label className="prefs-field">
                  <span className="prefs-label">Country</span>
                  <select
                    className="prefs-select"
                    aria-label="Select country"
                    value={country || ''}
                    onChange={(e) => {
                      const code = e.target.value;
                      changeCountry(code);
                      const opt = countryOptions.find((c) => c.code === code);
                      if (opt && opt.currency) changeCurrency(opt.currency);
                    }}
                  >
                    {!country && <option value="">—</option>}
                    {countryOptions.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.flag} {c.name} ({c.code})
                      </option>
                    ))}
                  </select>
                </label>

                <label className="prefs-field">
                  <span className="prefs-label">Currency</span>
                  <select
                    className="prefs-select"
                    aria-label="Select currency"
                    value={currency || 'USD'}
                    onChange={(e) => changeCurrency(e.target.value)}
                  >
                    {currencyOptions(currency).map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.symbol} {c.code} — {c.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="prefs-field">
                  <span className="prefs-label">Language</span>
                  <select
                    className="prefs-select"
                    aria-label="Select language"
                    value={language || 'en'}
                    onChange={(e) => changeLanguage(e.target.value)}
                  >
                    {languages.map((l) => (
                      <option key={l.code} value={l.code}>
                        {l.flag} {l.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </div>

          {/* Menu Toggle (mobile) */}
          <button 
            ref={menuToggleRef}
            className="menu-toggle" 
            onClick={() => setMenuOpen(!menuOpen)}
            aria-label="Toggle menu"
            aria-expanded={menuOpen}
          >
            {menuOpen ? <FaTimes /> : <FaBars />}
          </button>
        </div>
      </div>
    </nav>
  );
};

export default Navbar;
