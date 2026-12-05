import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('./services/api');
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = () => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});

import api, { getWishlist, getSearchBrands, getSearchColors, getSearchSizes } from './services/api';
import {
  setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock,
  renderPage, renderPageWithRoute, authUser, sampleListing,
} from './test-utils';

import Wishlist from './pages/Wishlist';
import RecentlyViewed from './pages/RecentlyViewed';
import Closet from './pages/Closet';
import Search from './pages/Search';
import Offers from './pages/Offers';
import LoyaltyProgram from './pages/LoyaltyProgram';
import InventoryManagement from './pages/InventoryManagement';
import Notifications from './pages/Notifications';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
  api.getSearchBrands?.mockResolvedValue?.({ data: [] });
  getSearchBrands.mockResolvedValue({ data: [] });
  getSearchColors.mockResolvedValue({ data: [] });
  getSearchSizes.mockResolvedValue({ data: [] });
});

const failAll = (pattern = /.*/) => {
  api.get.mockImplementation((url) => {
    if (pattern.test(url)) return Promise.reject(new Error('boom'));
    return Promise.resolve({ data: [] });
  });
};

describe('D4P1 Wishlist load failure is not shown as an empty wishlist', () => {
  test('a failed load offers an error and a retry instead of "empty"', async () => {
    getWishlist.mockRejectedValueOnce(new Error('boom'));
    renderPage(<Wishlist />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|something went wrong|try again/i);
    expect(screen.queryByText(/your wishlist is empty/i)).not.toBeInTheDocument();

    getWishlist.mockResolvedValueOnce({ data: [{ listing: sampleListing() }] });
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Vintage Denim Jacket')).toBeInTheDocument();
  });
});

describe('D4P2 Closet load failure is not shown as an empty closet', () => {
  test('a failed load offers an error and a retry instead of "no items"', async () => {
    api.get.mockRejectedValueOnce(new Error('boom'));
    renderPageWithRoute(<Closet />, { route: '/closet/seller1', path: '/closet/:id' });

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
    expect(screen.queryByText(/no items in this closet yet/i)).not.toBeInTheDocument();

    api.get.mockResolvedValueOnce({ data: { listings: [sampleListing()], total: 1, totalPages: 1 } });
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Vintage Denim Jacket')).toBeInTheDocument();
  });
});

describe('D4P3 Search load failure is not shown as "no items found"', () => {
  test('a failed search offers an error and a retry', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/listings?')) return Promise.reject(new Error('boom'));
      return Promise.resolve({ data: {} });
    });
    renderPage(<Search />, { route: '/search?q=jacket' });

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
    expect(screen.queryByText(/no items found/i)).not.toBeInTheDocument();
  });
});

describe('D4P4 Offers load failure is not shown as "no offers"', () => {
  test('a failed load offers an error and a retry', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/offers/')) return Promise.reject(new Error('boom'));
      return Promise.resolve({ data: [] });
    });
    renderPage(<Offers />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
    expect(screen.queryByText(/no offers received/i)).not.toBeInTheDocument();
  });
});

