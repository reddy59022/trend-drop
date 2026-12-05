// react-scripts injected react-app-polyfill/jsdom before every test file, which
// supplied fetch/Headers/Request/Response. jsdom itself has no fetch, so keep
// that behaviour explicitly.
require('whatwg-fetch');
