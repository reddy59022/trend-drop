// Guards for the ops scripts in scripts/.
//
// Two layers:
//  1. a structural audit: any script that opens MongoDB must run the target
//     guard before connecting and re-check the connection afterwards, so a new
//     script cannot quietly skip the pattern;
//  2. behavioural checks: the scripts refuse a protected production database
//     (and a URI with no database name) with exit 2 before any socket opens.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  assertConnectedScriptTarget,
} = require('../config/dbSafety');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPTS_DIR = path.join(ROOT, 'scripts');
const PROD_URI = 'mongodb://user:pass@cluster0.example.test/trend-drop';

const readScript = (name) => fs.readFileSync(path.join(SCRIPTS_DIR, name), 'utf8');

const runScript = (name, args, env) => spawnSync(
  process.execPath,
  [path.join(SCRIPTS_DIR, name), ...args],
  {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      MONGO_URI: PROD_URI,
      MONGODB_URI: '',
      ...env,
    },
    encoding: 'utf8',
    timeout: 20000,
  },
);

describe('scripts/ database guard audit', () => {
  const scriptFiles = fs.readdirSync(SCRIPTS_DIR).filter((file) => file.endsWith('.js'));

  // Only files that actually open a MongoDB connection; the static scanners and
  // screenshot helpers in scripts/ must never need the guard.
  const dbScripts = scriptFiles.filter((file) => {
    const text = readScript(file);
    return /mongoose\.connect|new\s+MongoClient|MongoClient\.connect/.test(text);
  });

  test('finds the scripts that connect to MongoDB', () => {
    expect(dbScripts.sort()).toEqual([
      'backfill-transaction-seller-address.js',
      'migrate-listing-placeholders.js',
      'reset-test-data.js',
    ]);
  });

  test.each(dbScripts)('%s runs the target guard before connecting', (file) => {
    const text = readScript(file);
    expect(text).toMatch(/assertScriptDatabaseTarget/);
    expect(text.indexOf('assertScriptDatabaseTarget')).toBeLessThan(
      text.indexOf('.connect('),
    );
  });

  test.each(dbScripts)('%s re-checks the database that was actually opened', (file) => {
    const text = readScript(file);
    // Match the call on the live connection, not the import at the top of the
    // file: it must run after the connection is opened.
    const call = text.indexOf('assertConnectedScriptTarget(connected.connection');
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(text.indexOf('mongoose.connect('));
  });
});

describe('ops scripts refuse a production target without opt-in', () => {
  test('backfill: protected production URI, no opt-in', () => {
    const result = runScript('backfill-transaction-seller-address.js', [], {});
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Refusing to run: .*explicit opt-in/);
    expect(result.stdout).not.toMatch(/Connected\./);
  });

  test('backfill: --apply does not bypass the refusal', () => {
    const result = runScript('backfill-transaction-seller-address.js', ['--apply'], {});
    expect(result.status).toBe(2);
    expect(result.stdout).not.toMatch(/Connected\./);
  });

  test('migration: protected production URI, no opt-in', () => {
    const result = runScript('migrate-listing-placeholders.js', ['--apply'], {});
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Refusing to run: .*explicit opt-in/);
    expect(result.stdout).not.toMatch(/Listings scanned/);
  });

  test('migration: honours MONGODB_URI as well as MONGO_URI', () => {
    const result = runScript('migrate-listing-placeholders.js', [], {
      MONGO_URI: '', // an exported-but-empty MONGO_URI must not mask the fallback
      MONGODB_URI: PROD_URI,
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Refusing to run: .*explicit opt-in/);
  });

  test.each([
    ['backfill-transaction-seller-address.js', []],
    ['migrate-listing-placeholders.js', ['--apply']],
  ])('%s refuses a remote URI that names no database', (file, args) => {
    const result = runScript(file, args, {
      MONGO_URI: 'mongodb://user:pass@cluster0.example.test',
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/must name a database/);
  });
});

describe('assertConnectedScriptTarget', () => {
  const opts = { args: [], env: { NODE_ENV: 'test' } };

  test('accepts the database the guard approved', () => {
    const target = { database: 'trenddrop', host: 'cluster0.invalid.mongodb.net' };
    expect(assertConnectedScriptTarget(
      { name: 'trenddrop', host: 'cluster0.invalid.mongodb.net' },
      target,
      opts,
    )).toEqual({ host: 'cluster0.invalid.mongodb.net', database: 'trenddrop' });
  });

  test('refuses when the opened database is not the approved one', () => {
    const target = { database: 'trenddrop', host: 'cluster0.invalid.mongodb.net' };
    expect(() => assertConnectedScriptTarget(
      { name: 'trend-drop', host: 'cluster0.invalid.mongodb.net' },
      target,
      opts,
    )).toThrow(/DATABASE_TARGET_MISMATCH|opened "trend-drop"/);
  });

  test('refuses a protected database opened without opt-in', () => {
    expect(() => assertConnectedScriptTarget(
      { name: 'trend-drop', host: 'cluster0.invalid.mongodb.net' },
      { database: 'trend-drop', host: 'cluster0.invalid.mongodb.net' },
      opts,
    )).toThrow(/explicit opt-in/);
  });

  test('allows a protected database when the opt-in is present', () => {
    expect(assertConnectedScriptTarget(
      { name: 'trend-drop', host: 'cluster0.invalid.mongodb.net' },
      { database: 'trend-drop', host: 'cluster0.invalid.mongodb.net' },
      { args: ['--allow-production'], env: { NODE_ENV: 'test' } },
    )).toMatchObject({ database: 'trend-drop' });
  });

  test('exempts loopback whatever the database is called', () => {
    expect(assertConnectedScriptTarget(
      { name: 'trend-drop', host: '127.0.0.1' },
      { database: 'trend-drop', host: '127.0.0.1' },
      opts,
    )).toMatchObject({ database: 'trend-drop' });
  });
});
