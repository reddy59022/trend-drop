import '@testing-library/jest-dom';
import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock } from '../../test-utils';
import { setPreferredCurrency } from '../../utils/helpers';
import Search from '../Search';

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(null);
  setThemeStore();
  setCartStore();
  setConfirm();
  setPreferredCurrency('USD');
});

afterEach(() => { setPreferredCurrency('USD'); });

const primeSearch = () => {
  api.get.mockImplementation((url) => {
    if (String(url).includes('/listings')) return Promise.resolve({ data: { listings: [], pagination: { total: 0 } } });
    return Promise.resolve({ data: [] });
  });
  api.getSearchBrands.mockResolvedValue({ data: [] });
  api.getSearchColors.mockResolvedValue({ data: [] });
  api.getSearchSizes.mockResolvedValue({ data: [] });
};

const listingsUrl = () => {
  const call = api.get.mock.calls.find(([url]) => String(url).includes('/listings?'));
  return call ? String(call[0]) : null;
};

describe('Search price filter currency', () => {
  test('sends the shopper display currency with the price filter', async () => {
    setPreferredCurrency('EUR');
    primeSearch();

    render(<MemoryRouter initialEntries={['/search?minPrice=100']}><Search /></MemoryRouter>);

    await waitFor(() => expect(listingsUrl()).not.toBeNull());
    const url = listingsUrl();
    expect(url).toContain('minPrice=100');
    expect(url).toContain('priceCurrency=EUR');
  });

  test('a zero-decimal display currency is sent as-is', async () => {
    setPreferredCurrency('JPY');
    primeSearch();

    render(<MemoryRouter initialEntries={['/search?maxPrice=15000']}><Search /></MemoryRouter>);

    await waitFor(() => expect(listingsUrl()).not.toBeNull());
    expect(listingsUrl()).toContain('priceCurrency=JPY');
  });
});
