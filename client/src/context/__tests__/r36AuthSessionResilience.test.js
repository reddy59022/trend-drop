/**
 * R36 — a transient /auth/me failure must not silently sign the user out.
 *
 * AuthContext.loadUser() cleared the stored token on ANY error, including a
 * network blip, offline start or a 5xx during a cold start. The user was
 * silently logged out (token deleted from localStorage) and had to sign in
 * again. Only an authentication failure (401/403) proves the session is dead.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn() },
}));
jest.mock('../../services/native', () => ({
  isNative: () => false,
  platform: () => 'web',
}));

import api from '../../services/api';
import { AuthProvider, useAuth } from '../AuthContext';

const Probe = () => {
  const { loading, user } = useAuth();
  return <div data-testid="auth-state">{loading ? 'loading' : user ? 'signed-in' : 'signed-out'}</div>;
};

beforeEach(() => {
  localStorage.clear();
  api.get.mockReset();
});

test('R36.35 a network error keeps the stored session instead of deleting the token', async () => {
  localStorage.setItem('token', 'valid-token');
  api.get.mockRejectedValue(new Error('Network Error'));

  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );

  await waitFor(() => expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-out'));
  // The token must survive so a reload / retry can restore the session.
  expect(localStorage.getItem('token')).toBe('valid-token');
});

test('R36.36 a 5xx keeps the stored session instead of deleting the token', async () => {
  localStorage.setItem('token', 'valid-token');
  api.get.mockRejectedValue({ response: { status: 503 } });

  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );

  await waitFor(() => expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-out'));
  expect(localStorage.getItem('token')).toBe('valid-token');
});

test('R36.37 a 401 clears the dead session', async () => {
  localStorage.setItem('token', 'expired-token');
  api.get.mockRejectedValue({ response: { status: 401 } });

  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );

  await waitFor(() => expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-out'));
  expect(localStorage.getItem('token')).toBeNull();
});

test('R36.38 a successful /auth/me restores the session', async () => {
  localStorage.setItem('token', 'valid-token');
  api.get.mockResolvedValue({ data: { _id: 'u1', name: 'R36' } });

  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );

  await waitFor(() => expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-in'));
  expect(localStorage.getItem('token')).toBe('valid-token');
});