describe('D4P5 Loyalty load failure does not render a zeroed account', () => {
  test('a failed load shows an error instead of "0 Lifetime points"', async () => {
    api.get.mockRejectedValueOnce(new Error('boom'));
    renderPage(<LoyaltyProgram />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
    expect(screen.queryByText(/0 lifetime points/i)).not.toBeInTheDocument();
  });
});

describe('D4P6 Inventory load failure does not render an empty table', () => {
  test('a failed load shows an error with a retry', async () => {
    api.get.mockRejectedValueOnce(new Error('boom'));
    renderPage(<InventoryManagement />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
  });
});

describe('D4P7 clearing recently-viewed history asks first', () => {
  test('declining the confirmation leaves the history untouched', async () => {
    api.get.mockResolvedValue({ data: { items: [sampleListing()] } });
    setConfirm(async () => false);
    renderPage(<RecentlyViewed />);

    fireEvent.click(await screen.findByRole('button', { name: /clear history/i }));
    await flush();
    expect(api.delete).not.toHaveBeenCalledWith('/recently-viewed/clear');
    expect(screen.getByText('Vintage Denim Jacket')).toBeInTheDocument();
  });
});

describe('D4P8 clearing recently-viewed history cannot be submitted twice', () => {
  test('a second click while the request is in flight does not fire again', async () => {
    api.get.mockResolvedValue({ data: { items: [sampleListing()] } });
    const pending = deferred();
    api.delete.mockReturnValue(pending.promise);
    renderPage(<RecentlyViewed />);

    const clear = await screen.findByRole('button', { name: /clear history/i });
    fireEvent.click(clear);
    fireEvent.click(clear);
    await flush();
    expect(api.delete).toHaveBeenCalledTimes(1);
    pending.resolve({ data: {} });
  });
});

describe('D4P9 accepting an offer cannot be submitted twice', () => {
  test('a double click sends one accept request', async () => {
    const offer = {
      _id: 'offer1', status: 'pending', amount: 20, currency: 'USD', createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), buyer: { name: 'Buyer' }, listing: sampleListing(),
    };
    api.get.mockImplementation((url) => Promise.resolve({ data: url === '/offers/received' ? [offer] : [] }));
    const pending = deferred();
    api.patch.mockReturnValue(pending.promise);
    renderPage(<Offers />);

    const accept = await screen.findByRole('button', { name: /accept/i });
    fireEvent.click(accept);
    fireEvent.click(accept);
    await flush();
    expect(api.patch).toHaveBeenCalledTimes(1);
    pending.resolve({ data: {} });
  });
});

describe('D4P10 syncing inventory cannot be submitted twice', () => {
  test('a double click posts one sync', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/inventory') {
        return Promise.resolve({
          data: [{ _id: 'inv1', quantity: 3, listing: { _id: 'listing123', title: 'Jacket' } }],
        });
      }
      return Promise.resolve({ data: [] });
    });
    const pending = deferred();
    api.post.mockReturnValue(pending.promise);
    renderPage(<InventoryManagement />);

    const open = await screen.findByRole('button', { name: /sync inventory/i });
    fireEvent.click(open);
    const start = await screen.findByRole('button', { name: /start sync/i });
    fireEvent.click(start);
    fireEvent.click(start);
    await flush();
    expect(api.post).toHaveBeenCalledTimes(1);
    pending.resolve({ data: {} });
  });
});

describe('D4P11 "Mark All Read" cannot be submitted twice', () => {
  test('a double click sends one PUT', async () => {
    api.get.mockResolvedValue({
      data: [
        { _id: 'n1', type: 'like', read: false, message: 'liked your listing', createdAt: new Date().toISOString() },
        { _id: 'n2', type: 'follow', read: false, message: 'started following you', createdAt: new Date().toISOString() },
      ],
    });
    const pending = deferred();
    api.put.mockReturnValue(pending.promise);
    renderPage(<Notifications />);

    const markAll = await screen.findByRole('button', { name: /mark all read/i });
    fireEvent.click(markAll);
    fireEvent.click(markAll);
    await flush();
    expect(api.put).toHaveBeenCalledTimes(1);
    pending.resolve({ data: {} });
  });
});

describe('D4P12 auto-reorder cannot be submitted twice', () => {
  test('a double click enables reordering once', async () => {
    api.get.mockResolvedValue({
      data: [{ _id: 'inv1', quantity: 3, autoReorder: { enabled: false }, listing: { _id: 'listing123', title: 'Jacket' } }],
    });
    const pending = deferred();
    api.put.mockReturnValue(pending.promise);
    renderPage(<InventoryManagement />);

    const enable = await screen.findByRole('button', { name: /auto\s*re-?order/i });
    fireEvent.click(enable);
    fireEvent.click(enable);
    await flush();
    expect(api.put).toHaveBeenCalledTimes(1);
    pending.resolve({ data: {} });
  });
});
