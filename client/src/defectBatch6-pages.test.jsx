import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('./services/api');
jest.mock('./services/native', () => {
  const actual = jest.requireActual('./services/native');
  return { ...actual, copyText: jest.fn().mockResolvedValue(true) };
});
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = () => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});

import api, { getSavedSearches, getSavedSearchResults, saveSearch, saveSearchFilter } from './services/api';
import { copyText } from './services/native';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser, sampleListing } from './test-utils';

import Notifications from './pages/Notifications';
import RecentlyViewed from './pages/RecentlyViewed';
import SavedSearches from './pages/SavedSearches';
import Subscriptions from './pages/Subscriptions';
import Offers from './pages/Offers';
import Search from './pages/Search';
import Referrals from './pages/Referrals';

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

const notification = (overrides = {}) => ({
  _id: 'n1',
  type: 'like',
  message: 'Alice liked your jacket',
  read: false,
  createdAt: iso(),
  from: { _id: 'userA', name: 'Alice', avatar: '' },
  listing: { _id: 'listing1', images: [] },
  ...overrides,
});

const savedSearch = (id, name, query) => ({ _id: id, name, query, notifyFrequency: 'daily' });

const plan = (overrides = {}) => ({
  id: 'pro',
  name: 'Pro Plan',
  price: 9.99,
  annualPrice: 99,
  platformFeePercent: 5,
  features: { analytics: true, bulkUpload: false },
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
  api.post.mockResolvedValue({ data: {} });
});

describe('D6P1 a failed notifications load is not reported as an empty inbox', () => {
  test('the page shows an alert with a retry instead of "No notifications yet"', async () => {
    api.get.mockRejectedValueOnce(new Error('boom'));
    renderPage(<Notifications />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
    expect(screen.queryByText(/no notifications yet/i)).not.toBeInTheDocument();

    api.get.mockResolvedValue({ data: [notification()] });
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Alice liked your jacket')).toBeInTheDocument();
  });
});

describe('D6P2 a notification about a removed listing does not link to /listing/undefined', () => {
  test('the row falls back to browse when the listing is gone', async () => {
    api.get.mockResolvedValue({ data: [notification({ listing: null })] });
    renderPage(<Notifications />);

    const link = (await screen.findByText('Alice liked your jacket')).closest('a');
    expect(link).not.toBeNull();
    expect(link.getAttribute('href')).not.toMatch(/undefined/);
    expect(link.getAttribute('href')).toBe('/search');
  });
});

describe('D6P3 a failed recently-viewed load is not reported as empty history', () => {
  test('the page shows an alert with a retry and recovers', async () => {
    api.get.mockRejectedValueOnce(new Error('boom'));
    renderPage(<RecentlyViewed />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
    // The empty state stays below the alert (a pinned contract asserts it on
    // failure); the defect was that the outage was ONLY reported as emptiness.

    api.get.mockResolvedValue({
      data: { items: [sampleListing({ _id: 'rv1', title: 'Vintage Denim Jacket' })] },
    });
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Vintage Denim Jacket')).toBeInTheDocument();
  });
});

describe('D6P4 switching saved searches does not show the previous search results', () => {
  test('the results clear while the newly selected search loads', async () => {
    getSavedSearches.mockResolvedValue({
      data: [savedSearch('s1', 'Sneakers', 'nike'), savedSearch('s2', 'Hats', 'cap')],
    });
    const slow = deferred();
    getSavedSearchResults.mockImplementation((id) => (
      id === 's1'
        ? Promise.resolve({ data: { listings: [sampleListing({ _id: 'l1', title: 'Air Max 90' })] } })
        : slow.promise
    ));

    renderPage(<SavedSearches />);
    expect(await screen.findByText('Air Max 90')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Hats'));
    await waitFor(() => expect(screen.queryByText('Air Max 90')).not.toBeInTheDocument());

    await act(async () => { slow.resolve({ data: { listings: [] } }); });
  });
});

describe('D6P5 double-clicking "Save Search" creates one search, not two', () => {
  test('the second tap is ignored while the first save is in flight', async () => {
    getSavedSearches.mockResolvedValue({ data: [] });
    const pending = deferred();
    saveSearch.mockReturnValue(pending.promise);

    renderPage(<SavedSearches />);
    fireEvent.click(await screen.findByRole('button', { name: /new search/i }));
    fireEvent.change(screen.getByLabelText('Search name'), { target: { value: 'Nike under 100' } });
    fireEvent.change(screen.getByLabelText('Search query'), { target: { value: 'nike' } });

    const saveButton = screen.getByRole('button', { name: /^save search$/i });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    expect(saveSearch).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve({ data: {} }); });
  });
});

describe('D6P6 a failed subscription load is shown, not rendered as "no plans"', () => {
  test('the page shows an alert with a retry and then the plans', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).includes('publishable-key')) return Promise.resolve({ data: { configured: false } });
      return Promise.reject(new Error('boom'));
    });

    renderPage(<Subscriptions />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
    expect(screen.queryByText('Pro Plan')).not.toBeInTheDocument();

    api.get.mockImplementation((url) => {
      if (String(url).includes('publishable-key')) return Promise.resolve({ data: { configured: false } });
      if (String(url).includes('/subscriptions/plans')) return Promise.resolve({ data: [plan()] });
      return Promise.resolve({ data: { tier: 'free' } });
    });
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Pro Plan')).toBeInTheDocument();
  });
});

