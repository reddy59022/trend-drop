/**
 * Intelligent Video URL Detection & Embed Generator
 *
 * Parses video URLs from YouTube, Instagram, Facebook, and direct video files.
 * Generates embed URLs, thumbnails, and platform metadata.
 * All videos play client-side — zero server burden.
 */

const PLATFORMS = {
  YOUTUBE: 'youtube',
  INSTAGRAM: 'instagram',
  FACEBOOK: 'facebook',
  DIRECT: 'direct',
  TIKTOK: 'tiktok',
  VIMEO: 'vimeo',
  TWITTER: 'twitter',
};

const VIDEO_FILE_EXTENSIONS = /\.(mp4|mov|webm|ogg|avi|mkv)$/i;

/**
 * Parse a video URL and return platform metadata + embed info.
 * Returns null if the URL is empty, invalid, or unsupported.
 *
 * @param {string} url - The raw video URL from the seller
 * @returns {object|null} { platform, embedUrl, thumbnail, url, type } or null
 */
export const parseVideoUrl = (url) => {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  // A provider name is only a provider when it is the HOST. Matching it
  // anywhere in the string made https://evil.example/?next=//youtube.com/... a
  // YouTube video and https://evil.example/instagram.com/reel/x an Instagram
  // reel, so every match below runs against the parsed hostname (and path)
  // instead of the raw string.
  let parsed;
  try {
    parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch (e) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname;
  const params = parsed.searchParams;
  const onHost = (domain) => host === domain || host.endsWith(`.${domain}`);
  const isHttp = /^https?:\/\//i.test(trimmed);

  // ---- YouTube ----
  // (www.)youtube.com/watch?v=ID | youtu.be/ID | shorts/ID | embed/ID
  let videoId = null;
  if (onHost('youtube.com')) {
    if (/^\/watch\/?$/.test(path)) {
      videoId = params.get('v');
    } else {
      const match = path.match(/^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
      if (match) videoId = match[1];
    }
  } else if (host === 'youtu.be') {
    const match = path.match(/^\/([A-Za-z0-9_-]{11})(?:\/|$)/);
    if (match) videoId = match[1];
  }
  if (videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return {
      platform: PLATFORMS.YOUTUBE,
      embedUrl: `https://www.youtube.com/embed/${videoId}?playsinline=1&rel=0&modestbranding=1`,
      thumbnail: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
      url: trimmed,
      videoId,
      type: 'youtube',
    };
  }

  // ---- Facebook ----
  // facebook.com/watch/?v=ID | facebook.com/USER/videos/ID | fb.watch/ID
  let facebookId = null;
  if (onHost('facebook.com')) {
    if (/^\/watch\/?$/.test(path)) {
      facebookId = params.get('v');
    } else {
      const match = path.match(/^\/[\w.-]+\/videos\/([\w.-]+)/);
      if (match) facebookId = match[1];
    }
  } else if (host === 'fb.watch') {
    const match = path.match(/^\/([\w.-]+)/);
    if (match) facebookId = match[1];
  }
  if (facebookId) {
    return {
      platform: PLATFORMS.FACEBOOK,
      embedUrl: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(trimmed)}&show_text=false`,
      thumbnail: '',
      url: trimmed,
      videoId: facebookId,
      type: 'facebook',
    };
  }

  // ---- Instagram ----
  // instagram.com/reel/ID | instagram.com/p/ID | instagram.com/tv/ID
  // (Reels, feed videos and IGTV share the /reel|p|tv/<shortcode> shape.)
  if (onHost('instagram.com')) {
    const match = path.match(/^\/(reel|p|tv)\/([A-Za-z0-9_-]+)/);
    if (match) {
      return {
        platform: PLATFORMS.INSTAGRAM,
        embedUrl: `https://www.instagram.com/${match[1]}/${match[2]}/embed`,
        thumbnail: '',
        url: trimmed,
        videoId: match[2],
        type: 'instagram',
      };
    }
  }

  // ---- Direct video file ----
  // Only a real http(s) URL is a playable source: accepting any string that
  // ends in .mp4 let ftp:// and javascript: URLs through as "direct" videos.
  if (isHttp && VIDEO_FILE_EXTENSIONS.test(path)) {
    return {
      platform: PLATFORMS.DIRECT,
      embedUrl: trimmed,
      thumbnail: '',
      url: trimmed,
      type: 'direct',
    };
  }

  // ---- TikTok ----
  // tiktok.com/@user/video/ID or vm.tiktok.com/ID
  if (onHost('tiktok.com')) {
    const match = path.match(/^\/@[\w.-]+\/video\/(\d+)/);
    if (match) {
      return {
        platform: PLATFORMS.TIKTOK,
        embedUrl: `https://www.tiktok.com/embed/v2/${match[1]}`,
        thumbnail: '',
        url: trimmed,
        videoId: match[1],
        type: 'tiktok',
      };
    }
  }
  if (host === 'vm.tiktok.com') {
    const match = path.match(/^\/([\w]+)/);
    if (match) {
      return {
        platform: PLATFORMS.TIKTOK,
        embedUrl: `https://www.tiktok.com/embed/v2/${match[1]}`,
        thumbnail: '',
        url: trimmed,
        videoId: match[1],
        type: 'tiktok',
      };
    }
  }

  // ---- Vimeo ----
  // vimeo.com/ID | player.vimeo.com/video/ID | vimeo.com/channels/<name>/ID
  if (onHost('vimeo.com')) {
    const match = path.match(/\/video\/(\d+)/) || path.match(/(?:^|\/)(\d+)(?:\/|$)/);
    if (match) {
      return {
        platform: PLATFORMS.VIMEO,
        embedUrl: `https://player.vimeo.com/video/${match[1]}?title=0&byline=0&portrait=0`,
        thumbnail: '',
        url: trimmed,
        videoId: match[1],
        type: 'vimeo',
      };
    }
  }

  // ---- X (Twitter) ----
  if (onHost('twitter.com') || onHost('x.com')) {
    const match = path.match(/^\/\w+\/status\/(\d+)/);
    if (match) {
      return {
        platform: PLATFORMS.TWITTER,
        embedUrl: `https://platform.twitter.com/embed/Tweet.html?id=${match[1]}`,
        thumbnail: '',
        url: trimmed,
        videoId: match[1],
        type: 'twitter',
      };
    }
  }

  // Unrecognized URL — return as generic embed attempt
  return {
    platform: 'unknown',
    embedUrl: trimmed,
    thumbnail: '',
    url: trimmed,
    type: 'unknown',
  };
};

