// Responsive image helpers for locally served catalog photos.
//
// The demo closet ships a 1024px original per item (used by the listing detail
// carousel) and a 520px variant under /thumbs/ for card grids, where a 1024px
// file was doing the work of a ~260px thumbnail. Only local /img/demo paths have
// variants; remotely hosted seller uploads (Cloudinary) are returned untouched
// so nothing requests a file that does not exist.

const DEMO_PREFIX = '/img/demo/';
const THUMB_PREFIX = '/img/demo/thumbs/';

/** The 520px variant of a local demo photo, or null for anything else. */
export const demoThumbnail = (src) => {
  if (typeof src !== 'string' || !src.startsWith(DEMO_PREFIX) || src.startsWith(THUMB_PREFIX)) {
    return null;
  }
  return src.replace(DEMO_PREFIX, THUMB_PREFIX);
};

/** srcSet so the browser can pick the small file on a card and the full one on a large screen. */
export const demoThumbnailSrcSet = (src) => {
  const thumb = demoThumbnail(src);
  return thumb ? `${thumb} 520w, ${src} 1024w` : null;
};

/** Card-grid layout widths, matched to the responsive grid in globals.css. */
export const CARD_IMAGE_SIZES = '(max-width: 480px) 46vw, (max-width: 900px) 31vw, 264px';
