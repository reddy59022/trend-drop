/**
 * Database identity guard.
 *
 * Development and production share one Atlas cluster, so nothing about the URI
 * shape tells a developer apart from the live app — only the database name
 * does. This module refuses to let a non-production process connect to a
 * production database on a remote host, and refuses to let production connect
 * to a development database, so a copied `server/.env` can never rewrite live
 * data from a laptop.
 *
 * Local MongoDB is exempt: a loopback host is always a throwaway database,
 * whatever it is named (`trend-drop` on 127.0.0.1 is the local default).
 *
 * Names are configurable, because a renamed production database must not
 * silently lose the guard:
 *   PRODUCTION_DB_NAMES   default: trend-drop
 *   DEVELOPMENT_DB_NAMES  default: trenddrop,trend-drop-test
 */

const DEFAULT_PRODUCTION_DB_NAMES = 'trend-drop';
const DEFAULT_DEVELOPMENT_DB_NAMES = 'trenddrop,trend-drop-test';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '[::1]']);

const listOf = (value, fallback) => String(value || fallback)
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);

const productionDbNames = (env = process.env) => listOf(env.PRODUCTION_DB_NAMES, DEFAULT_PRODUCTION_DB_NAMES);
const developmentDbNames = (env = process.env) => listOf(env.DEVELOPMENT_DB_NAMES, DEFAULT_DEVELOPMENT_DB_NAMES);

/**
 * Extract the host and database from a MongoDB URI without logging anything
 * sensitive. Handles mongodb:// and mongodb+srv://, credentials, and
 * comma-separated replica-set hosts.
 */
const parseMongoTarget = (uri) => {
  if (typeof uri !== 'string' || !uri) return { host: null, database: null };
  const match = uri.trim().match(/^mongodb(?:\+srv)?:\/\/(?:[^@/?]*@)?([^/?]+)(?:\/([^?]*))?/i);
  if (!match) return { host: null, database: null };
  const host = String(match[1].split(',')[0] || '').replace(/:\d+$/, '').toLowerCase();
  let database = match[2] || null;
  if (database) {
    try { database = decodeURIComponent(database); } catch (_) { /* keep raw */ }
  }
  return { host: host || null, database: database || null };
};

const isLoopbackHost = (host) => {
  if (!host) return true; // no host parsed: never treat as remote production
  const normalised = host.toLowerCase();
  return LOOPBACK_HOSTS.has(normalised) || normalised.endsWith('.localhost');
};

const makesGuardError = (message, code) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

/**
 * Validate a connection URI before connecting. Throws when a dev/test process
 * points at a remote production database, or production points at a dev one.
 */
const assertSafeDatabase = (uri, env = process.env) => {
  const { host, database } = parseMongoTarget(uri);
  if (!database) {
    // A remote URI without a database path opens the driver's default ("test")
    // — neither the app nor an ops script should ever guess that.
    if (!isLoopbackHost(host)) {
      throw makesGuardError(
        `The connection string for ${host} does not name a database; refusing to fall back to the driver default.`,
        'DATABASE_NAME_REQUIRED',
      );
    }
    return { host, database };
  }

  if (env.NODE_ENV !== 'production'
    && productionDbNames(env).includes(database)
    && !isLoopbackHost(host)) {
    throw makesGuardError(
      `Refusing to open the production database "${database}" on ${host} from a ${env.NODE_ENV || 'development'} process. `
      + 'Development must use its own database (see DEVELOPMENT_DB_NAMES); run production-side work through the deploy, never a local server.',
      'PROTECTED_DB_REFUSED',
    );
  }

  if (env.NODE_ENV === 'production'
    && developmentDbNames(env).includes(database)
    && !isLoopbackHost(host)) {
    throw makesGuardError(
      `Refusing to start production against the development database "${database}" on ${host}. `
      + 'Point production at its own database name.',
      'DEV_DB_IN_PRODUCTION',
    );
  }

  return { host, database };
};

