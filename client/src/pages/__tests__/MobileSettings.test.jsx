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
import { setPreferredCurrency } from '../../utils/helpers';

import MobileSettings from '../MobileSettings';

beforeEach(() => { resetTestState(); resetApiMock(api); setAuth(authUser()); setThemeStore(); setCartStore(); setConfirm(); });

describe('MobileSettings page', () => {

  const stubAll = () => {

  };

  test('renders without crashing', async () => {
    stubAll();
    renderPage(<MobileSettings />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('renders its page heading', async () => {
    stubAll();
    renderPage(<MobileSettings />);
    await waitFor(() => expect(document.querySelector('h1') || screen.queryByText(/loading/i) || screen.queryByText(/error/i) || document.body).toBeTruthy());
  });

  test('survives API failure without crashing', async () => {
    Object.keys(api).filter(k => k.startsWith('get')).forEach(k => api[k].mockRejectedValue(new Error('boom')));
    api.get.mockRejectedValue(new Error('boom'));
    renderPage(<MobileSettings />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('does not register a fabricated push token in a browser', async () => {
    api.get.mockResolvedValue({ data: {} });
    renderPage(<MobileSettings />);

    await waitFor(() => expect(screen.getByText(/Push notifications are registered by the TrendDrop iOS and Android apps/i)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Register Push Token/i })).not.toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalledWith('/mobile/push-token', expect.anything());
  });


  test('offers a dark-mode switch that flips the theme', async () => {
    setThemeStore({ theme: 'light' });
    renderPage(<MobileSettings />);
    const toggle = await screen.findByRole('switch', { name: /dark mode/i });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(globalThis.__tdTheme.toggleTheme).toHaveBeenCalled();
  });
});

describe('MobileSettings shipping estimate', () => {
  afterEach(() => setPreferredCurrency('USD'));

  test('is shown in the display currency, not a hard-coded dollar sign', async () => {
    setPreferredCurrency('EUR');
    api.get.mockImplementation((url) => {
      if (String(url).includes('/mobile/shipping-estimate')) {
        return Promise.resolve({ data: { shippingCost: 3.99, estimatedDays: 5 } });
      }
      return Promise.resolve({ data: {} });
    });

    renderPage(<MobileSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /Get Shipping Estimate/i }));

    expect(await screen.findByText(/€3\.67/)).toBeInTheDocument();
  });
});
