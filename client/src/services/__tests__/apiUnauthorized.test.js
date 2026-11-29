import { isSessionExpired } from '../api';

/**
 * The global 401 handler redirects to /login. That is correct for an expired
 * session and wrong for a guest: a signed-out visitor calling an account
 * endpoint got bounced to login, which made the public cart (and guest
 * checkout) unreachable.
 */
describe('isSessionExpired', () => {
  test('a 401 on a request that carried a session is an expiry', () => {
    expect(isSessionExpired({ response: { status: 401 }, config: { __tdHadToken: true } })).toBe(true);
  });

  test('a 401 on a tokenless request is not an expiry', () => {
    expect(isSessionExpired({ response: { status: 401 }, config: { __tdHadToken: false } })).toBe(false);
    expect(isSessionExpired({ response: { status: 401 }, config: {} })).toBe(false);
    expect(isSessionExpired({ response: { status: 401 } })).toBe(false);
  });

  test('other failures never count as an expiry', () => {
    expect(isSessionExpired({ response: { status: 403 }, config: { __tdHadToken: true } })).toBe(false);
    expect(isSessionExpired({ response: { status: 500 }, config: { __tdHadToken: true } })).toBe(false);
    expect(isSessionExpired(new Error('network'))).toBe(false);
    expect(isSessionExpired(undefined)).toBe(false);
  });
});
