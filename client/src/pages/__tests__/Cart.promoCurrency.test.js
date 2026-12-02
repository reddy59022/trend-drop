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

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser } from '../../test-utils';
import { setPreferredCurrency } from '../../utils/helpers';
import Cart from '../Cart';

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm();
  setPreferredCurrency('EUR');
});

afterEach(() => { setPreferredCurrency('USD'); });

describe('Cart promo discount currency', () => {
  test('a USD promo discount is shown in the shopper currency', async () => {
    setCartStore({
      cart: [{ listingId: 'listing123', title: 'Linen coat', price: 100, currency: 'EUR', quantity: 1, thumbnail: '', available: 5 }],
    });
    api.get.mockResolvedValue({ data: {} });
    // $10 off, reported in the currency the promo is authored in.
    api.validatePromo.mockResolvedValue({
      data: { valid: true, promo: { code: 'SAVE10', discountAmount: 10, discountCurrency: 'USD' } },
    });

    renderPage(<Cart />);

    const input = screen.getByPlaceholderText('Promo code');
    fireEvent.change(input, { target: { value: 'SAVE10' } });
    fireEvent.click(screen.getByRole('button', { name: /apply/i }));

    // $10 = €9.20 at 0.92 — not €10.
    await waitFor(() => expect(screen.getAllByText(/Save €9\.20/).length).toBeGreaterThan(0));
    expect(screen.queryByText(/Save €10\.00/)).not.toBeInTheDocument();
  });
});
