import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { Link } from 'react-router-dom';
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
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, renderPageWithRoute, authUser, sampleListing } from '../../test-utils';

import Profile from '../Profile';

beforeEach(() => { resetTestState(); resetApiMock(api); setAuth(authUser()); setThemeStore(); setCartStore(); setConfirm(); });

describe('Profile page', () => {
  const prime = (isOwn = false) => {
    api.get.mockImplementation((url) => {
      if (String(url).startsWith('/users/'))
        return Promise.resolve({ data: { user: { _id: isOwn ? 'user123' : 'seller1', name: isOwn ? 'Test User' : 'Seller One', followers: [] }, listingsCount: 3 } });
      if (String(url).startsWith('/listings/user/')) return Promise.resolve({ data: { listings: [sampleListing()] } });
      return Promise.resolve({ data: {} });
    });
  };
  test("renders another seller profile with a follow button", async () => {
    prime(false);
    renderPageWithRoute(<Profile />, { route: '/profile/seller1', path: '/profile/:id' });
    expect((await screen.findAllByText('Seller One')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /^Follow$/ })).toBeInTheDocument();
  });
  test('follow button calls the follow endpoint', async () => {
    prime(false);
    api.post.mockResolvedValue({ data: { following: true } });
    renderPageWithRoute(<Profile />, { route: '/profile/seller1', path: '/profile/:id' });
    const btn = await screen.findByRole('button', { name: /^Follow$/ });
    fireEvent.click(btn);
    await waitFor(() => expect(api.post).toHaveBeenCalled());
  });
  test('a slow earlier profile cannot overwrite the profile now on screen', async () => {
    // Both loads write the same state with no ordering guard, so a slow request
    // for the previous seller could land last and paint THEIR name and closet
    // under the new seller's URL.
    let resolveA;
    const slowA = new Promise((resolve) => { resolveA = resolve; });
    api.get.mockImplementation((url) => {
      if (url === '/users/sellerA') return slowA;
      if (url === '/users/sellerB') return Promise.resolve({ data: { user: { _id: 'sellerB', name: 'Seller B', followers: [] }, listingsCount: 1 } });
      if (String(url).startsWith('/listings/user/')) return Promise.resolve({ data: { listings: [] } });
      return Promise.resolve({ data: {} });
    });
    renderPageWithRoute(
      <><Link to="/profile/sellerB">next seller</Link><Profile /></>,
      { route: '/profile/sellerA', path: '/profile/:id' },
    );

    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/users/sellerA'));
    fireEvent.click(await screen.findByText('next seller'));
    expect(await screen.findByText('Seller B')).toBeInTheDocument();

    // Flush the late response inside act: a bare waitFor("not in document")
    // passes before React has processed the stale state update.
    await act(async () => {
      resolveA({ data: { user: { _id: 'sellerA', name: 'Seller A', followers: [] }, listingsCount: 9 } });
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(screen.queryByText('Seller A')).not.toBeInTheDocument();
    expect(screen.getByText('Seller B')).toBeInTheDocument();
  });

  test('renders the seller listings grid', async () => {
    prime(false);
    renderPageWithRoute(<Profile />, { route: '/profile/seller1', path: '/profile/:id' });
    expect(await screen.findByText('Vintage Denim Jacket')).toBeInTheDocument();
  });

  const primeSold = () => {
    api.get.mockImplementation((url) => {
      if (String(url).startsWith('/users/'))
        return Promise.resolve({ data: { user: { _id: 'user123', name: 'Test User', followers: [] }, listingsCount: 1 } });
      if (String(url).startsWith('/listings/user/'))
        return Promise.resolve({ data: { listings: [sampleListing({ sold: true })] } });
      return Promise.resolve({ data: {} });
    });
  };

  test('my own sold item offers a relist that creates the new listing', async () => {
    primeSold();
    api.post.mockResolvedValue({ data: { listing: { _id: 'relisted1' } } });
    renderPageWithRoute(<Profile />, { route: '/profile/user123', path: '/profile/:id' });

    fireEvent.click(await screen.findByRole('button', { name: /relist sold item/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/listings/listing123/relist', {}));
  });

  test("someone else's sold item has no relist action", async () => {
    api.get.mockImplementation((url) => {
      if (String(url).startsWith('/users/'))
        return Promise.resolve({ data: { user: { _id: 'seller1', name: 'Seller One', followers: [] }, listingsCount: 1 } });
      if (String(url).startsWith('/listings/user/'))
        return Promise.resolve({ data: { listings: [sampleListing({ sold: true })] } });
      return Promise.resolve({ data: {} });
    });
    renderPageWithRoute(<Profile />, { route: '/profile/seller1', path: '/profile/:id' });
    await screen.findByText('Vintage Denim Jacket');
    expect(screen.queryByRole('button', { name: /relist/i })).toBeNull();
  });

  const primePeople = (lists = {}) => {
    api.get.mockImplementation((url) => {
      const target = String(url);
      for (const [kind, people] of Object.entries(lists)) {
        if (target === `/users/user123/${kind}`) return Promise.resolve({ data: people });
      }
      if (target.startsWith('/users/'))
        return Promise.resolve({ data: { user: { _id: 'user123', name: 'Test User', followers: [], following: [] }, listingsCount: 0 } });
      if (target.startsWith('/listings/user/')) return Promise.resolve({ data: { listings: [] } });
      return Promise.resolve({ data: {} });
    });
  };

  test('opening Followers lists the people behind the count', async () => {
    primePeople({ followers: [{ _id: 'u2', name: 'Ada Lovelace', bio: 'Vintage collector', avatar: '' }] });
    renderPageWithRoute(<Profile />, { route: '/profile/user123', path: '/profile/:id' });

    fireEvent.click(await screen.findByRole('button', { name: /followers/i }));

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith('/users/user123/followers');
    const name = await screen.findByText('Ada Lovelace');
    expect(name.closest('a')).toHaveAttribute('href', '/profile/u2');
  });

  test('an empty Following list says so instead of showing nothing', async () => {
    primePeople({ following: [] });
    renderPageWithRoute(<Profile />, { route: '/profile/user123', path: '/profile/:id' });

    fireEvent.click(await screen.findByRole('button', { name: /following/i }));

    expect(await screen.findByText('Not following anyone yet.')).toBeInTheDocument();
  });

  test('Escape closes the list and returns focus to the count', async () => {
    primePeople({ followers: [{ _id: 'u2', name: 'Ada Lovelace', bio: '', avatar: '' }] });
    renderPageWithRoute(<Profile />, { route: '/profile/user123', path: '/profile/:id' });

    const trigger = await screen.findByRole('button', { name: /followers/i });
    fireEvent.click(trigger);
    await screen.findByRole('dialog');

    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  test('shows the boosted-shop badge when the seller has an active boost', async () => {
    api.get.mockImplementation((url) => {
      const u = String(url);
      if (u.startsWith('/users/')) return Promise.resolve({ data: { user: { _id: 'seller1', name: 'Seller One', followers: [] }, listingsCount: 0 } });
      if (u.startsWith('/listings/user/')) return Promise.resolve({ data: { listings: [] } });
      if (u.startsWith('/shop-boost/status/')) return Promise.resolve({ data: { active: true, tier: 'premium', seller: 'seller1' } });
      return Promise.resolve({ data: {} });
    });
    renderPageWithRoute(<Profile />, { route: '/profile/seller1', path: '/profile/:id' });

    expect(await screen.findByText('Boosted shop')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith('/shop-boost/status/seller1');
  });
});