// Null-prototype maps: a plain object literal answers inherited keys
// (`constructor`, `toString`, …) with functions, which React then tried to
// render as a label and a CSS colour.
const PLATFORM_LABELS = Object.assign(Object.create(null), {
  youtube: 'YouTube',
  instagram: 'Instagram Reel',
  facebook: 'Facebook Video',
  direct: 'Video',
  tiktok: 'TikTok',
  vimeo: 'Vimeo',
  twitter: 'X Video',
  unknown: 'Video',
});

const PLATFORM_COLORS = Object.assign(Object.create(null), {
  youtube: '#FF0000',
  instagram: '#E4405F',
  facebook: '#1877F2',
  direct: '#6C3BFF',
  tiktok: '#000000',
  vimeo: '#1AB7EA',
  twitter: '#1DA1F2',
  unknown: '#999',
});

/**
 * Get a human-readable label for the video platform
 * @param {object} videoInfo - Result from parseVideoUrl (or media item with platform field)
 * @returns {string}
 */
export const getVideoPlatformLabel = (videoInfo) => {
  if (!videoInfo) return '';
  // Can accept either parsed output (type='youtube') or media item (platform='youtube')
  const platformKey = videoInfo.platform || videoInfo.type || '';
  return PLATFORM_LABELS[String(platformKey).toLowerCase()] || 'Video';
};

/**
 * Returns a CSS-friendly color for the platform badge
 * @param {object} videoInfo - Result from parseVideoUrl (or media item with platform field)
 * @returns {string}
 */
export const getVideoPlatformColor = (videoInfo) => {
  if (!videoInfo) return '#999';
  const platformKey = videoInfo.platform || videoInfo.type || '';
  return PLATFORM_COLORS[String(platformKey).toLowerCase()] || '#999';
};

/**
 * Validate that a URL looks like a playable video URL
 * @param {string} url
 * @returns {boolean}
 */
export const isValidVideoUrl = (url) => {
  const parsed = parseVideoUrl(url);
  // parseVideoUrl returns a { platform: 'unknown' } fallback object for
  // unrecognized strings — that is NOT a valid, playable video URL.
  return parsed !== null && parsed.platform !== 'unknown';
};

export { PLATFORMS };
