// Release gate setup: tell the shared local setup to read the in-memory MongoDB
// URI written by jest.globalSetup.js instead of connecting to localhost.
process.env.RELEASE_MEMORY_DB = '1';
require('./setup');
