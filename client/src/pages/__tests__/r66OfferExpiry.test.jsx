import '@testing-library/jest-dom';
import React from 'react';
import { screen, fireEvent, act } from '@testing-library/react';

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

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser } from '../../test-utils';

import Offers from '../Offers';

const baseOffer = (overrides = {}) => ({
  _id: 'offer1',
  status: 'pending',
  amount: 40,
  currency: 'USD',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  listing: { _id: 'listing123', title: 'Linen Coat', images: [] },
  buyer: { _id: 'buyer1', name: 'Buyer' },
  seller: { _id: 'seller1', name: 'Seller' },
  ...overrides,
});

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
  api.get.mockResolvedValue({ data: [] });
});

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
};

describe('Offers expiry while the page is open', () => {
  test('an offer that lapses while the page is open stops offering Accept/Counter', async () => {
    jest.useFakeTimers();
    api.get.mockImplementation((url) => (
      url === '/offers/received'
        ? Promise.resolve({ data: [baseOffer({ expiresAt: new Date(Date.now() + 5000).toISOString() })] })
        : Promise.resolve({ data: [] })
    ));

    renderPage(<Offers />);
    await flush();

    expect(screen.getByRole('button', { name: /^accept$/i })).toBeInTheDocument();

    // The buyer's 5-second window passes, then the page's refresh tick fires.
    act(() => { jest.advanceTimersByTime(31_000); });

    expect(screen.queryByRole('button', { name: /^accept$/i })).toBeNull();
    expect(screen.getByText(/Expired - send a new offer/i)).toBeInTheDocument();

    // Restore real timers before the shared test teardown runs its async act().
    jest.useRealTimers();
  });
});

describe('Offers purchase window label', () => {
  test('an accepted offer with 20 minutes left says 20m, not 0h', async () => {
    const acceptedUntil = new Date(Date.now() + 20 * 60 * 1000).toISOString();
    api.get.mockImplementation((url) => (
      url === '/offers/sent'
        ? Promise.resolve({ data: [baseOffer({ status: 'accepted', acceptedPrice: 40, acceptedUntil })] })
        : Promise.resolve({ data: [] })
    ));

    renderPage(<Offers />);
    fireEvent.click(await screen.findByRole('button', { name: /Sent \(/i }));

    expect(await screen.findByText(/20m remaining/i)).toBeInTheDocument();
    expect(screen.queryByText(/0h remaining/i)).toBeNull();
  });
});
