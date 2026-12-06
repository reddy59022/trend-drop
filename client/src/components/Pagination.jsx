import React from 'react';
import { FaChevronLeft, FaChevronRight } from 'react-icons/fa';

const Pagination = ({ currentPage, totalPages, onPageChange }) => {
  const rawCount = Number(totalPages);
  // A page count is a ceiling, not a promise of an integer: an endpoint that
  // reported total/limit (2.4 pages) made the whole control disappear and left
  // every page after the first unreachable.
  const pageCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.ceil(rawCount) : 0;
  const rawPage = Number(currentPage);
  const requestedPage = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 0;

  // API responses can be partial while a search is loading or when a legacy
  // endpoint omits pagination metadata. Never render controls with an
  // "undefined" page; wait until the contract is complete instead.
  if (pageCount <= 1 || requestedPage < 1) {
    return null;
  }

  // A stale page (e.g. page 9 after a filter shrank the result set to 5 pages)
  // used to leave no aria-current at all and a next button pointing past the
  // end. Clamp onto the last real page.
  const activePage = Math.min(requestedPage, pageCount);

  const getPageNumbers = () => {
    const pages = [];
    const maxVisible = 5;

    if (pageCount <= maxVisible) {
      for (let i = 1; i <= pageCount; i++) pages.push(i);
    } else {
      pages.push(1);
      if (activePage > 3) pages.push('...');
      
      const start = Math.max(2, activePage - 1);
      const end = Math.min(pageCount - 1, activePage + 1);
      
      for (let i = start; i <= end; i++) pages.push(i);
      
      if (activePage < pageCount - 2) pages.push('...');
      pages.push(pageCount);
    }
    return pages;
  };

  return (
    <nav className="pagination" aria-label="Pagination">
      <button
        className="btn btn-sm btn-outline"
        onClick={() => onPageChange(activePage - 1)}
        disabled={activePage <= 1}
        aria-label="Previous page"
      >
        <FaChevronLeft size={12} />
      </button>

      {getPageNumbers().map((page, i) => (
        page === '...' ? (
          <span key={`ellipsis-${i}`} style={{ color: 'var(--td-text-tertiary)', padding: '0 4px' }}>...</span>
        ) : (
          <button
            key={page}
            className={`btn btn-sm ${page === activePage ? 'btn-primary' : 'btn-ghost'}`}
            // aria-current already marks the page on screen; re-firing the
            // callback for it re-runs the fetch and resets scroll.
            onClick={() => { if (page !== activePage) onPageChange(page); }}
            style={{
              minWidth: 36,
              fontWeight: page === activePage ? 700 : 500,
            }}
            aria-label={`Page ${page}`}
            aria-current={page === activePage ? 'page' : undefined}
          >
            {page}
          </button>
        )
      ))}

      <button
        className="btn btn-sm btn-outline"
        onClick={() => onPageChange(activePage + 1)}
        disabled={activePage >= pageCount}
        aria-label="Next page"
      >
        <FaChevronRight size={12} />
      </button>
    </nav>
  );
};

export default Pagination;