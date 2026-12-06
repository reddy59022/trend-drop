// Client-side market/region availability helper (Feature 1).
//
// The app currently operates in the USA + European countries. This helper
// lets the client ask the API whether a given country is supported and
// remembers the last-known region (so the block screen is instant on
// subsequent visits).
import api from './api';

const STORAGE_KEY = 'td_region_country';
const SUPPORTED_KEY = 'td_region_supported';

// localStorage can throw in restricted WebViews / private browsing. Region
// checks run during boot, so storage access must never crash the app or
// mask the server's authoritative response.
const safeGet = (key) => {
  try { return localStorage.getItem(key); } catch { return null; }
};
const safeSet = (key, value) => {
  try { localStorage.setItem(key, value); } catch { /* best effort */ }
};
const safeRemove = (key) => {
  try { localStorage.removeItem(key); } catch { /* best effort */ }
};

// A region is an ISO-3166 alpha-2 code. Anything else (a legacy value, a
// server bug, a hand-edited localStorage) is treated as unknown: sending
// ?country=USA made the server answer "unsupported market" and locked a real
// user out of a supported country.
const normalizeCountry = (value) => {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
};

export const getStoredCountry = () => normalizeCountry(safeGet(STORAGE_KEY));

export const getStoredSupported = () => safeGet(SUPPORTED_KEY) === 'true';

export const setRegionCountry = (country) => {
  const code = normalizeCountry(country);
  if (!code) return;
  safeSet(STORAGE_KEY, code);
  // The cached verdict belongs to the country that was checked. Keeping it
  // made the block screen (and any offline boot) answer for the old country.
  safeRemove(SUPPORTED_KEY);
};

// Resolve the country to check: stored region > user profile > null.
// Returning null means "no reliable country known" — the caller then asks
// the server to auto-detect from the request IP (works for web and for
// Capacitor iOS/Android, whose XHR reaches the API directly from the
// device, so the server sees the device's real public IP).
export const getRegionCountry = (user) => {
  const stored = getStoredCountry();
  if (stored) return stored;
  return normalizeCountry(user && user.country);
};

// Ask the API whether a country is supported. When no country is known the
// server detects it from the client IP (CDN geo header or offline geo DB).
// Caches the result so the block screen renders instantly on repeat visits.
// Fails open (supported) on network errors so a flaky check can never lock
// real users out — the server enforces the region gate authoritatively.
export const checkRegionStatus = async (user) => {
  const country = getRegionCountry(user);
  const query = country ? `?country=${encodeURIComponent(country)}` : '';
  try {
    const res = await api.get(`/marketplace/status${query}`);
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    // The boot path must survive a malformed country (a number or an object
    // used to throw on .toUpperCase and drop the authoritative verdict).
    const serverCountry = normalizeCountry(data.country);
    if (serverCountry) safeSet(STORAGE_KEY, serverCountry);
    safeSet(SUPPORTED_KEY, data.supported === true ? 'true' : 'false');
    return { ...data, country: serverCountry || country || 'US' };
  } catch (error) {
    return { country: country || 'US', supported: true, message: 'Available', error: true };
  }
};

const marketAccess = {
  getStoredCountry,
  getStoredSupported,
  setRegionCountry,
  getRegionCountry,
  checkRegionStatus,
};

export default marketAccess;