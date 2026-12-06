// Client-side feature-flag helper (Feature 2).
//
// Fetches the public flag set from GET /api/config/features once and caches
// it for 5 minutes (flags rarely change mid-session). If the API is
// unreachable we fail SAFE: international shipping is treated as DISABLED
// so a client can never advertise cross-country shipping the server would
// reject.
import api from './api';

const TTL_MS = 5 * 60 * 1000;

let cache = null;
let cachedAt = 0;
// Sell, EditListing and CrossBorder all ask for the flags on mount, and a
// cache miss used to send one request each. Concurrent callers now share the
// in-flight read.
let inflight = null;

export const clearFeatureCache = () => {
  cache = null;
  cachedAt = 0;
  inflight = null;
};

const fetchFlags = async () => {
  try {
    const res = await api.get('/config/features');
    const data = res && res.data;
    // An array is not a flag object; storing it made every flag read undefined.
    cache = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch (error) {
    if (!cache) {
      // Fail SAFE: unknown flags default to their conservative value.
      cache = { internationalShippingEnabled: false };
    }
  }
  cachedAt = Date.now();
  return cache;
};

export const getFeatureFlags = async ({ force = false } = {}) => {
  const now = Date.now();
  if (!force && cache && now - cachedAt < TTL_MS) {
    return cache;
  }
  if (inflight) return inflight;
  inflight = fetchFlags();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
};

// Convenience accessor for the international-shipping flag.
export const isInternationalShippingEnabled = (flags) =>
  flags ? flags.internationalShippingEnabled === true : false;

export const featureFlags = { getFeatureFlags, clearFeatureCache, isInternationalShippingEnabled };

export default featureFlags;