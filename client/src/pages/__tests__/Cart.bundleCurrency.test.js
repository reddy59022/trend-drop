import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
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

import api, { applyBundleDiscount } from '../../services/api';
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

describe('Cart bundle discount currency', () => {
  test('a USD bundle discount is shown in the shopper currency, not the cart currency', async () => {
    setCartStore({
      cart: [
        { listingId: 'listing123', title: 'Linen coat', price: 100, currency: 'EUR', quantity: 1, thumbnail: '', available: 5 },
        { listingId: 'listing456', title: 'Wool scarf', price: 50, currency: 'EUR', quantity: 1, thumbnail: '', available: 5 },
      ],
    });
    api.get.mockResolvedValue({ data: {} });
    // Bundle values are authored in USD: $15 off a mixed-currency cart.
    applyBundleDiscount.mockResolvedValue({
      data: {
        discounts: [{ ruleName: 'Two-for-less', discountAmount: 15, discountCurrency: 'USD', discountPercent: 10 }],
        totalBundleDiscount: 15,
      },
    });

    renderPage(<Cart />);

    // $15 = €13.80 at 0.92 — the cart is priced in EUR, so treating the USD
    // discount as euros would overstate the saving.
    await waitFor(() => expect(screen.getByText(/Total Bundle Savings: -€13\.80/)).toBeInTheDocument());
    expect(screen.getByText(/Two-for-less: -€13\.80/)).toBeInTheDocument();
    expect(screen.queryByText(/Total Bundle Savings: -€15\.00/)).not.toBeInTheDocument();
  });
});
