export const CONTACT_EMAIL = 'connect.trenddrop@gmail.com';

export const contactMailto = (subject = '') => {
  // A subject is a header value: flatten CR/LF so it cannot introduce extra
  // mail headers once encoded into the mailto URL.
  const safeSubject = String(subject).replace(/[\r\n]+/g, ' ').trim();
  const query = safeSubject ? `?subject=${encodeURIComponent(safeSubject)}` : '';
  return `mailto:${CONTACT_EMAIL}${query}`;
};
