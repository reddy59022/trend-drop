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

import Search from '../Search';

beforeEach(() => { resetTestState(); resetApiMock(api); setAuth(null); setThemeStore(); setCartStore(); setConfirm(); });

const primeSearch = () => {
  api.get.mockImplementation((url) => {
    if (String(url).includes('/listings')) return Promise.resolve({ data: { listings: [sampleListing()], pagination: { total: 1 } } });
    return Promise.resolve({ data: [] });
  });
  api.getSearchBrands.mockResolvedValue({ data: ['Nike', 'Adidas'] });
  api.getSearchColors.mockResolvedValue({ data: ['Red'] });
  api.getSearchSizes.mockResolvedValue({ data: [{ size: 'M' }] });
};

describe('Search page market scope', () => {
  const emptyMarket = (country) => ({
    data: { totalListings: 0, totalSellers: 0, categories: [], marketScope: { countryScoped: true, country } },
  });

  test('explains an empty market instead of blaming the filters', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).includes('marketplace-stats')) return Promise.resolve(emptyMarket('GB'));
      if (String(url).includes('/listings')) return Promise.resolve({ data: { listings: [], pagination: { total: 0 } } });
      return Promise.resolve({ data: [] });
    });

    renderPage(<Search />);

    expect(await screen.findByRole('heading', { name: /United Kingdom has no listings yet/i })).toBeInTheDocument();
    expect(screen.queryByText('No items found')).not.toBeInTheDocument();
    // Pointing at "browse all" when the whole market is empty sends the shopper
    // in a circle.
    expect(screen.queryByRole('button', { name: /Browse all listings/i })).not.toBeInTheDocument();
  });

  test('keeps the normal empty state when the market has stock but the search matched nothing', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).includes('marketplace-stats')) {
        return Promise.resolve({ data: { totalListings: 40, totalSellers: 3, categories: [{ name: 'Women', count: 5 }], marketScope: { countryScoped: true, country: 'US' } } });
      }
      if (String(url).includes('/listings')) return Promise.resolve({ data: { listings: [], pagination: { total: 0 } } });
      return Promise.resolve({ data: [] });
    });

    renderPage(<Search />, { route: '/search?q=nonexistent' });

    expect(await screen.findByText('No items found')).toBeInTheDocument();
    expect(screen.queryByText(/has no listings yet/i)).not.toBeInTheDocument();
  });
});

describe('Search page', () => {
  test('renders results, sort control and filter toggle', async () => {
    primeSearch();
    renderPage(<Search />, { route: '/search?q=jacket' });
    expect(await screen.findByText(/Results for/)).toBeInTheDocument();
    expect(screen.getByText('Vintage Denim Jacket')).toBeInTheDocument();
    expect(screen.getByRole('combobox')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Filters/ })[0]).toBeInTheDocument();
  });
  test('changing sort triggers a refetch with the new sort value', async () => {
    primeSearch();
    renderPage(<Search />);
    await screen.findByText('Vintage Denim Jacket');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'price_low' } });
    await waitFor(() => {
      const calls = api.get.mock.calls.map((c) => String(c[0]));
      expect(calls.some((u) => u.includes('sort=price_low'))).toBe(true);
    });
  });
  test('a deep link to page two loads page two results', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).includes('marketplace-stats')) return Promise.resolve({ data: { totalListings: 40, totalSellers: 3, categories: [] } });
      if (String(url).includes('/listings')) {
        return Promise.resolve({ data: { listings: [sampleListing({ title: 'Second Page Item' })], pagination: { total: 40, totalPages: 2, currentPage: 2 } } });
      }
      return Promise.resolve({ data: [] });
    });

    renderPage(<Search />, { route: '/search?page=2' });

    expect(await screen.findByText('Second Page Item')).toBeInTheDocument();
    const calls = api.get.mock.calls.map((c) => String(c[0]));
    expect(calls.some((u) => /[?&]page=2(&|$)/.test(u))).toBe(true);
    expect(calls.some((u) => /[?&]page=1(&|$)/.test(u))).toBe(false);
  });

  test('the pager keeps the page it moved to in the URL', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).includes('marketplace-stats')) return Promise.resolve({ data: { totalListings: 40, totalSellers: 3, categories: [] } });
      if (String(url).includes('/listings')) {
        return Promise.resolve({ data: { listings: [sampleListing()], pagination: { total: 40, totalPages: 2, currentPage: 1 } } });
      }
      return Promise.resolve({ data: [] });
    });

    renderPage(<Search />, { route: '/search?category=Women' });
    fireEvent.click(await screen.findByRole('button', { name: 'Page 2' }));

    await waitFor(() => {
      const calls = api.get.mock.calls.map((c) => String(c[0]));
      expect(calls.some((u) => /[?&]page=2(&|$)/.test(u))).toBe(true);
    });
    // The filter the shopper applied must survive paging.
    const calls = api.get.mock.calls.map((c) => String(c[0]));
    expect(calls[calls.length - 1]).toContain('category=Women');
  });

  test('clear-all resets active filter chips', async () => {
    primeSearch();
    renderPage(<Search />, { route: '/search?category=Women' });
    await screen.findByText('Vintage Denim Jacket');
    expect(screen.getAllByRole('button', { name: /Filters/ })[0]).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /Clear All/ })[0]);
    await waitFor(() => {
      const calls = api.get.mock.calls.map((c) => String(c[0]));
      expect(calls[calls.length - 1]).not.toContain('category=Women');
    });
  });
});
