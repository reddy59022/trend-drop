import React, { useEffect, useState } from 'react';
import { FaChevronLeft, FaChevronRight, FaExpand } from 'react-icons/fa';
import { defaultListingImage } from '../utils/helpers';

const ImageCarousel = ({ images = [] }) => {
  const [currentIndex, setCurrentIndex] = useState(0);
  const [loaded, setLoaded] = useState({});

  const goTo = (index) => {
    setCurrentIndex(index);
  };

  const goPrev = (e) => {
    e.stopPropagation();
    setCurrentIndex((prev) => (prev === 0 ? images.length - 1 : prev - 1));
  };

  const goNext = (e) => {
    e.stopPropagation();
    setCurrentIndex((prev) => (prev === images.length - 1 ? 0 : prev + 1));
  };

  const handleImageLoad = (index) => {
    setLoaded((prev) => ({ ...prev, [index]: true }));
  };

  // The detail page swaps listings without remounting this component, so an
  // index from the previous item's gallery survived into a shorter one: the
  // counter read "3 / 1" and the <img> got src=undefined. Clamp during render
  // (first paint after the prop changes) and keep the state in step.
  const imageCount = Array.isArray(images) ? images.length : 0;
  const safeIndex = imageCount > 0 ? Math.min(currentIndex, imageCount - 1) : 0;
  useEffect(() => {
    setCurrentIndex((prev) => (imageCount > 0 ? Math.min(prev, imageCount - 1) : 0));
  }, [imageCount]);

  if (!images || images.length === 0) {
    return (
      <div className="carousel">
        <div className="carousel-main" style={{ background: 'var(--td-surface-tertiary)' }}>
          <img src={defaultListingImage} alt="No visual" className="carousel-image" />
        </div>
      </div>
    );
  }

  return (
    <div className="carousel">
      {/* Main Image */}
      <div className="carousel-main">
        {!loaded[safeIndex] && (
          <div className="skeleton skeleton-image" style={{ position: 'absolute', inset: 0 }} />
        )}
        <img
          src={images[safeIndex]}
          alt={`Product image ${safeIndex + 1}`}
          className="carousel-image"
          style={{ opacity: loaded[safeIndex] ? 1 : 0 }}
          onLoad={() => handleImageLoad(safeIndex)}
          onError={(e) => {
            // A broken URL must not leave the skeleton up forever (onLoad
            // never fires on 404) — swap to the placeholder and reveal it.
            e.currentTarget.onerror = null;
            e.currentTarget.src = defaultListingImage;
            handleImageLoad(safeIndex);
          }}
        />

        {/* Image Counter */}
        <div style={{
          position: 'absolute',
          top: 12,
          right: 12,
          background: 'rgba(0,0,0,0.5)',
          backdropFilter: 'blur(4px)',
          color: '#fff',
          padding: '4px 10px',
          borderRadius: 'var(--td-radius-full)',
          fontSize: 12,
          fontWeight: 600,
          zIndex: 2,
        }}>
          {safeIndex + 1} / {images.length}
        </div>

        {/* Zoom Hint */}
        <div style={{
          position: 'absolute',
          bottom: 12,
          left: 12,
          background: 'rgba(0,0,0,0.4)',
          backdropFilter: 'blur(4px)',
          color: '#fff',
          padding: '4px 8px',
          borderRadius: 'var(--td-radius-full)',
          fontSize: 11,
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          zIndex: 2,
          opacity: 0.7,
        }}>
          <FaExpand size={10} /> Tap to zoom
        </div>

        {/* Navigation Buttons */}
        {images.length > 1 && (
          <>
            <button type="button" className="carousel-btn prev" onClick={goPrev} aria-label="Previous image">
              <FaChevronLeft />
            </button>
            <button type="button" className="carousel-btn next" onClick={goNext} aria-label="Next image">
              <FaChevronRight />
            </button>
          </>
        )}
      </div>

      {/* Dots */}
      {images.length > 1 && (
        <div className="carousel-dots">
          {images.map((_, i) => (
            <button
              key={i}
              type="button"
              className={`carousel-dot ${i === safeIndex ? 'active' : ''}`}
              onClick={() => goTo(i)}
              aria-label={`Go to image ${i + 1}`}
            />
          ))}
        </div>
      )}

      {/* Thumbnails */}
      {images.length > 1 && (
        <div className="carousel-thumbnails">
          {images.map((img, i) => (
            <img
              key={i}
              src={img}
              alt=""
              className={`carousel-thumb ${i === safeIndex ? 'active' : ''}`}
              onClick={() => goTo(i)}
              onLoad={() => handleImageLoad(i)}
              onError={(e) => { e.currentTarget.onerror = null; e.currentTarget.src = defaultListingImage; }}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export default ImageCarousel;