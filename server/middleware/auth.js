const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { getJwtSecret } = require('../config/security');
const { isSuspendedRole } = require('../criticalRules');
const { CONTACT_EMAIL } = require('../config/contact');

/**
 * Extract the credential from an Authorization header.
 *
 * RFC 7235 makes the scheme case-insensitive, so `bearer`, `Bearer` and
 * `BEARER` are all valid; the old `replace('Bearer ', '')` rejected every
 * variant but one. Anything that is not a Bearer credential is ignored.
 */
const bearerToken = (header) => {
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  return token || null;
};

// Only the algorithm this service signs with may verify a session. Leaving the
// allow-list open let a token signed with HS384/HS512 and the same secret pass
// as valid (algorithm confusion).
const JWT_ALGORITHMS = ['HS256'];

const auth = async (req, res, next) => {
  try {
    const token = bearerToken(req.header('Authorization'));
    if (!token) {
      return res.status(401).json({ message: 'No token, authorization denied' });
    }

    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: JWT_ALGORITHMS });
    const user = await User.findById(decoded.id).select('-password');
    if (!user || user.deletedAt) {
      return res.status(401).json({ message: 'Token is not valid' });
    }

    // Tokens signed before a password reset carry an older generation and are
    // rejected even though they have not expired. Tokens without `tv` predate
    // this field and are treated as generation 0 for backward compatibility.
    if ((decoded.tv || 0) !== (user.tokenVersion || 0)) {
      return res.status(401).json({ message: 'Session expired. Please log in again.' });
    }

    req.user = user;

    // Suspended accounts are locked out immediately: a valid token must not
    // grant any further API access once an admin suspends the account.
    if (isSuspendedRole(user.role)) {
      return res.status(403).json({ message: `Account suspended. Contact ${CONTACT_EMAIL}.` });
    }

    next();
  } catch (error) {
    return res.status(401).json({ message: 'Token is not valid' });
  }
};

const optionalAuth = async (req, res, next) => {
  try {
    const token = bearerToken(req.header('Authorization'));
    if (token) {
      const decoded = jwt.verify(token, getJwtSecret(), { algorithms: JWT_ALGORITHMS });
      const user = await User.findById(decoded.id).select('-password');
      // optionalAuth must enforce the same account-state rules as auth for
      // the routes that use it to expose private resources (collections,
      // parties, drafts). A suspended user is treated as anonymous instead of
      // retaining access merely because the route is "optional" auth.
      if (user && !user.deletedAt && (decoded.tv || 0) === (user.tokenVersion || 0)
        && !isSuspendedRole(user.role)) {
        req.user = user;
      }
    }
  } catch (error) {
    // Continue without auth
  }
  next();
};

module.exports = { auth, optionalAuth, bearerToken, JWT_ALGORITHMS };