/**
 * Defect batch 14 — client pages.
 *
 * Every test below was written first and failed against the code as it stood;
 * the fix that makes it pass is in the file named in its comment.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { screen, waitFor, fireEvent, act } from '@testing-library/react';

jest.mock('./services/api');
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('./services/native', () => ({
  __esModule: true,
  shareItem: jest.fn(async () => true),
  copyText: jest.fn(async () => true),
  hapticTap: jest.fn(),
  isNative: () => false,
  getSocketBaseURL: () => 'http://localhost:5000',
}));

import api, { getRatingsBySeller, createRating, getConversations } from './services/api';
import {
  setAuth,
  setThemeStore,
  setCartStore,
  setConfirm,
  resetTestState,
  resetApiMock,
  renderPage,
  renderPageWithRoute,
  authUser,
} from './test-utils';

import Login from './pages/Login';
import Register from './pages/Register';
import Reviews from './pages/Reviews';
import Profile from './pages/Profile';
import SellerAnalytics from './pages/SellerAnalytics';
import Messages from './pages/Messages';

const pending = () => new Promise(() => {});

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
  api.get.mockResolvedValue({ data: {} });
  api.post.mockResolvedValue({ data: {} });
  api.put.mockResolvedValue({ data: {} });
  api.delete.mockResolvedValue({ data: {} });
});

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

describe('B14C1 login sends one request per attempt', () => {
  test('a double submit while the request is in flight signs in once', async () => {
    // `setLoading(true)` only takes effect after the render, so two submits in
    // the same tick both reached login() and the second attempt answered with
    // "Invalid email or password" over a successful sign-in.
    const login = jest.fn(() => pending());
    setAuth(null);
    globalThis.__tdAuth.login = login;

    renderPage(<Login />);
    fireEvent.change(screen.getByLabelText('Email Address'), { target: { value: 'buyer@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password123' } });
    const form = screen.getByRole('button', { name: /^sign in$/i }).closest('form');

    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(login).toHaveBeenCalledTimes(1);
  });
});

describe('B14C2 a sign-in attempt locks the other providers', () => {
  test('the social buttons are disabled while the email login is in flight', async () => {
    // Two auth flows in one tab race each other: whichever callback lands second
    // overwrites the session, and on a phone the OAuth sheet opens over a
    // sign-in that is still running.
    setAuth(null);
    globalThis.__tdAuth.login = jest.fn(() => pending());

    renderPage(<Login />);
    fireEvent.change(screen.getByLabelText('Email Address'), { target: { value: 'buyer@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password123' } });
    fireEvent.submit(screen.getByRole('button', { name: /^sign in$/i }).closest('form'));

    expect(screen.getByRole('button', { name: /sign in with google/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /sign in with apple/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /sign in with facebook/i })).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

const legalDocs = { data: { versions: { terms: '2026-01', privacy: '2026-01' } } };

const fillRegister = (overrides = {}) => {
  const values = {
    name: 'New Person',
    email: 'new@example.com',
    password: 'password123',
    confirm: 'password123',
    ...overrides,
  };
  fireEvent.change(screen.getByLabelText('Full Name'), { target: { value: values.name } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: values.email } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: values.password } });
  fireEvent.change(screen.getByLabelText('Confirm Password'), { target: { value: values.confirm } });
  screen.getAllByRole('checkbox').forEach((box) => fireEvent.click(box));
};

describe('B14C3 registration sends one request per attempt', () => {
  test('a double submit while the request is in flight creates one account', async () => {
    // Same shape as the login defect: the disabled attribute lands after the
    // render, so a double tap (or Enter plus a click) posted the form twice and
    // the second answer was a "this email is already registered" error.
    api.get.mockResolvedValue(legalDocs);
    const register = jest.fn(() => pending());
    setAuth(null);
    globalThis.__tdAuth.register = register;

    renderPage(<Register />);
    await screen.findAllByText(/version 2026-01/i);
    fillRegister();
    const form = screen.getByRole('button', { name: /create account/i }).closest('form');

    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(register).toHaveBeenCalledTimes(1);
  });
});

describe('B14C4 the photo picker is reachable', () => {
  test('the avatar input has an accessible name and a tappable box', async () => {
    // `display: none` takes the input out of the accessibility tree entirely:
    // no keyboard focus, no label, nothing for a screen reader to announce.
    api.get.mockResolvedValue(legalDocs);
    const { container } = renderPage(<Register />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());

    const input = container.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    expect(input).toHaveAccessibleName(/photo/i);
    expect(input.style.display).not.toBe('none');
  });
});

describe('B14C5 the avatar preview does not leak blob URLs', () => {
  test('choosing a second photo releases the first object URL', async () => {
    // Every selection minted a new blob URL that lived until the document was
    // closed; on a native build a few photo swaps per session pinned megabytes.
    api.get.mockResolvedValue(legalDocs);
    const createObjectURL = jest.fn(() => `blob:preview-${createObjectURL.mock.calls.length}`);
    const revokeObjectURL = jest.fn();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;

    try {
      const { container } = renderPage(<Register />);
      await waitFor(() => expect(api.get).toHaveBeenCalled());
      const input = container.querySelector('input[type="file"]');

      fireEvent.change(input, { target: { files: [new File(['a'], 'a.png', { type: 'image/png' })] } });
      fireEvent.change(input, { target: { files: [new File(['b'], 'b.png', { type: 'image/png' })] } });

      expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview-1');
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });
});

describe('B14C6 a malformed email is refused before it is sent', () => {
  test('the form catches an address without a domain before calling the API', async () => {
    // The form is `noValidate`, so only the non-empty check ran: 'new@example'
    // travelled to the server and came back as a generic registration failure.
    api.get.mockResolvedValue(legalDocs);
    const register = jest.fn(async () => ({ message: 'ok' }));
    setAuth(null);
    globalThis.__tdAuth.register = register;

    renderPage(<Register />);
    await screen.findAllByText(/version 2026-01/i);
    fillRegister({ email: 'new@example' });
    fireEvent.submit(screen.getByRole('button', { name: /create account/i }).closest('form'));

    expect(register).not.toHaveBeenCalled();
    expect(await screen.findByText(/valid email/i)).toBeInTheDocument();
  });
});

describe('B14C7 the market starts on the shopper\'s country', () => {
  test('the country selector defaults to the detected market, not the US', async () => {
    // Signing up from Britain with a US default set the account's market,
    // currency and tax jurisdiction to the United States, and the legal consent
    // was recorded against the wrong jurisdiction.
    api.get.mockResolvedValue(legalDocs);
    setThemeStore({ country: 'GB' });

    renderPage(<Register />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());

    expect(screen.getByLabelText('Country')).toHaveValue('GB');
  });
});

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------

describe('B14C8 a review is submitted once', () => {
  test('a double submit while the request is in flight posts one review', async () => {
    // The button is disabled by state, which lands after the render: two quick
    // submit events created two reviews for the same purchase.
    getRatingsBySeller.mockResolvedValue({ data: { averageRating: 4.5, count: 1, ratings: [] } });
    createRating.mockImplementation(() => pending());
    setAuth(authUser({ _id: 'buyer1' }));

    renderPageWithRoute(<Reviews />, { route: '/reviews/sellerX', path: '/reviews/:sellerId' });
    await waitFor(() => expect(screen.getByText(/Write a Review/i)).toBeInTheDocument());
    fireEvent.click(screen.getByText(/Write a Review/i));

    fireEvent.change(screen.getByLabelText(/Listing ID/i), { target: { value: 'listing1' } });
    const form = screen.getByRole('button', { name: /submit review/i }).closest('form');
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(createRating).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

const profilePayload = {
  user: { _id: 'sellerX', name: 'Seller X', followers: [], following: [], stats: {} },
  listingsCount: 0,
};

const mockProfileGets = () => {
  api.get.mockImplementation((url) => {
    const path = String(url);
    if (path.startsWith('/users/sellerX/followers')) {
      return Promise.resolve({ data: [{ _id: 'alice', name: 'Alice Follower' }] });
    }
    if (path.startsWith('/users/sellerX/following')) {
      return Promise.resolve({ data: [{ _id: 'bob', name: 'Bob Followed' }] });
    }
    if (path === '/users/sellerX') return Promise.resolve({ data: profilePayload });
    if (path.startsWith('/listings/user/')) return Promise.resolve({ data: { listings: [] } });
    if (path.startsWith('/shop-boost/status/')) return Promise.resolve({ data: { active: false } });
    return Promise.resolve({ data: {} });
  });
};

describe('B14C9 following a seller is one request', () => {
  test('a double tap does not follow and then immediately unfollow', async () => {
    // Two POSTs toggled the server twice: the buyer ended up not following the
    // seller while reading "Following!" and then "Unfollowed".
    mockProfileGets();
    api.post.mockImplementation(() => pending());

    renderPageWithRoute(<Profile />, { route: '/profile/sellerX', path: '/profile/:id' });
    const follow = await screen.findByRole('button', { name: /^follow$/i });

    fireEvent.click(follow);
    fireEvent.click(follow);

    const followCalls = api.post.mock.calls.filter(([url]) => String(url).includes('/follow'));
    expect(followCalls).toHaveLength(1);
  });
});

describe('B14C10 the people dialog shows the list that was opened last', () => {
  test('a slow followers response does not replace the following list', async () => {
    // Both requests were in flight and the earlier one could answer last, so the
    // dialog titled "Following" listed the followers — the wrong people under a
    // heading that claims otherwise.
    let resolveFollowers;
    api.get.mockImplementation((url) => {
      const path = String(url);
      if (path.startsWith('/users/sellerX/followers')) {
        return new Promise((resolve) => { resolveFollowers = () => resolve({ data: [{ _id: 'alice', name: 'Alice Follower' }] }); });
      }
      if (path.startsWith('/users/sellerX/following')) return Promise.resolve({ data: [{ _id: 'bob', name: 'Bob Followed' }] });
      if (path === '/users/sellerX') return Promise.resolve({ data: profilePayload });
      if (path.startsWith('/listings/user/')) return Promise.resolve({ data: { listings: [] } });
      if (path.startsWith('/shop-boost/status/')) return Promise.resolve({ data: { active: false } });
      return Promise.resolve({ data: {} });
    });

    renderPageWithRoute(<Profile />, { route: '/profile/sellerX', path: '/profile/:id' });
    await screen.findByRole('button', { name: /^follow$/i });

    fireEvent.click(screen.getByRole('button', { name: /followers/i }));
    fireEvent.click(screen.getByRole('button', { name: /following/i }));
    await waitFor(() => expect(screen.getByText('Bob Followed')).toBeInTheDocument());

    await act(async () => { resolveFollowers && resolveFollowers(); });

    expect(screen.queryByText('Alice Follower')).not.toBeInTheDocument();
    expect(screen.getByText('Bob Followed')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Seller analytics
// ---------------------------------------------------------------------------

describe('B14C11 a period change announces that the numbers are reloading', () => {
  test('the metrics region is busy and the period buttons are locked while fetching', async () => {
    // Changing the period left the old period's revenue on screen under the new
    // label with no spinner, so the seller read stale numbers as the new range.
    api.get.mockImplementation((url) => {
      const path = String(url);
      if (path.includes('period=30d')) {
        return Promise.resolve({ data: { overview: { totalRevenue: 100, totalSales: 2 }, revenue: [], topListings: [] } });
      }
      return pending();
    });

    renderPage(<SellerAnalytics />);
    await screen.findByText('Sales Analytics');

    const sevenDay = screen.getByRole('button', { name: '7D' });
    fireEvent.click(sevenDay);

    await waitFor(() => expect(document.querySelector('[data-analytics-metrics]')).toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByRole('button', { name: '7D' })).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

describe('B14C12 the inbox does not poll while the tab is hidden', () => {
  test('a backgrounded tab stops refreshing conversations', async () => {
    // A 10-second poll kept running for as long as the tab stayed open — a
    // pocketed phone burned data and battery refreshing a screen nobody saw.
    getConversations.mockResolvedValue({ data: [] });
    // The poll must be created under the fake clock, otherwise the interval is
    // a real timer the test cannot advance (and the assertion passes for the
    // wrong reason).
    jest.useFakeTimers();
    try {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      renderPage(<Messages />);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(getConversations).toHaveBeenCalledTimes(1);

      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      await act(async () => {
        jest.advanceTimersByTime(30000);
        await Promise.resolve();
      });
      expect(getConversations).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    }
  });
});
