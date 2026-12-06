// Deep link utilities (TD-2.4)
//
// The native app can be opened from https links (App Links / Universal
// Links: trend-drop.onrender.com/..., trend-drop.app/...) or from the
// custom scheme (trenddrop://...). Capacitor delivers the original URL to
// the appUrlOpen listener; these helpers turn it into an in-app route.
//
// Custom-scheme URLs parse awkwardly with `new URL` (the first path
// segment becomes the host), so we normalize them to an https URL first:
//   trenddrop://listing/123  -> https://trenddrop.local/listing/123
//   trenddrop://oauth-callback?token=... -> https://trenddrop.local/oauth-callback?token=...

export function normalizeDeepLinkUrl(rawUrl) {
  if (!rawUrl) return null;
  const str = String(rawUrl);
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(str)) {
      const parsed = new URL(str);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        if (parsed.protocol !== 'trenddrop:') return null;
        // Custom scheme: host holds the first path segment.
        const host = parsed.host || '';
        const rest = parsed.pathname === '/' ? '' : parsed.pathname;
        const query = parsed.search || '';
        // Both trenddrop://listing/123 and trenddrop:///listing/123 are
        // emitted by native link handlers. In the three-slash form URL
        // parsing leaves the route entirely in pathname, so do not add an
        // extra slash or the router will receive //listing/123.
        const route = host ? `/${host}${rest}` : rest;
        return new URL(`https://trenddrop.local${route || '/'}${query}${parsed.hash}`);
      }
      return parsed;
    }
    // Bare path (e.g. '/listing/abc') — used in tests and by callers that
    // already extracted the path. Only accept true path strings.
    if (!str.startsWith('/')) return null;
    return new URL(str, 'https://trenddrop.local');
  } catch (e) {
    return null;
  }
}

// Returns true when the URL looks like an OAuth redirect carrying tokens
// (Google identity platform or Apple). Also matches the legacy
// 'oauth-callback' marker for backwards compatibility.
// Hosts that may drive in-app navigation. The defaults are the app's own
// origins; deployments on another domain add theirs through
// REACT_APP_DEEP_LINK_HOSTS (comma separated, `*.example.com` trusts
// subdomains). The list is read on every call so a build/runtime config change
// does not require editing this file.
const DEFAULT_TRUSTED_HOSTS = [
  'trenddrop.local',
  'trend-drop.app',
  'trend-drop.onrender.com',
];
const DEFAULT_TRUSTED_SUFFIXES = ['.trend-drop.app'];

export const getTrustedDeepLinkHosts = () => {
  const hosts = new Set(DEFAULT_TRUSTED_HOSTS);
  const suffixes = new Set(DEFAULT_TRUSTED_SUFFIXES);
  const configured = String(process.env.REACT_APP_DEEP_LINK_HOSTS || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  for (const entry of configured) {
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1);
      if (suffix.length > 1) suffixes.add(suffix);
    } else {
      hosts.add(entry.replace(/^\./, ''));
    }
  }
  return { hosts: [...hosts], suffixes: [...suffixes] };
};

const isTrustedHost = (hostname) => {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  const { hosts, suffixes } = getTrustedDeepLinkHosts();
  if (hosts.includes(host)) return true;
  return suffixes.some((suffix) => host.endsWith(suffix));
};

export function isOAuthCallbackUrl(rawUrl) {
  if (!rawUrl) return false;
  const parsed = normalizeDeepLinkUrl(rawUrl);
  if (!parsed || !isTrustedHost(parsed.hostname)) return false;
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path.endsWith('/oauth-callback') || path.endsWith('/callback') || path.endsWith('/oauth')) return true;
  return Boolean(parsed.searchParams.get('token') || parsed.searchParams.get('id_token'));
}

// A dot segment is collapsed by the URL parser before the path is read, so
// trenddrop://listing/../../admin arrived as '/admin' and a link that named a
// listing could open any route. Inspect the raw input first (decoded, so the
// percent-encoded form is caught too); malformed encoding cannot be trusted.
const hasDotSegment = (rawUrl) => {
  try {
    const decoded = decodeURIComponent(String(rawUrl));
    return decoded.split(/[\\/]+/).some((segment) => segment === '..');
  } catch (e) {
    return true;
  }
};

// Extract the in-app path (pathname + search + hash) from a deep link URL.
// Returns '/' when the URL has no meaningful path.
export function deepLinkPath(rawUrl) {
  if (hasDotSegment(rawUrl)) return null;
  const parsed = normalizeDeepLinkUrl(rawUrl);
  if (!parsed) return null;
  // Only an app-owned origin may drive in-app navigation: otherwise any web
  // page could deep link the app to any route it names.
  if (!isTrustedHost(parsed.hostname)) return null;
  const path = parsed.pathname;
  if (!path || path === '/') return '/';
  return `${path}${parsed.search}${parsed.hash}`;
}

// Known in-app route prefixes. Used to decide whether a deep link should
// be routed inside the app (vs. ignored as an external link).
const APP_ROUTE_PREFIXES = [
  '/listing/',
  '/orders/',
  '/messages',
  '/profile/',
  '/closet/',
  '/collections/',
  '/auctions/',
  '/reviews/',
  '/offer-sharing',
  '/wishlist',
  '/cart',
  '/search',
];

export function isAppPath(path) {
  if (!path || path === '/') return false;
  return APP_ROUTE_PREFIXES.some((p) => path.startsWith(p));
}
