import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({ __esModule: true, Elements: ({ children }) => <div>{children}</div> }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});
jest.mock('browser-image-compression', () => ({ __esModule: true, default: jest.fn(async (f) => f) }));

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser, sampleListing } from '../../test-utils';

import VerifyEmail from '../VerifyEmail';

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  const auth = setAuth(null);
  auth.setAuthenticatedSession = jest.fn();
  setThemeStore();
  setCartStore();
  setConfirm();
  jest.useRealTimers();
});

describe('VerifyEmail page', () => {
  test('shows verifying state then success when the token verifies', async () => {
    api.post.mockResolvedValue({ data: { token: 'tok', user: { email: 'a@b.com' } } });
    renderPage(<VerifyEmail />, { route: '/verify-email?token=abc' });
    expect(screen.getByText('Verifying Email')).toBeInTheDocument();
    expect(await screen.findByText('Verified!')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith('/auth/verify-email', { token: 'abc' });
    expect(globalThis.__tdAuth.setAuthenticatedSession).toHaveBeenCalledWith({ token: 'tok', user: { email: 'a@b.com' } });
  });

  test('missing token shows verification-failed guidance', async () => {
    renderPage(<VerifyEmail />, { route: '/verify-email' });
    expect(await screen.findByText('Verification Failed')).toBeInTheDocument();
    expect(screen.getByText(/No verification token found/)).toBeInTheDocument();
  });

  test('rejected token shows the server message', async () => {
    api.post.mockRejectedValue({ response: { data: { message: 'Link expired' } } });
    renderPage(<VerifyEmail />, { route: '/verify-email?token=bad' });
    expect(await screen.findByText('Verification Failed')).toBeInTheDocument();
    expect(screen.getByText('Link expired')).toBeInTheDocument();
  });

  test('lets a stuck visitor resend the verification email', async () => {
    api.post.mockImplementation((url) => {
      if (url === '/auth/verify-email') return Promise.reject({ response: { data: { message: 'Link expired' } } });
      return Promise.resolve({ data: { message: 'Verification email resent.' } });
    });
    renderPage(<VerifyEmail />, { route: '/verify-email?token=expired' });
    await screen.findByText('Verification Failed');

    fireEvent.change(screen.getByLabelText(/email address/i), { target: { value: 'lost@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /resend verification email/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/auth/resend-verification', { email: 'lost@example.com' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/verification email sent/i);
  });

  test('refuses to resend without a usable email address', async () => {
    api.post.mockImplementation((url) => {
      if (url === '/auth/verify-email') return Promise.reject({ response: { data: { message: 'Link expired' } } });
      return Promise.resolve({ data: {} });
    });
    renderPage(<VerifyEmail />, { route: '/verify-email?token=expired' });
    await screen.findByText('Verification Failed');

    fireEvent.change(screen.getByLabelText(/email address/i), { target: { value: 'not-an-email' } });
    fireEvent.click(screen.getByRole('button', { name: /resend verification email/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/email address you registered with/i);
    expect(api.post).not.toHaveBeenCalledWith('/auth/resend-verification', expect.anything());
  });
});
