// Shared address rules for the forms, mirroring server/config/countries.js.
// US and Canada have strict state/province rules; everywhere else a region is
// optional. Postal codes are optional only in countries whose postal service
// does not use them (Hong Kong, the UAE, Qatar, …), so checkout and seller
// onboarding work outside the US without accepting empty ZIPs in the US.

export const NO_POSTAL_CODE_COUNTRIES = new Set([
  'AE', 'AG', 'AI', 'AO', 'AW', 'BF', 'BI', 'BJ', 'BS', 'BW', 'BZ', 'CF', 'CG',
  'CK', 'CM', 'CW', 'DJ', 'DM', 'ER', 'FJ', 'GA', 'GD', 'GH', 'GM', 'GN', 'GQ',
  'GU', 'GY', 'HK', 'JM', 'KI', 'KM', 'KN', 'KY', 'LC', 'ML', 'MO', 'MR', 'MW',
  'NC', 'NR', 'NU', 'PF', 'QA', 'RW', 'SB', 'SC', 'SL', 'SO', 'SR', 'SS', 'ST',
  'SY', 'TD', 'TG', 'TL', 'TO', 'TT', 'TV', 'UG', 'VC', 'VU', 'WS', 'YE', 'ZW',
]);

const normalizeCountry = (code) => String(code || '').trim().toUpperCase();

export const countryUsesPostalCode = (code) =>
  !NO_POSTAL_CODE_COUNTRIES.has(normalizeCountry(code));

export const countryRequiresState = (code) =>
  ['US', 'CA'].includes(normalizeCountry(code));

export const postalCodeLabel = (code) =>
  (countryUsesPostalCode(code) ? 'ZIP / Postal code' : 'Postal code (not used here)');
