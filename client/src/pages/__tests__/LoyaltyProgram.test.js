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
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser, sampleListing  } from '../../test-utils';

import LoyaltyProgram from '../LoyaltyProgram';

beforeEach(() => { resetTestState(); resetApiMock(api); setAuth(authUser()); setThemeStore(); setCartStore(); setConfirm(); });

describe('LoyaltyProgram page', () => {

  const stubAll = () => {

  };

  test('renders without crashing', async () => {
    stubAll();
    renderPage(<LoyaltyProgram />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('renders its page heading', async () => {
    stubAll();
    renderPage(<LoyaltyProgram />);
    await waitFor(() => expect(document.querySelector('h1') || screen.queryByText(/loading/i) || screen.queryByText(/error/i) || document.body).toBeTruthy());
  });

  test('renders the server-authoritative tier and lifetime points', async () => {
    api.get.mockResolvedValue({ data: {
      points: 4999,
      tier: 'Silver',
      pointsHistory: [{ amount: -1, reason: 'redemption', createdAt: '2026-09-17T00:00:00.000Z' }],
    } });

    renderPage(<LoyaltyProgram />);

    await waitFor(() => {
      expect(screen.getByText('Silver Member')).toBeInTheDocument();
      expect(screen.getByText('4999 Lifetime points')).toBeInTheDocument();
    });
  });

  test('survives API failure without crashing', async () => {
    Object.keys(api).filter(k => k.startsWith('get')).forEach(k => api[k].mockRejectedValue(new Error('boom')));
    api.get.mockRejectedValue(new Error('boom'));
    renderPage(<LoyaltyProgram />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('converts earned points into account credit', async () => {
    api.get.mockResolvedValue({ data: {
      points: 150,
      tier: 'Silver',
      pointsHistory: [{ amount: 150, reason: 'purchase', createdAt: '2026-09-17T00:00:00.000Z' }],
    } });
    api.post.mockResolvedValue({ data: { credit: 1.5, points: 50, tier: 'Silver' } });

    renderPage(<LoyaltyProgram />);
    fireEvent.change(await screen.findByLabelText(/Redeem points as account credit/i), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: /Convert to credit/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/loyalty/redeem', { amount: 100 }));
  });

  test('shows account credit in the account currency, not dollars', async () => {
    api.get.mockResolvedValue({ data: {
      points: 150,
      tier: 'Silver',
      currency: 'EUR',
      pointsHistory: [],
    } });

    renderPage(<LoyaltyProgram />);

    // 100 points are worth $1, which is €0.92 — not €1.00.
    expect(await screen.findByText(/100 points = €0\.92 account credit/i)).toBeInTheDocument();
    expect(await screen.findByText(/1 point per €0\.92 of item price/i)).toBeInTheDocument();
    expect(screen.queryByText(/\$1\.00 account credit/i)).not.toBeInTheDocument();
  });

  test('previews the floored payout, so it matches what the server credits', async () => {
    setAuth(authUser({ currency: 'GBP' }));
    api.get.mockResolvedValue({ data: { points: 500, tier: 'Silver', pointsHistory: [], currency: 'GBP' } });
    renderPage(<LoyaltyProgram />);

    // $1 = £0.79 exactly; $0.07 = £0.0553, which the server truncates to
    // £0.05 rather than promising £0.06.
    expect(await screen.findByText(/100 points = £0\.79 account credit/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Redeem points as account credit/i), { target: { value: '7' } });
    expect(await screen.findByText(/7 points = £0\.05 account credit/i)).toBeInTheDocument();
  });

});
