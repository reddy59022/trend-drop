export const CONTACT_EMAIL = 'connect.trenddrop@gmail.com';

export const contactMailto = (subject = '') => {
  // A subject is a header value: flatten CR/LF so it cannot introduce extra
  // mail headers once encoded into the mailto URL. Only a string is a
  // subject — String(null) used to become the literal subject "null".
  const raw = typeof subject === 'string' ? subject : '';
  const safeSubject = raw.replace(/[\r\n]+/g, ' ').trim();
  const query = safeSubject ? `?subject=${encodeURIComponent(safeSubject)}` : '';
  return `mailto:${CONTACT_EMAIL}${query}`;
};
