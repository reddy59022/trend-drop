import React, { useState, useEffect, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { FaFilter, FaTimes, FaSlidersH, FaSave, FaTag, FaSearch } from 'react-icons/fa';
import api, { getSearchBrands, getSearchColors, getSearchSizes, saveSearchFilter } from '../services/api';
import ListingCard from '../components/ListingCard';
import Pagination from '../components/Pagination';
import { toast } from 'react-toastify';
import { countryName, isMarketEmpty, getPreferredCurrency } from '../utils/helpers';

const Search = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [listings, setListings] = useState([]);
  const [loading, setLoading] = useState(true);
  // A failed search used to render "No items found", which reads as a real
  // result set (and hides an outage behind an empty page).
  const [error, setError] = useState(false);
  const [pagination, setPagination] = useState(null);
  // The URL owns the page. A shared or bookmarked /search?page=2 has to show
  // page two, and paging has to leave history so Back returns to the last page.
  const pageFromUrl = parseInt(searchParams.get('page'), 10);
  const page = Number.isInteger(pageFromUrl) && pageFromUrl > 0 ? pageFromUrl : 1;
  const [showFilters, setShowFilters] = useState(false);
  // An inverted range can never match anything. Sending it produced an empty
  // page that read as a real result set; it is a client-side mistake.
  const [priceError, setPriceError] = useState('');

  const [filters, setFilters] = useState({
    category: searchParams.get('category') || '',
    brand: searchParams.get('brand') || '',
    size: searchParams.get('size') || '',
    condition: searchParams.get('condition') || '',
    // Colour was settable only through the sidebar, so a shared
    // /search?color=Red link silently showed every colour.
    color: searchParams.get('color') || '',
    minPrice: searchParams.get('minPrice') || '',
    maxPrice: searchParams.get('maxPrice') || '',
    sort: searchParams.get('sort') || 'newest',
  });

  const [brandSuggestions, setBrandSuggestions] = useState([]);
  // Categories that actually have stock, used to recover from an empty result.
  const [popularCategories, setPopularCategories] = useState([]);
  // The same aggregate tells us whether this shopper's market has any stock at
  // all — an empty market is not a failed filter and must not read like one.
  const [marketStats, setMarketStats] = useState(null);
  const [colorSuggestions, setColorSuggestions] = useState([]);
  const [sizeSuggestions, setSizeSuggestions] = useState([]);
  const [showBrandDropdown, setShowBrandDropdown] = useState(false);
  // The "save this search" panel is toggled but never read to render itself,
  // so only the setter is bound.
  const [, setShowSaveSearch] = useState(false);

  const query = searchParams.get('q') || '';

  useEffect(() => { fetchListings(); }, [query, filters, page]); // eslint-disable-line

  // Category counts come from the same public aggregate the landing page uses,
  // so an empty search can point at browsable shelves instead of guessing.
  useEffect(() => {
    let active = true;
    api.get('/listings/marketplace-stats')
      .then((res) => {
        if (!active) return;
        setMarketStats(res.data || null);
        setPopularCategories((res.data?.categories || []).filter((c) => c.count > 0).slice(0, 4));
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  // Load autocomplete suggestions
  useEffect(() => {
    const loadSuggestions = async () => {
      try {
        const brandsRes = await getSearchBrands();
        setBrandSuggestions(brandsRes.data?.slice(0, 20) || []);
        
        if (filters.category) {
          const colorsRes = await getSearchColors(filters.category);
          setColorSuggestions(colorsRes.data?.slice(0, 15) || []);
          
          const sizesRes = await getSearchSizes(filters.category);
          setSizeSuggestions(sizesRes.data?.slice(0, 20).map(s => s.size) || []);
        } else {
          // Suggestions are scoped to the chosen category. Clearing it used to
          // leave the previous category's colours and sizes on screen, and
          // picking one filtered by a facet that no longer applies.
          setColorSuggestions([]);
          setSizeSuggestions([]);
        }
      } catch (error) {
        console.error('Error loading suggestions:', error);
      }
    };
    loadSuggestions();
  }, [filters.category]); // eslint-disable-line

  // Sequence guard: rapid filter/page/query changes fire overlapping requests;
  // a slow stale response must not overwrite fresher results.
  const fetchSeqRef = useRef(0);
  const fetchListings = async () => {
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    setError(false);
    const min = filters.minPrice === '' || filters.minPrice == null ? null : Number(filters.minPrice);
    const max = filters.maxPrice === '' || filters.maxPrice == null ? null : Number(filters.maxPrice);
    if (min !== null && max !== null && Number.isFinite(min) && Number.isFinite(max) && min > max) {
      setPriceError('The minimum price cannot be higher than the maximum price');
      setListings([]);
      setPagination(null);
      setLoading(false);
      return;
    }
    setPriceError('');
    try {
      const params = new URLSearchParams();
      if (query) params.set('search', query);
      Object.entries(filters).forEach(([key, value]) => { if (value) params.set(key, value); });
      // Price bounds are typed in the shopper's display currency; the server
      // converts them per listing currency. Without this the bounds were
      // compared against raw numbers in whatever currency each seller listed in.
      if (filters.minPrice || filters.maxPrice) params.set('priceCurrency', getPreferredCurrency());
      params.set('page', page);
      params.set('limit', 20);
      const res = await api.get(`/listings?${params.toString()}`);
      if (seq !== fetchSeqRef.current) return; // superseded by a newer request
      // A malformed body (listings as an object) used to reach `.map` and
      // crash the grid; treat it as no results.
      const nextListings = Array.isArray(res.data.listings)
        ? res.data.listings
        : (Array.isArray(res.data.docs) ? res.data.docs : []);
      const nextPagination = res.data.pagination
        || { total: res.data.total, totalPages: res.data.totalPages, currentPage: Number(page) };
      // Results can shrink while the shopper sits on a late page (or a stale
      // bookmark points past the end). The empty page used to render "No items
      // found" with no pager, stranding them; load the last real page instead.
      const lastPage = Number(nextPagination?.totalPages);
      if (nextListings.length === 0 && Number.isFinite(lastPage) && lastPage >= 1 && Number(page) > lastPage) {
        setPagination(nextPagination);
        syncUrl(lastPage, filters, true);
        return;
      }
      setListings(nextListings);
      setPagination(nextPagination);
    } catch (error) {
      if (seq === fetchSeqRef.current) {
        console.error(error);
        toast.error('Could not load results');
        setError(true);
      }
    }
    if (seq === fetchSeqRef.current) setLoading(false);
  };

  // Keep the address bar in step with what is on screen, so filters and pages
  // can be shared and the Back button behaves. Page moves push history; filter
  // edits replace the current entry instead of flooding it.
  const syncUrl = (nextPage, nextFilters = filters, replace = true) => {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    Object.entries(nextFilters).forEach(([key, value]) => {
      if (!value || (key === 'sort' && value === 'newest')) return;
      params.set(key, value);
    });
    if (nextPage > 1) params.set('page', String(nextPage));
    const search = params.toString();
    navigate(search ? `/search?${search}` : '/search', { replace });
  };

  const handleFilterChange = (key, value) => {
    const next = { ...filters, [key]: value };
    setFilters(next);
    syncUrl(1, next);
  };
  const handlePageChange = (newPage) => { syncUrl(newPage, filters, false); window.scrollTo(0, 0); };
  const clearFilters = () => {
    const cleared = { category: '', brand: '', size: '', condition: '', minPrice: '', maxPrice: '', sort: 'newest' };
    setFilters(cleared);
    syncUrl(1, cleared);
  };

  const categories = ['Women', 'Men', 'Kids', 'Electronics', 'Home', 'Beauty', 'Accessories'];
  const conditions = ['New with tags', 'New without tags', 'Good', 'Fair', 'Poor'];
  const sizes = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'One Size'];

  // Active filter chips
  const activeFilters = Object.entries(filters).filter(([k, v]) => v && k !== 'sort');

  // Save search functionality
  const savingSearchRef = useRef(false);
  const [savingSearch, setSavingSearch] = useState(false);
  const handleSaveSearch = async () => {
    // Two taps used to POST the same search twice.
    if (savingSearchRef.current) return;
    savingSearchRef.current = true;
    setSavingSearch(true);
    try {
      await saveSearchFilter({
        query,
        filters,
        name: `${filters.category || 'All'} Search`,
      });
      setShowSaveSearch(false);
      toast.success('Search saved! You can find it in Saved Searches.');
    } catch (error) {
      console.error('Error saving search:', error);
      toast.error('Could not save search');
    } finally {
      savingSearchRef.current = false;
      setSavingSearch(false);
    }
  };

  return (
    <div className="page-container">
      <div className="search-header" style={{ animation: 'fadeInUp 0.3s ease-out' }}>
        <h1>
          {query ? <span>Results for <strong>"{query}"</strong></span> : 'Browse All'}
          {pagination?.total > 0 && <span className="result-count"> · {pagination.total} items</span>}
        </h1>
        <p className="sr-only search-status" role="status">
          {loading ? 'Loading results' : `${pagination?.total ?? listings.length} items found`}
        </p>
        <div className="search-controls">
          <select value={filters.sort} aria-label="Sort results" onChange={(e) => handleFilterChange('sort', e.target.value)} className="form-input" style={{ width: 'auto', padding: '8px 32px 8px 12px' }}>
            <option value="newest">Newest</option>
            <option value="price_low">Price: Low to High</option>
            <option value="price_high">Price: High to Low</option>
            <option value="popular">Most Popular</option>
          </select>
          <button className="btn btn-outline btn-sm" onClick={() => setShowFilters(!showFilters)} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <FaSlidersH size={14} /> Filters {activeFilters.length > 0 && <span className="badge badge-primary" style={{ fontSize: 11 }}>{activeFilters.length}</span>}
          </button>
        </div>
      </div>

      {/* Active Filter Chips */}
      {activeFilters.length > 0 && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 'var(--td-space-md)', animation: 'fadeIn 0.2s ease-out' }}>
          {activeFilters.map(([key, value]) => (
            <button key={key} className="btn btn-sm btn-primary" onClick={() => handleFilterChange(key, '')} style={{ borderRadius: 'var(--td-radius-full)', fontSize: 12, padding: '4px 12px' }}>
              {value} <FaTimes size={10} style={{ marginLeft: 4 }} />
            </button>
          ))}
          <button className="btn btn-sm btn-ghost" onClick={clearFilters} style={{ fontSize: 12 }}>Clear All</button>
        </div>
      )}

      <div className="search-layout">
        {/* Filters Sidebar */}
        <div className={`filter-sidebar ${showFilters ? 'open' : ''}`}>
          <div className="filter-header">
            <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}><FaFilter size={14} /> Filters</h3>
            <button className="btn btn-sm btn-ghost" onClick={clearFilters}>Clear All</button>
          </div>

          <div className="filter-group">
            <h4>Category</h4>
            {categories.map(cat => (
              <label key={cat} className="filter-option" style={{ cursor: 'pointer' }}>
                <input type="radio" name="category" checked={filters.category === cat}
                  onChange={() => handleFilterChange('category', filters.category === cat ? '' : cat)} />
                {cat}
              </label>
            ))}
          </div>

          {/* Brand Autocomplete */}
          <div className="filter-group" style={{ position: 'relative' }}>
            <h4>Brand</h4>
            <div style={{ position: 'relative' }}>
              <input
                type="text"
                placeholder="Search brands..."
                aria-label="Brand"
                value={filters.brand}
                onChange={(e) => handleFilterChange('brand', e.target.value)}
                onFocus={() => setShowBrandDropdown(true)}
                onBlur={() => setTimeout(() => setShowBrandDropdown(false), 200)}
                className="form-input"
              />
              {showBrandDropdown && brandSuggestions.length > 0 && (
                <div className="glass-card" style={{
                  position: 'absolute',
                  top: '100%',
                  left: 0,
                  right: 0,
                  maxHeight: 200,
                  overflowY: 'auto',
                  zIndex: 10,
                  marginTop: 4,
                }}>
                  {brandSuggestions
                    .filter(b => b.brand?.toLowerCase().includes(filters.brand.toLowerCase()))
                    .slice(0, 10)
                    .map((b, i) => (
                      <button
                        key={i}
                        type="button"
                        onClick={() => {
                          handleFilterChange('brand', b.brand);
                          setShowBrandDropdown(false);
                        }}
                        aria-label={`Filter by ${b.brand}`}
                        style={{
                          display: 'block',
                          width: '100%',
                          minHeight: 32,
                          textAlign: 'left',
                          padding: '8px 12px',
                          cursor: 'pointer',
                          background: 'none',
                          border: 'none',
                          borderBottom: i < 9 ? '1px solid var(--td-border-light)' : 'none',
                          color: 'inherit',
                          font: 'inherit',
                        }}
                        className="hover-bg"
                      >
                        <FaTag size={11} style={{ marginRight: 6, color: 'var(--td-text-tertiary)' }} />
                        {b.brand}
                      </button>
                    ))}
                </div>
              )}
            </div>
          </div>

          {/* Color Filter with Suggestions */}
          <div className="filter-group">
            <h4>Color</h4>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {colorSuggestions.length > 0 ? (
                colorSuggestions.map((c, i) => (
                  <button
                    key={i}
                    onClick={() => handleFilterChange('color', c.color)}
                    className={`btn btn-sm ${filters.color === c.color ? 'btn-primary' : 'btn-outline'}`}
                    style={{ borderRadius: 'var(--td-radius-full)', padding: '4px 10px' }}
                  >
                    {c.color}
                  </button>
                ))
              ) : (
                <input
                  type="text"
                  placeholder="Enter color..."
                  aria-label="Color"
                  value={filters.color || ''}
                  onChange={(e) => handleFilterChange('color', e.target.value)}
                  className="form-input"
                  style={{ flex: 1, minWidth: 120 }}
                />
              )}
            </div>
          </div>

          {/* Size Filter with Dynamic Suggestions */}
          <div className="filter-group">
            <h4>Size</h4>
            <div className="size-options">
              {sizeSuggestions.length > 0 ? (
                sizeSuggestions.map(size => (
                  <button key={size} className={`size-btn ${filters.size === size ? 'active' : ''}`}
                    onClick={() => handleFilterChange('size', filters.size === size ? '' : size)}>
                    {size}
                  </button>
                ))
              ) : (
                sizes.map(size => (
                  <button key={size} className={`size-btn ${filters.size === size ? 'active' : ''}`}
                    onClick={() => handleFilterChange('size', filters.size === size ? '' : size)}>
                    {size}
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="filter-group">
            <h4>Condition</h4>
            {conditions.map(cond => (
              <label key={cond} className="filter-option" style={{ cursor: 'pointer' }}>
                <input type="radio" name="condition" checked={filters.condition === cond}
                  onChange={() => handleFilterChange('condition', filters.condition === cond ? '' : cond)} />
                {cond}
              </label>
            ))}
          </div>

          <div className="filter-group">
            <h4>Price Range</h4>
            <div className="price-range">
              <input type="number" placeholder="Min" aria-label="Minimum price" value={filters.minPrice}
                onChange={(e) => handleFilterChange('minPrice', e.target.value)} className="form-input" style={{ flex: 1 }} />
              <span style={{ color: 'var(--td-text-tertiary)' }}>—</span>
              <input type="number" placeholder="Max" aria-label="Maximum price" value={filters.maxPrice}
                onChange={(e) => handleFilterChange('maxPrice', e.target.value)} className="form-input" style={{ flex: 1 }} />
            </div>
            {priceError && (
              <p role="alert" className="form-hint" style={{ color: 'var(--td-error)', marginTop: 6 }}>{priceError}</p>
            )}
          </div>

          {/* Save Search Button */}
          <div className="filter-group">
            <button onClick={handleSaveSearch} disabled={savingSearch} className="btn btn-primary btn-block" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
              <FaSave size={14} /> {savingSearch ? 'Saving…' : 'Save This Search'}
            </button>
          </div>

          {/* Mobile close button */}
          <button className="btn btn-primary btn-block" onClick={() => setShowFilters(false)} style={{ marginTop: 'var(--td-space-md)' }}>
            <FaTimes size={14} /> Close Filters
          </button>
        </div>

        {/* Results */}
        <div className="search-results" aria-busy={loading}>
          {loading ? (
            <div className="listings-grid">
              {[...Array(8)].map((_, i) => (
                <div key={i} className="skeleton skeleton-card" style={{ animation: `fadeIn 0.3s ease-out ${i * 0.05}s` }}>
                  <div className="skeleton skeleton-image" />
                  <div style={{ padding: 'var(--td-space-md)' }}><div className="skeleton skeleton-text-lg" /><div className="skeleton skeleton-text" style={{ width: '40%' }} /></div>
                </div>
              ))}
            </div>
          ) : error ? (
            <div className="empty-state" role="alert" style={{ animation: 'fadeInUp 0.4s ease-out' }}>
              <h2>Could not load results</h2>
              <p>Check your connection and try again.</p>
              <button type="button" className="btn btn-primary" onClick={() => fetchListings()}>Try again</button>
            </div>
          ) : listings.length === 0 ? (
            <div className="empty-state" style={{ animation: 'fadeInUp 0.4s ease-out' }}>
              <div className="empty-state-icon"><FaSearch aria-hidden="true" /></div>
              <h2>{isMarketEmpty(marketStats)
                ? `${countryName(marketStats?.marketScope?.country)} has no listings yet`
                : 'No items found'}</h2>
              {isMarketEmpty(marketStats) ? (
                <p>
                  TrendDrop opens one market at a time. Use the region switcher in the header to shop another market.
                </p>
              ) : (
                <p>{query ? <>Nothing matches <strong>“{query}”</strong> right now.</> : 'No listings match these filters yet.'}</p>
              )}
              {!isMarketEmpty(marketStats) && activeFilters.length > 0 && (
                <button className="btn btn-primary" onClick={clearFilters}>Clear Filters</button>
              )}
              {!isMarketEmpty(marketStats) && popularCategories.length > 0 && (
                <>
                  <h3 style={{ marginTop: 'var(--td-space-lg)', fontSize: 15 }}>Try one of these instead</h3>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center', marginTop: 10 }}>
                    {popularCategories.map(cat => (
                      <button key={cat.name} type="button" className="btn btn-sm btn-outline"
                        onClick={() => handleFilterChange('category', cat.name)}>
                        {cat.name} <span className="result-count">· {cat.count}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
              {!isMarketEmpty(marketStats) && (
                <button type="button" className="btn btn-ghost btn-sm" style={{ marginTop: 'var(--td-space-md)' }}
                  onClick={clearFilters}>
                  Browse all listings
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="listings-grid">
                {listings.map((listing, i) => (
                  <div key={listing._id} style={{ animation: `fadeInUp 0.4s ease-out ${i * 0.03}s both` }}>
                    <ListingCard listing={listing} />
                  </div>
                ))}
              </div>
              {pagination && <Pagination currentPage={pagination.currentPage} totalPages={pagination.totalPages} onPageChange={handlePageChange} />}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default Search;
