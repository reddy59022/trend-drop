import '@testing-library/jest-dom';
import React from 'react';
import { screen, waitFor, fireEvent, act } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('browser-image-compression', () => ({ __esModule: true, default: jest.fn(async (f) => f) }));

import api from '../../services/api';
import { toast } from 'react-toastify';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser, sampleListing } from '../../test-utils';

import Wishlist from '../Wishlist';
import SavedSearches from '../SavedSearches';
import Messages from '../Messages';
import Vendors from '../Vendors';
import EnterpriseApi from '../EnterpriseApi';

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
});

const deferred = () => {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
};

describe('Wishlist removals', () => {
  test('two quick removals leave both items removed instead of resurrecting the first', async () => {
    api.getWishlist.mockResolvedValue({
      data: [
        { listing: sampleListing({ _id: 'l1', title: 'Item A' }) },
        { listing: sampleListing({ _id: 'l2', title: 'Item B' }) },
      ],
    });
    const first = deferred();
    const second = deferred();
    api.removeFromWishlist
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    renderPage(<Wishlist />);
    fireEvent.click(await screen.findByRole('button', { name: /remove item a from wishlist/i }));
    fireEvent.click(screen.getByRole('button', { name: /remove item b from wishlist/i }));

    await act(async () => {
      first.resolve({});
      second.resolve({});
    });

    await waitFor(() => expect(screen.queryByText('Item A')).toBeNull());
    expect(screen.queryByText('Item B')).toBeNull();
  });
});

describe('SavedSearches result switching', () => {
  test('a slow response for the previous search cannot overwrite the selected one', async () => {
    api.getSavedSearches.mockResolvedValue({
      data: [
        { _id: 's1', name: 'First search', query: 'coats', notifyFrequency: 'daily' },
        { _id: 's2', name: 'Second search', query: 'boots', notifyFrequency: 'daily' },
      ],
    });
    const slowFirst = deferred();
    api.getSavedSearchResults.mockImplementation((id) => (
      id === 's1'
        ? slowFirst.promise
        : Promise.resolve({ data: { listings: [sampleListing({ _id: 'l2', title: 'Second Result' })] } })
    ));

    renderPage(<SavedSearches />);
    await screen.findAllByText('Second search');
    fireEvent.click(screen.getAllByText('Second search')[0]);

    expect(await screen.findByText('Second Result')).toBeInTheDocument();

    await act(async () => {
      slowFirst.resolve({ data: { listings: [sampleListing({ _id: 'l1', title: 'First Result' })] } });
    });

    expect(screen.queryByText('First Result')).toBeNull();
    expect(screen.getByText('Second Result')).toBeInTheDocument();
  });
});

describe('Messages thread opening', () => {
  test('a counterparty exposed only as id can still be opened', async () => {
    api.getConversations.mockResolvedValue({
      data: [{
        _id: 'c1',
        otherUser: { id: 'u2', name: 'Sam' },
        listing: { _id: 'listing123', title: 'Coat' },
        lastMessage: { text: 'Is this still available?', createdAt: new Date().toISOString() },
        updatedAt: new Date().toISOString(),
        unreadCount: 0,
      }],
    });
    api.getConversationWithUser.mockResolvedValue({ data: { messages: [], offers: [], listings: [] } });

    renderPage(<Messages />);
    fireEvent.click(await screen.findByRole('button', { name: /Sam/ }));

    await waitFor(() => expect(api.getConversationWithUser).toHaveBeenCalledWith('u2'));
  });
});

describe('Vendors rating honesty', () => {
  test('a vendor with no ratings is not advertised as 5/5', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/vendors') {
        return Promise.resolve({
          data: [{
            _id: 'v1',
            listing: { _id: 'l1', title: 'Co-op Coat' },
            sellers: [{ _id: 'm1', isPrimary: true, seller: { _id: 'user123', name: 'Test User' } }],
            performance: {},
          }],
        });
      }
      return Promise.resolve({ data: [] });
    });

    renderPage(<Vendors />);
    expect(await screen.findByText(/no ratings yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/5\/5/)).toBeNull();
  });
});

describe('EnterpriseApi webhook validation', () => {
  test('refuses a webhook URL that hides credentials in the userinfo section', async () => {
    api.get.mockResolvedValue({ data: {} });
    renderPage(<EnterpriseApi />);

    fireEvent.change(await screen.findByLabelText(/https url/i), {
      target: { value: 'https://leaked:secret@merchant.example/webhook' },
    });
    fireEvent.click(screen.getByRole('button', { name: /register webhook/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/credential/i)));
    expect(api.post).not.toHaveBeenCalledWith('/enterprise/webhook', expect.anything());
  });
});
