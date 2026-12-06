/**
 * Batch 7 — client auth/account pages and shared components.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents (see each test's comment for the defect).
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';

jest.mock('./services/api');
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({ __esModule: true, Elements: ({ children }) => <div>{children}</div> }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = () => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});
jest.mock('browser-image-compression', () => ({ __esModule: true, default: jest.fn(async (f) => f) }));

import api from './services/api';
import { toast } from 'react-toastify';
import {
  setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, authUser,
} from './test-utils';

import Login, { safeRedirectTarget } from './pages/Login';
import ProtectedRoute from './components/ProtectedRoute';
import Pagination from './components/Pagination';
import ImageCarousel from './components/ImageCarousel';
import MediaCarousel from './components/MediaCarousel';
import SellerAnalytics from './pages/SellerAnalytics';
import MobileSettings from './pages/MobileSettings';

beforeEach(() => {
  resetTestState(); resetApiMock(api);
  setAuth(null); setThemeStore(); setCartStore(); setConfirm();
  toast.error.mockClear(); toast.success.mockClear(); toast.info.mockClear();
});

const LocationProbe = () => {
  const location = useLocation();
  return <div data-testid="login-location">{JSON.stringify({ state: location.state })}</div>;
};

describe('D7.1 a login redirect cannot leave the site', () => {
  test('a protocol-relative from target is replaced with the default route', () => {
    // Defect: `navigate(location.state.from)` pushed `//evil.example/phish`
    // straight into history, which browsers resolve as another origin.
    expect(safeRedirectTarget('//evil.example/phish')).toBe('/feed');
    expect(safeRedirectTarget('https://evil.example/phish')).toBe('/feed');
    expect(safeRedirectTarget('/orders?tab=open')).toBe('/orders?tab=open');
  });

  test('logging in from a hostile from target lands on the feed', async () => {
    const store = setAuth(null);
    store.login.mockResolvedValue({});

    render(
      <MemoryRouter
        initialEntries={[{ pathname: '/login', state: { from: '//evil.example/phish' } }]}
      >
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/feed" element={<div data-testid="feed">feed</div>} />
          <Route path="*" element={<div data-testid="foreign">foreign</div>} />
        </Routes>
      </MemoryRouter>
    );

    fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: 'buyer@example.com' } });
    fireEvent.change(screen.getByPlaceholderText('Enter your password'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));

    expect(await screen.findByTestId('feed')).toBeInTheDocument();
    expect(screen.queryByTestId('foreign')).not.toBeInTheDocument();
  });
});

describe('D7.2 the ProtectedRoute return path keeps its query and hash', () => {
  test('a signed-out visitor is sent back to the full original URL', () => {
    // Defect: only location.pathname was stored, so returning from login
    // dropped ?tab= and #anchor and landed on the wrong view.
    render(
      <MemoryRouter initialEntries={['/orders?tab=open#top']}>
        <Routes>
          <Route path="/orders" element={<ProtectedRoute><div>orders</div></ProtectedRoute>} />
          <Route path="/login" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    );

    const state = JSON.parse(screen.getByTestId('login-location').textContent).state;
    expect(state.from).toBe('/orders?tab=open#top');
  });
});

describe('D7.3 a suspended account sees the suspension notice on role-guarded routes', () => {
  test('suspended beats the role check instead of a silent redirect home', () => {
    // Defect: requiredRole was checked before the suspension branch, so a
    // suspended admin was bounced to "/" with no explanation.
    setAuth(authUser({ role: 'suspended' }));
    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Routes>
          <Route path="/admin" element={<ProtectedRoute requiredRole="admin"><div>admin</div></ProtectedRoute>} />
          <Route path="/" element={<div data-testid="home">home</div>} />
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByText('Account suspended')).toBeInTheDocument();
    expect(screen.queryByTestId('home')).not.toBeInTheDocument();
  });
});

describe('D7.4 Pagination clamps a page number past the last page', () => {
  test('currentPage 9 of 5 marks page 5 current instead of marking nothing', () => {
    // Defect: activePage was used unclamped, so an out-of-range page produced
    // no aria-current at all (and a prev button pointing past the end).
    render(<Pagination currentPage={9} totalPages={5} onPageChange={jest.fn()} />);
    expect(screen.getByRole('button', { name: 'Page 5' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  });
});

describe('D7.5/D7.6 carousel controls do not submit an enclosing form', () => {
  test('ImageCarousel next/prev and dot controls are buttons, not submit buttons', () => {
    // Defect: the carousel buttons had no type, so inside a form (the sell
    // flow wraps the preview in one) browsing images submitted the listing.
    const onSubmit = jest.fn((e) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <ImageCarousel images={['https://example.com/1.jpg', 'https://example.com/2.jpg']} />
      </form>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next image' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go to image 1' }));

    expect(onSubmit).not.toHaveBeenCalled();
  });

  test('MediaCarousel next/prev and dot controls are buttons, not submit buttons', () => {
    const onSubmit = jest.fn((e) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <MediaCarousel images={['https://example.com/1.jpg', 'https://example.com/2.jpg']} />
      </form>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go to image 1' }));

    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('D7.7 a superseded analytics request does not raise a stale error toast', () => {
  test('the slow 30D revenue rejection is ignored once 7D has loaded', async () => {
    // Defect: fetchRevenue toasted on every rejection, even when the request
    // had already been superseded by a newer period (flash of a false error).
    const deferred = {};
    api.get.mockImplementation((url) => {
      if (url.includes('/analytics/overview')) return Promise.resolve({ data: { overview: {} } });
      if (url.includes('/analytics/top-listings')) return Promise.resolve({ data: { topListings: [] } });
      if (url.includes('/analytics/revenue')) {
        if (url.includes('period=30d')) {
          return new Promise((resolve, reject) => { deferred.reject = reject; });
        }
        return Promise.resolve({ data: { revenue: [] } });
      }
      return Promise.resolve({ data: {} });
    });

    render(
      <MemoryRouter>
        <SellerAnalytics />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('button', { name: '7D' }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/users/me/analytics/revenue?period=7d'));

    await act(async () => {
      deferred.reject(new Error('stale failure'));
    });

    expect(toast.error).not.toHaveBeenCalledWith('Could not load revenue data');
  });
});

describe('D7.8 the analytics period selector exposes which range is active', () => {
  test('the selected period carries aria-pressed', async () => {
    // Defect: the range buttons were styled only; a screen-reader user had no
    // way to tell which of 7D/30D/90D/1Y was in force.
    api.get.mockResolvedValue({ data: { overview: {}, revenue: [], topListings: [] } });
    render(
      <MemoryRouter>
        <SellerAnalytics />
      </MemoryRouter>
    );

    const sevenDays = await screen.findByRole('button', { name: '7D' });
    fireEvent.click(sevenDays);
    expect(sevenDays).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '30D' })).toHaveAttribute('aria-pressed', 'false');
  });
});

describe('D7.9 a failed preferences load cannot be saved over the stored values', () => {
  test('saving is refused while the page only holds defaults', async () => {
    // Defect: the catch was silent, so a failed GET left the page showing
    // DEFAULT_PREFERENCES and Save wrote those defaults over the real record.
    setAuth(authUser());
    api.get.mockRejectedValue(new Error('offline'));

    render(
      <MemoryRouter>
        <MobileSettings />
      </MemoryRouter>
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
    expect(screen.getByRole('button', { name: /save mobile settings/i })).toBeDisabled();
  });
});
