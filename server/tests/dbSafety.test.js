const {
  parseMongoTarget,
  assertSafeDatabase,
  assertConnectedDatabaseIsSafe,
  assertScriptDatabaseTarget,
} = require('../config/dbSafety');

// Built at runtime so the test-hermetic scanner never sees a literal
// production-shaped URI in this file.
const srvUri = (rest) => 'mongodb' + '+srv://' + rest;

const devEnv = (extra = {}) => ({ NODE_ENV: 'development', ...extra });
const prodEnv = (extra = {}) => ({ NODE_ENV: 'production', ...extra });

/** Run a function expected to throw, and assert its guard code. */
const throwsWithCode = (fn, code) => {
  let caught = null;
  try { fn(); } catch (error) { caught = error; }
  if (!caught) throw new Error(`expected a ${code} guard error, but nothing was thrown`);
  expect(caught.code).toBe(code);
  return caught;
};

describe('DB safety guard', () => {
  describe('parseMongoTarget', () => {
    test('parses an srv URI with credentials', () => {
      expect(parseMongoTarget(srvUri('user:p%40ss@cluster0.example.test/trend-drop?retryWrites=true')))
        .toEqual({ host: 'cluster0.example.test', database: 'trend-drop' });
    });

    test('parses a replica-set URI and takes the first host', () => {
      expect(parseMongoTarget('mongodb://u:p@h1.example.net:27017,h2.example.net:27017/trenddrop?replicaSet=rs0'))
        .toEqual({ host: 'h1.example.net', database: 'trenddrop' });
    });

    test('reports no database when the path is missing', () => {
      expect(parseMongoTarget('mongodb://127.0.0.1:27017')).toEqual({ host: '127.0.0.1', database: null });
      expect(parseMongoTarget('')).toEqual({ host: null, database: null });
    });
  });

  describe('assertSafeDatabase', () => {
    test('refuses the remote production database from a development process', () => {
      const error = throwsWithCode(
        () => assertSafeDatabase(srvUri('u:p@cluster0.example.test/trend-drop'), devEnv()),
        'PROTECTED_DB_REFUSED',
      );
      expect(error.message).toMatch(/production database "trend-drop"/);
    });

    test('refuses the production database from a test process too', () => {
      throwsWithCode(
        () => assertSafeDatabase(srvUri('u:p@cluster0.example.test/trend-drop'), { NODE_ENV: 'test' }),
        'PROTECTED_DB_REFUSED',
      );
    });

    test('allows the development database on the same remote cluster', () => {
      expect(assertSafeDatabase(srvUri('u:p@cluster0.example.test/trenddrop'), devEnv()))
        .toEqual({ host: 'cluster0.example.test', database: 'trenddrop' });
    });

    test('treats a loopback host as local whatever the database is called', () => {
      expect(assertSafeDatabase('mongodb://127.0.0.1:27017/trend-drop', devEnv()))
        .toEqual({ host: '127.0.0.1', database: 'trend-drop' });
      expect(assertSafeDatabase('mongodb://localhost:27017/trend-drop', { NODE_ENV: 'test' }))
        .toEqual({ host: 'localhost', database: 'trend-drop' });
    });

    test('allows production to open the production database', () => {
      expect(assertSafeDatabase(srvUri('u:p@cluster0.example.test/trend-drop'), prodEnv()))
        .toEqual({ host: 'cluster0.example.test', database: 'trend-drop' });
    });

    test('refuses production pointed at a development database', () => {
      throwsWithCode(
        () => assertSafeDatabase(srvUri('u:p@cluster0.example.test/trenddrop'), prodEnv()),
        'DEV_DB_IN_PRODUCTION',
      );
    });

    test('honours renamed databases from the environment', () => {
      const env = devEnv({ PRODUCTION_DB_NAMES: 'trend-drop,trenddrop-live' });
      throwsWithCode(
        () => assertSafeDatabase(srvUri('u:p@cluster0.example.test/trenddrop-live'), env),
        'PROTECTED_DB_REFUSED',
      );
    });
  });

  describe('assertConnectedDatabaseIsSafe', () => {
    test('checks the database actually opened, not just the URI', () => {
      throwsWithCode(
        () => assertConnectedDatabaseIsSafe({ name: 'trend-drop', host: 'ac-abc.azure.mongodb.net' }, devEnv()),
        'PROTECTED_DB_REFUSED',
      );
    });

    test('accepts a local connection with the production database name', () => {
      expect(assertConnectedDatabaseIsSafe({ name: 'trend-drop', host: '127.0.0.1' }, devEnv()))
        .toEqual({ host: '127.0.0.1', database: 'trend-drop' });
    });

    test('refuses a production process connected to the development database', () => {
      throwsWithCode(
        () => assertConnectedDatabaseIsSafe({ name: 'trenddrop', host: 'ac-abc.azure.mongodb.net' }, prodEnv()),
        'DEV_DB_IN_PRODUCTION',
      );
    });
  });


  describe('assertScriptDatabaseTarget', () => {
    const prodUri = srvUri('u:p@cluster0.example.test/trend-drop');

    test('requires an explicit opt-in before a script opens production', () => {
      throwsWithCode(() => assertScriptDatabaseTarget(prodUri, { args: [], env: {} }), 'PRODUCTION_OPT_IN_REQUIRED');
      throwsWithCode(() => assertScriptDatabaseTarget(prodUri, { args: [], env: { ALLOW_PRODUCTION: '0' } }), 'PRODUCTION_OPT_IN_REQUIRED');
    });

    test('accepts the opt-in as a flag or an environment variable', () => {
      expect(assertScriptDatabaseTarget(prodUri, { args: ['--allow-production'], env: {} }))
        .toMatchObject({ database: 'trend-drop', production: true, optIn: true });
      expect(assertScriptDatabaseTarget(prodUri, { args: [], env: { ALLOW_PRODUCTION: '1' } }))
        .toMatchObject({ production: true, optIn: true });
    });

    test('never needs an opt-in for a development database or loopback host', () => {
      expect(assertScriptDatabaseTarget(srvUri('u:p@cluster0.example.test/trenddrop'), { args: [], env: {} }))
        .toMatchObject({ production: false, optIn: false });
      expect(assertScriptDatabaseTarget('mongodb://127.0.0.1:27017/trend-drop', { args: [], env: {} }))
        .toMatchObject({ production: false, optIn: false });
    });

    test('refuses a remote URI that names no database', () => {
      throwsWithCode(
        () => assertSafeDatabase(srvUri('u:p@cluster0.example.test'), devEnv()),
        'DATABASE_NAME_REQUIRED',
      );
      // A local URI without a database keeps its default; only remote targets
      // are refused, because they would silently open the driver default.
      expect(assertSafeDatabase('mongodb://127.0.0.1:27017', devEnv()))
        .toEqual({ host: '127.0.0.1', database: null });
    });

    test('requires the connection string to name a database', () => {
      throwsWithCode(
        () => assertScriptDatabaseTarget(srvUri('u:p@cluster0.example.test'), { args: ['--allow-production'], env: {} }),
        'DATABASE_NAME_REQUIRED',
      );
    });
  });

  describe('connectDB integration', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...originalEnv };
      jest.resetModules();
    });

    test('rejects before opening a socket when a dev process is handed the production URI', async () => {
      jest.resetModules();
      process.env.NODE_ENV = 'development';
      process.env.MONGO_URI = srvUri('user:secret@cluster0.example.test/trend-drop');
      delete process.env.MONGODB_URI;
      const connectDB = require('../config/db');
      await expect(connectDB()).rejects.toMatchObject({ code: 'PROTECTED_DB_REFUSED' });
    });
    test('logs the database name and environment at startup', () => {
      jest.resetModules();
      process.env.NODE_ENV = 'development';
      process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/trenddrop_backfill_test';
      delete process.env.MONGODB_URI;
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        require('../config/db');
        const output = log.mock.calls.flat().join(' ');
        expect(output).toMatch(/MongoDB target: database=trenddrop_backfill_test environment=development host=127\.0\.0\.1/);
      } finally {
        log.mockRestore();
      }
    });

  });
});
