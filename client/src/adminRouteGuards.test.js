/**
 * Admin surfaces must be role-guarded in the router, not merely hidden from the
 * nav. /admin had requiredRole but /fraud-protection — the platform fraud
 * console — was wrapped in a login-only ProtectedRoute, so any signed-in
 * shopper could open it and load the fraud configuration.
 */
const fs = require('fs');
const path = require('path');

const appPath = path.join(__dirname, 'App.js');
const APP_SOURCE = fs.readFileSync(fs.existsSync(appPath) ? appPath : appPath.replace(/\.js$/, '.jsx'), 'utf8');

const routeLine = (routePath) => {
  const line = APP_SOURCE.split('\n').find((l) => l.includes(`path="${routePath}"`));
  expect(line).toBeTruthy();
  return line;
};

describe('admin route guards', () => {
  test.each([
    ['/admin', 'AdminPage'],
    ['/admin/legal', 'LegalAdminPage'],
    ['/fraud-protection', 'FraudProtectionPage'],
  ])('%s is behind an admin role check', (routePath, page) => {
    const line = routeLine(routePath);
    expect(line).toContain(`<${page} />`);
    expect(line).toMatch(/requiredRole=\{?"?(admin|\[)/);
  });
});