/**
 * Belt and braces: check the database that was actually opened, not just the
 * string we asked for. A URI without a path resolves to the driver default, so
 * the requested target can differ from the connected one.
 */
const assertConnectedDatabaseIsSafe = (connection, env = process.env) => {
  const database = connection && connection.name;
  const host = connection && connection.host;
  if (!database) return { host, database };

  if (env.NODE_ENV !== 'production'
    && productionDbNames(env).includes(database)
    && !isLoopbackHost(host)) {
    throw makesGuardError(
      `Connected to the production database "${database}" on ${host} from a ${env.NODE_ENV || 'development'} process. Refusing to use it.`,
      'PROTECTED_DB_REFUSED',
    );
  }

  if (env.NODE_ENV === 'production'
    && developmentDbNames(env).includes(database)
    && !isLoopbackHost(host)) {
    throw makesGuardError(
      `Production connected to the development database "${database}" on ${host}. Refusing to use it.`,
      'DEV_DB_IN_PRODUCTION',
    );
  }

  return { host, database };
};

/**
 * Scripts (backfill, ops tooling) are never started by the app, so they carry no
 * NODE_ENV of their own. They must opt in explicitly before touching a remote
 * protected database, and they must name the database they intend to open so a
 * URI without a path can never silently land on the driver default.
 */
const PRODUCTION_OPT_IN_ENV = 'ALLOW_PRODUCTION';

const hasProductionOptIn = (args = [], env = process.env) => (
  env[PRODUCTION_OPT_IN_ENV] === '1' || args.includes('--allow-production')
);

const assertScriptDatabaseTarget = (uri, { args = [], env = process.env } = {}) => {
  const target = parseMongoTarget(uri);
  if (!target.database) {
    throw makesGuardError(
      'The connection string must name a database explicitly; scripts never rely on the driver default.',
      'DATABASE_NAME_REQUIRED',
    );
  }
  const isRemoteProtected = productionDbNames(env).includes(target.database) && !isLoopbackHost(target.host);
  if (isRemoteProtected && !hasProductionOptIn(args, env)) {
    throw makesGuardError(
      `Refusing to open the production database "${target.database}" on ${target.host} without an explicit opt-in. `
      + 'Pass --allow-production (or ALLOW_PRODUCTION=1) when that is really what you mean.',
      'PRODUCTION_OPT_IN_REQUIRED',
    );
  }
  return { ...target, production: isRemoteProtected, optIn: isRemoteProtected && hasProductionOptIn(args, env) };
};

/**
 * Belt and braces for ops scripts: verify the database the driver actually
 * opened, not just the string that was parsed. Catches a URI whose database
 * path resolves differently (aliases, driver defaults, a copied URI with the
 * wrong tail) and a protected database reached without the opt-in.
 */
const assertConnectedScriptTarget = (connection, target = {}, { args = [], env = process.env } = {}) => {
  const database = connection && connection.name;
  const host = connection && connection.host;
  if (!database) return { host, database };

  if (target.database && database !== target.database) {
    throw makesGuardError(
      `The script asked for database "${target.database}" but the server opened "${database}"; refusing to write to an unverified target.`,
      'DATABASE_TARGET_MISMATCH',
    );
  }

  if (productionDbNames(env).includes(database) && !isLoopbackHost(host) && !hasProductionOptIn(args, env)) {
    throw makesGuardError(
      `Opened the production database "${database}" on ${host} without an explicit opt-in.`,
      'PRODUCTION_OPT_IN_REQUIRED',
    );
  }

  return { host, database };
};

module.exports = {
  parseMongoTarget,
  isLoopbackHost,
  assertSafeDatabase,
  assertConnectedDatabaseIsSafe,
  productionDbNames,
  developmentDbNames,
  hasProductionOptIn,
  assertScriptDatabaseTarget,
  assertConnectedScriptTarget,
  PRODUCTION_OPT_IN_ENV,
};