describe('D6P7 a plan without a features map does not crash the pricing grid', () => {
  test('the plan still renders its price and subscribe button', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).includes('publishable-key')) return Promise.resolve({ data: { configured: false } });
      if (String(url).includes('/subscriptions/plans')) {
        return Promise.resolve({ data: [plan({ features: undefined, platformFeePercent: undefined })] });
      }
      return Promise.resolve({ data: { tier: 'free' } });
    });

    renderPage(<Subscriptions />);
    expect(await screen.findByText('Pro Plan')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /payment unavailable/i })).toBeDisabled();
  });
});

describe('D6P8 double-clicking "Accept" on a counter offer sends one request', () => {
  test('the purchase action is guarded like every other offer action', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).includes('/offers/received')) return Promise.resolve({ data: [] });
      return Promise.resolve({
        data: [{
          _id: 'o1',
          status: 'countered',
          amount: 40,
          counterAmount: 35,
          currency: 'USD',
          createdAt: iso(),
          updatedAt: iso(),
          expiresAt: iso(60 * 60 * 1000),
          listing: { _id: 'listing1', title: 'Denim Jacket', images: [] },
          buyer: { name: 'Buyer One' },
          seller: { name: 'Seller One' },
        }],
      });
    });
    const pending = deferred();
    api.patch.mockReturnValue(pending.promise);

    renderPage(<Offers />);
    fireEvent.click(await screen.findByRole('button', { name: /sent \(/i }));
    const accept = await screen.findByRole('button', { name: /^accept$/i });
    fireEvent.click(accept);
    fireEvent.click(accept);

    expect(api.patch).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve({ data: {} }); });
  });
});

describe('D6P9 double-clicking "Save This Search" saves it once', () => {
  test('the button is guarded while the save is in flight', async () => {
    api.get.mockResolvedValue({ data: { listings: [], pagination: { total: 0, totalPages: 1, currentPage: 1 } } });
    const pending = deferred();
    saveSearchFilter.mockReturnValue(pending.promise);

    renderPage(<Search />, { route: '/search' });
    const saveButton = await screen.findByRole('button', { name: /save this search/i });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    expect(saveSearchFilter).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve({ data: {} }); });
  });
});

describe('D6P10 copying the referral link does not relabel the code button', () => {
  test('each copy control reports only its own success', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).includes('/referrals/my')) {
        return Promise.resolve({
          data: {
            stats: { code: 'ABC123', uses: 1, rewardAmount: 10, rewardClaimed: false, referredUsers: 1, status: 'active' },
          },
        });
      }
      return Promise.resolve({ data: { enabled: true, rewardAmount: 10, currency: 'USD' } });
    });

    renderPage(<Referrals />);
    await screen.findAllByText('ABC123');

    fireEvent.click(screen.getByRole('button', { name: /copy link/i }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(expect.stringContaining('ABC123')));

    expect(screen.getByRole('button', { name: /^copy$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^copied!$/i })).toBeInTheDocument();
  });
});
