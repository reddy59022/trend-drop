import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FaHeart, FaShoppingBag, FaCheckCircle, FaPlay, FaEdit } from 'react-icons/fa';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useCart } from '../context/CartContext';
import { useTheme } from '../context/ThemeContext';
import { toast } from 'react-toastify';
import { parseVideoUrl } from '../utils/videoEmbed';
import { demoThumbnail, demoThumbnailSrcSet, CARD_IMAGE_SIZES } from '../utils/images';
import { defaultAvatar, defaultListingImage, getConditionTone, formatPrice } from '../utils/helpers';

const ListingCard = React.memo(({ listing }) => {
  const { user } = useAuth();
  const { addToCart } = useCart();
  const navigate = useNavigate();
  // Subscribe to currency changes: formatPrice reads the preferred currency
  // store itself, this keeps the card live inside non-remounted trees too.
  useTheme();
  
  // User's preferred currency (from context) and item's original currency
  const listingCurrency = listing.currency || 'USD';
  
  const [liked, setLiked] = useState(false);
  const [likeCount, setLikeCount] = useState(listing.likes?.length || 0);
  const [imageLoaded, setImageLoaded] = useState(false);
  const [addingToCart, setAddingToCart] = useState(false);

  // A seller browsing their own stock gets a management card: no bag to buy
  // their own item back, no self-like, and an edit action instead.
  const currentUserId = user?.id || user?._id;
  const sellerId = listing.seller?._id || listing.seller;

  // The session resolves AFTER the first paint and cards are memoised, so
  // seeding `liked` from `listing.likes.includes(user.id)` ran with `user`
  // still null: the heart stayed unfilled on an item the shopper had already
  // liked, and the next tap un-liked it. Re-sync whenever the viewer or the
  // listing's like list changes.
  const likesKey = (listing.likes || []).join(',');
  useEffect(() => {
    const likerIds = likesKey ? likesKey.split(',') : [];
    setLiked(Boolean(currentUserId) && likerIds.some((id) => String(id) === String(currentUserId)));
    setLikeCount(likerIds.length);
  }, [currentUserId, likesKey]);
  const isOwner = Boolean(currentUserId && sellerId && String(currentUserId) === String(sellerId));

  const discount = listing.originalPrice
    ? Math.round((1 - listing.price / listing.originalPrice) * 100)
    : 0;
  // Listings expose `quantity` and a boolean `available`; there is no
  // `available_quantity` field, so the quick-add button never rendered and
  // cart quantity limits were unknown. Treat a listing without a quantity as
  // the single-item case.
  const quantityOnHand = Number(listing.quantity);
  // A declared quantity of 0 means none left — not the "legacy listing without
  // a count" case. Falling back to 1 put a live add-to-cart button on a
  // sold-out card and let it be added to the bag.
  const declaresQuantity = listing.quantity !== undefined
    && listing.quantity !== null
    && listing.quantity !== ''
    && Number.isFinite(quantityOnHand);
  const availableQuantity = (listing.sold || listing.available === false)
    ? 0
    : (declaresQuantity ? Math.max(0, quantityOnHand) : 1);

  // A double tap used to POST twice; the endpoint toggles, so the second
  // request silently undid the first like.
  const likingRef = useRef(false);
  const handleLike = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!user) {
      toast.error('Please login to like items');
      return;
    }
    if (likingRef.current) return;
    likingRef.current = true;
    try {
      const res = await api.post(`/listings/${listing._id}/like`);
      setLiked(res.data.liked);
      setLikeCount(res.data.likes.length);
    } catch (error) {
      toast.error('Failed to like listing');
    } finally {
      likingRef.current = false;
    }
  };

  const handleAddToCart = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!user) {
      toast.error('Please login to add items to cart');
      return;
    }
    if (availableQuantity <= 0) {
      toast.error('This item is sold out');
      return;
    }
    setAddingToCart(true);
    try {
      addToCart({
        listingId: listing._id,
        title: listing.title,
        price: listing.price,
        currency: listing.currency || 'USD',
        quantity: 1,
        thumbnail: listing.images?.[0] || '',
        available: availableQuantity,
        sellerId: listing.seller?._id || listing.seller,
        sellerName: listing.seller?.closetName || listing.seller?.name,
        sellerCountry: listing.shipsFrom || 'US',
        shipsFrom: listing.shipsFrom || 'US',
        freeShipping: !!listing.shipping?.freeShipping,
        weight: listing.weight || 0.5,
      });
      toast.success('Added to cart!');
    } catch (error) {
      toast.error('Failed to add to cart');
    } finally {
      setAddingToCart(false);
    }
  };

  const conditionTone = getConditionTone(listing.condition);

  const hasNoImages = !listing.images || listing.images.length === 0;
  // Cards are ~260px wide, so they use the 520px variant of a local demo
  // photo (srcSet still offers the 1024px original on large screens).
  const primaryImage = listing.images?.[0];
  const cardImage = demoThumbnail(primaryImage) || primaryImage || defaultListingImage;
  const cardImageSrcSet = demoThumbnailSrcSet(primaryImage);
  
  // Try to get video thumbnail for card preview
  let videoThumbnail = null;
  if (listing.videoUrl) {
    const parsed = parseVideoUrl(listing.videoUrl);
    if (parsed && parsed.thumbnail) {
      videoThumbnail = parsed.thumbnail;
    }
  }

  return (
    <Link to={`/listing/${listing._id}`} className="listing-card">
      <div className="listing-card-image">
        {hasNoImages && listing.videoUrl && videoThumbnail ? (
          /* Video-only listing — show video thumbnail with play overlay LIKE YouTube style */
          /* MUST use position: absolute to fill the padding-based aspect-ratio parent */
          <div style={{ position: 'absolute', inset: 0 }}>
            {!imageLoaded && <div className="skeleton skeleton-image" style={{ position: 'absolute', inset: 0 }} />}
            <img
              src={videoThumbnail}
              alt={listing.title}
              loading="lazy"
              decoding="async"
              onLoad={() => setImageLoaded(true)}
              onError={(e) => {
                // Broken URL: onLoad never fires on 404 — swap to the
                // placeholder and clear the eternal skeleton.
                e.currentTarget.onerror = null;
                e.currentTarget.src = defaultListingImage;
                setImageLoaded(true);
              }}
              style={{
                width: '100%',
                height: '100%',
                objectFit: 'cover',
                opacity: imageLoaded ? 1 : 0,
              }}
            />
            {/* Play button overlay */}
            <div style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'rgba(0,0,0,0.15)',
            }}>
              <div style={{
                width: 56,
                height: 56,
                borderRadius: '50%',
                background: 'rgba(255,255,255,0.92)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#6C3BFF',
                fontSize: 24,
                boxShadow: '0 4px 20px rgba(0,0,0,0.3)',
                transition: 'transform 0.2s',
              }}>
                <FaPlay style={{ marginLeft: 3 }} />
              </div>
            </div>
          </div>
        ) : (
          /* Normal image display */
          <>
            {!imageLoaded && <div className="skeleton skeleton-image" />}
            <img
              src={cardImage}
              srcSet={cardImageSrcSet || undefined}
              sizes={cardImageSrcSet ? CARD_IMAGE_SIZES : undefined}
              alt={listing.title}
              loading="lazy"
              decoding="async"
              onLoad={() => setImageLoaded(true)}
              onError={(e) => {
                e.currentTarget.onerror = null;
                e.currentTarget.src = defaultListingImage;
                setImageLoaded(true);
              }}
              style={{ opacity: imageLoaded ? 1 : 0 }}
            />
          </>
        )}

        {/* Badges */}
        {listing.videoUrl && (
          <span className="video-badge">
            <FaPlay size={10} /> Video
          </span>
        )}
        {discount > 0 && (
          <span className="discount-badge">-{discount}%</span>
        )}
        {listing.sold && <span className="sold-badge">SOLD</span>}
        {isOwner && <span className="owner-badge">Your listing</span>}

        {/* Quick add to cart */}
        {!isOwner && !listing.sold && availableQuantity > 0 && (
          <button
            className="quick-cart-btn"
            onClick={handleAddToCart}
            disabled={addingToCart}
            title="Quick add to cart"
            aria-label={`Quick add ${listing.title || 'listing'} to cart`}
          >
            <FaShoppingBag />
          </button>
        )}

        {/* Owner: edit instead of liking their own listing. */}
        {isOwner ? (
          <button
            className="like-btn owner-manage-btn"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              navigate(`/listing/${listing._id}/edit`);
            }}
            title="Manage listing"
            aria-label={`Manage ${listing.title || 'listing'}`}
          >
            <FaEdit />
          </button>
        ) : (
          <button
            className={`like-btn ${liked ? 'liked' : ''}`}
            onClick={handleLike}
            title={liked ? 'Unlike' : 'Like'}
            aria-label={liked ? `Unlike ${listing.title}` : `Like ${listing.title}`}
            aria-pressed={liked}
          >
            <FaHeart />
          </button>
        )}
      </div>

      <div className="listing-card-info">
        <h3 className="listing-card-title">{listing.title}</h3>

        <div className="listing-card-price">
          <span className="current-price">
            {formatPrice(listing.price, listingCurrency)}
          </span>
          {listing.originalPrice && (
            <span className="original-price">{formatPrice(listing.originalPrice, listingCurrency)}</span>
          )}
        </div>

        <div className="listing-card-meta">
          <span
            className={`listing-condition td-tone-${conditionTone}`}
            style={{
              // Theme tokens: #10b981 on its own 8% tint was 2.34:1, and the
              // inline pastel disappeared entirely on dark cards.
              background: 'var(--td-tone-bg)',
              color: 'var(--td-tone-fg)',
            }}
          >
            {listing.condition}
          </span>
          {listing.brand && <span className="listing-brand">{listing.brand}</span>}
          {listing.size && <span className="listing-brand">{listing.size}</span>}
        </div>

        <div className="listing-card-seller">
          <img
            src={listing.seller?.avatar || defaultAvatar}
            alt=""
            loading="lazy"
            decoding="async"
            className="seller-avatar-small"
            onError={(e) => { e.currentTarget.onerror = null; e.currentTarget.src = defaultAvatar; }}
          />
          <span>{listing.seller?.name}</span>
          {listing.seller?.verified && (
            <FaCheckCircle
              size={14}
              style={{ color: 'var(--td-primary)', marginLeft: 2 }}
              title="Verified seller"
            />
          )}
        </div>

        {likeCount > 0 && (
          <div className="listing-card-likes">
            <FaHeart /> {likeCount}
          </div>
        )}
      </div>
    </Link>
  );
});

export default ListingCard;
