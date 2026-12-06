// Small, dependency-free validators shared by the auth forms.
//
// The auth forms are `noValidate`, so the browser does not check anything: an
// address without a domain reached the server and came back as a generic
// "registration failed". One helper keeps Login and Register agreeing on what
// a usable address is.

// 254 is the SMTP path limit; anything longer cannot be delivered.
const MAX_EMAIL_LENGTH = 254;

export const isValidEmail = (value) => {
  if (typeof value !== 'string') return false;
  const email = value.trim();
  if (!email || email.length > MAX_EMAIL_LENGTH) return false;
  // One @, no whitespace, and a dotted domain that does not end in a dot.
  return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email);
};

export default isValidEmail;
