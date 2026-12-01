/**
 * One-time platform admin grant.
 *
 * Production started with zero administrators: every admin route is guarded by
 * `adminAuth`, which needs `role === 'admin'` (or a manual ADMIN_EMAILS entry),
 * and no UI or API can create the first admin. This module lets a production
 * boot grant the owner's account the admin role exactly once.
 *
 * Safety properties:
 *   - the grant is recorded in `AdminGrant`; a recorded key never runs again,
 *     so an admin who is later demoted stays demoted across restarts;
 *   - deleted and suspended accounts are never promoted;
 *   - no marker is written when the account does not exist yet, so the boot
 *     retries after the owner registers;
 *   - it runs only when NODE_ENV is production.
 */
const User = require('../models/User');
const AdminGrant = require('../models/AdminGrant');
const { isSuspendedRole } = require('../criticalRules');

const BOOTSTRAP_KEY_PREFIX = 'platform-admin-bootstrap:v1';
const DEFAULT_BOOTSTRAP_ADMIN_EMAIL = 'reddy59022@gmail.com';

const normalizeEmail = (value) => String(value || '').trim().toLowerCase();

/**
 * Promote `email` to admin once, recording the grant under `key`.
 *
 * @returns {Promise<{status: string, promoted?: boolean, userId?: string}>}
 *   status: granted | already_admin | already_granted | user_missing |
 *           skipped_deleted | skipped_suspended | invalid_email
 */
const grantAdminOnce = async ({ email, key, source = 'startup' } = {}) => {
  const normalized = normalizeEmail(email);
  if (!normalized) return { status: 'invalid_email' };

  const marker = key || `${BOOTSTRAP_KEY_PREFIX}:${normalized}`;
  const recorded = await AdminGrant.findOne({ key: marker }).lean();
  if (recorded) {
    return { status: 'already_granted', userId: recorded.userId ? String(recorded.userId) : undefined };
  }

  const user = await User.findOne({ email: normalized });
  if (!user) return { status: 'user_missing' };
  if (user.deletedAt) return { status: 'skipped_deleted' };
  if (isSuspendedRole(user.role)) return { status: 'skipped_suspended' };

  const promoted = user.role !== 'admin';
  if (promoted) {
    // updateOne rather than save(): a legacy account may not satisfy every
    // current schema validator, and a role change must not fail on that.
    await User.updateOne({ _id: user._id }, { $set: { role: 'admin' } });
  }

  try {
    await AdminGrant.create({ key: marker, email: normalized, userId: user._id, source });
  } catch (error) {
    // Two boots racing: the unique key decides, and the role is already set.
    if (error && error.code === 11000) {
      return { status: 'already_granted', userId: String(user._id) };
    }
    throw error;
  }

  return { status: promoted ? 'granted' : 'already_admin', promoted, userId: String(user._id) };
};

/**
 * Production boot hook. No-op outside production so tests, CI and local runs
 * can never escalate an account.
 */
const runPlatformAdminBootstrap = async ({ env = process.env } = {}) => {
  if (env.NODE_ENV !== 'production') return { status: 'disabled' };

  const email = normalizeEmail(env.BOOTSTRAP_ADMIN_EMAIL || DEFAULT_BOOTSTRAP_ADMIN_EMAIL);
  if (!email) return { status: 'invalid_email' };

  return grantAdminOnce({
    email,
    key: `${BOOTSTRAP_KEY_PREFIX}:${email}`,
    source: 'startup',
  });
};

module.exports = {
  grantAdminOnce,
  runPlatformAdminBootstrap,
  BOOTSTRAP_KEY_PREFIX,
  DEFAULT_BOOTSTRAP_ADMIN_EMAIL,
};
