import React, { useState, useEffect, useRef } from 'react';
import { useParams, Link } from 'react-router-dom';
import api from '../services/api';
import ListingCard from '../components/ListingCard';
import Pagination from '../components/Pagination';
import { FaStore, FaFilter, FaTshirt } from 'react-icons/fa';
import { toast } from 'react-toastify';

const Closet = () => {
  const { id } = useParams();
  const [listings, setListings] = useState([]);
  const [loading, setLoading] = useState(true);
  // A failed fetch rendered the "empty closet" state: the seller looked like
  // they had removed every item, with no way to retry.
  const [error, setError] = useState(false);
  const [sort, setSort] = useState('newest');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);

  // Paging belongs to one seller's closet. Routing straight from page 3 of one
  // closet to another seller asked for THEIR page 3, which is often empty even
  // though the header showed items. Reset to page 1 when the closet changes.
  const [loadedClosetId, setLoadedClosetId] = useState(id);
  if (loadedClosetId !== id) {
    setLoadedClosetId(id);
    setPage(1);
    // The previous seller's item count stayed in the heading while the new
    // closet was still loading.
    setTotal(0);
    setTotalPages(1);
    setListings([]);
  }

  useEffect(() => { fetchCloset(); }, [id, sort, page]); // eslint-disable-line

  // Sequence guard: rapid sort/page changes fire overlapping requests; a slow
  // stale response must not overwrite fresher data.
  const fetchSeqRef = useRef(0);
  const fetchCloset = async () => {
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    setError(false);
    try {
      const res = await api.get(`/users/${id}/closet?sort=${sort}&page=${page}&limit=20`);
      if (seq !== fetchSeqRef.current) return; // superseded by a newer request
      const pages = Math.max(1, Number(res.data.totalPages) || 1);
      const nextListings = Array.isArray(res.data.listings) ? res.data.listings : [];
      // Items can disappear while the shopper sits on a late page; asking for
      // page 3 of a two-page closet showed "no items" for a populated shop.
      if (nextListings.length === 0 && page > pages) {
        setTotalPages(pages);
        setPage(pages);
        return;
      }
      setListings(nextListings);
      setTotalPages(pages);
      setTotal(res.data.total || nextListings.length || 0);
    } catch (error) {
      if (seq === fetchSeqRef.current) {
        console.error(error);
        toast.error('Could not load this closet');
        setError(true);
      }
    }
    if (seq === fetchSeqRef.current) setLoading(false);
  };

  return (
    <div className="page-container">
      <div className="closet-header" style={{ animation: 'fadeInUp 0.3s ease-out' }}>
        <h1 className="page-title" style={{ marginBottom: 0, display: 'flex', alignItems: 'center', gap: 12 }}>
          <FaStore /> Closet {total > 0 && <span style={{ fontSize: 16, color: 'var(--td-text-tertiary)', fontWeight: 400 }}>({total} items)</span>}
        </h1>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <FaFilter size={14} color="var(--td-text-tertiary)" />
          <select value={sort} aria-label="Sort listings" onChange={(e) => { setSort(e.target.value); setPage(1); }} className="form-input" style={{ width: 'auto', padding: '8px 32px 8px 12px' }}>
            <option value="newest">Newest</option>
            <option value="price_low">Price: Low to High</option>
            <option value="price_high">Price: High to Low</option>
            <option value="popular">Most Popular</option>
          </select>
        </div>
      </div>

      {loading ? (
        <div className="listings-grid">
          {[...Array(8)].map((_, i) => (
            <div key={i} className="skeleton skeleton-card">
              <div className="skeleton skeleton-image" />
              <div style={{ padding: 'var(--td-space-md)' }}><div className="skeleton skeleton-text-lg" /><div className="skeleton skeleton-text" style={{ width: '40%' }} /></div>
            </div>
          ))}
        </div>
      ) : error ? (
        <div className="empty-state" role="alert">
          <h2>Could not load this closet</h2>
          <p>Check your connection and try again.</p>
          <button type="button" className="btn btn-primary" onClick={() => fetchCloset()}>Try again</button>
        </div>
      ) : listings.length === 0 ? (
        <div className="empty-state" style={{ animation: 'fadeInUp 0.4s ease-out' }}>
          <div className="empty-state-icon"><FaTshirt aria-hidden="true" /></div>
          <h2>No items in this closet yet</h2>
          <p>This closet is waiting to be filled with amazing finds.</p>
          <Link to="/sell" className="btn btn-primary">Start Selling</Link>
        </div>
      ) : (
        <>
          <div className="listings-grid">
            {listings.map((listing, i) => (
              <div key={listing._id} style={{ animation: `fadeInUp 0.3s ease-out ${i * 0.03}s both` }}>
                <ListingCard listing={listing} />
              </div>
            ))}
          </div>
          <Pagination currentPage={page} totalPages={totalPages} onPageChange={(p) => { setPage(p); window.scrollTo(0, 0); }} />
        </>
      )}
    </div>
  );
};

export default Closet;