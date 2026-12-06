/**
 * Batch 6 — client core (contexts, api client, helpers, error boundary).
 *
 * Each test names the defect it locks down. They were written before the fix
 * and failed for the stated reason; none of them weakens an existing test.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

jest.mock('./services/api');
jest.mock('./context/AuthContext', () => ({
  __esModule: true,
  useAuth: () => globalThis.__tdAuth,
}));
jest.mock('react-toastify', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

const mockHandlers = {};
const mockSocket = {
  on: jest.fn((event, handler) => { mockHandlers[event] = handler; }),
  emit: jest.fn(),
  disconnect: jest.fn(),
};
jest.mock('socket.io-client', () => {
  const factory = () => mockSocket;
  return { __esModule: true, io: factory, default: factory, connect: factory };
});

import api from './services/api';
import ErrorBoundary from './components/ErrorBoundary';
import { CartProvider, useCart } from './context/CartContext';
import { SocketProvider } from './context/SocketContext';
import { ThemeProvider } from './context/ThemeContext';
import {
  getStatusLabel,
  getStatusColor,
  setPreferredCurrency,
} from './utils/helpers';

let cartCtl = null;

const CartProbe = () => {
  const value = useCart();
  cartCtl = value;
  return (
    <div>
      <span data-testid="cart-total">{String(value.totalAmount)}</span>
      <span data-testid="cart-ids">{value.cart.map((item) => item.listingId).join(',')}</span>
      <span data-testid="cart-qty">
        {(value.cart.find((item) => item.listingId === 'a') || {}).quantity}
      </span>
    </div>
  );
};

const renderCart = () => render(<CartProvider><CartProbe /></CartProvider>);

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  setPreferredCurrency('USD');
  cartCtl = null;
  Object.keys(mockHandlers).forEach((key) => delete mockHandlers[key]);
  mockSocket.on.mockImplementation((event, handler) => { mockHandlers[event] = handler; });
  globalThis.__tdAuth = { user: null, token: null };
  api.get.mockResolvedValue({ data: { cart: { items: [] } } });
  api.post.mockResolvedValue({ data: {} });
  api.put.mockResolvedValue({ data: {} });
  api.delete.mockResolvedValue({ data: {} });
});

// ---------------------------------------------------------------------------
// 1. ErrorBoundary: "Go Home" navigated to "/" but never cleared hasError, so
//    the fallback stayed on screen and the recovered route was unreachable.
// ---------------------------------------------------------------------------
function Boom() {
  throw new Error('kaboom');
}

test('Go Home clears the error state so the recovered route renders', () => {
  render(
    <MemoryRouter initialEntries={['/boom']}>
      <ErrorBoundary>
        <Routes>
          <Route path="/" element={<div>home page</div>} />
          <Route path="/boom" element={<Boom />} />
        </Routes>
      </ErrorBoundary>
    </MemoryRouter>,
  );

  expect(screen.getByText('Something went wrong')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Go Home/i }));
  expect(screen.getByText('home page')).toBeInTheDocument();
  expect(screen.queryByText('Something went wrong')).toBeNull();
});

// ---------------------------------------------------------------------------
// 2. CartContext summed per-line converted prices without rounding the total,
//    so a two-line bag of $0.10 + $0.20 reported 0.30000000000000004.
// ---------------------------------------------------------------------------
test('the cart total is rounded to the display currency instead of leaking float noise', () => {
  renderCart();
  act(() => {
    cartCtl.addToCart({ listingId: 'p1', title: 'A', price: 0.1, currency: 'USD', quantity: 1, available: 5 });
  });
  act(() => {
    cartCtl.addToCart({ listingId: 'p2', title: 'B', price: 0.2, currency: 'USD', quantity: 1, available: 5 });
  });

  expect(Number(screen.getByTestId('cart-total').textContent)).toBe(0.3);
});

// ---------------------------------------------------------------------------
// 3. addToCart accepted a fractional quantity verbatim, so a caller that passed
//    a computed quantity (2.5) created a cart line the server cannot fulfil.
// ---------------------------------------------------------------------------
test('a fractional quantity is floored instead of being stored in the cart', () => {
  renderCart();
  act(() => {
    cartCtl.addToCart({ listingId: 'a', title: 'A', price: 10, currency: 'USD', quantity: 2.5, available: 5 });
  });

  expect(Number(screen.getByTestId('cart-qty').textContent)).toBe(2);
});

// ---------------------------------------------------------------------------
// 4. removeFromCart/updateQuantity updated React state but not cartRef, so an
//    addToCart later in the same tick rebuilt the cart from a stale snapshot
//    and resurrected the line that was just removed.
// ---------------------------------------------------------------------------
test('a line removed and replaced in one tick does not come back', () => {
  renderCart();
  act(() => {
    cartCtl.addToCart({ listingId: 'a', title: 'A', price: 10, currency: 'USD', quantity: 1, available: 5 });
  });
  expect(screen.getByTestId('cart-ids').textContent).toBe('a');

  act(() => {
    cartCtl.removeFromCart('a');
    cartCtl.addToCart({ listingId: 'b', title: 'B', price: 20, currency: 'USD', quantity: 1, available: 5 });
  });

  expect(screen.getByTestId('cart-ids').textContent).toBe('b');
});

// ---------------------------------------------------------------------------
// 5. The axios instance had no timeout, so a request on a dead connection
//    stayed pending until the OS gave up (minutes) and every spinner hung.
// ---------------------------------------------------------------------------
test('the API client sets a request timeout so a black-holed network cannot hang forever', () => {
  const realApi = jest.requireActual('./services/api').default;
  expect(Number(realApi.defaults.timeout)).toBeGreaterThan(0);
});

// ---------------------------------------------------------------------------
// 6. validateReferralCode spliced the code straight into the path: a code with
//    "/", "?" or "#" addressed a different endpoint or truncated the request.
// ---------------------------------------------------------------------------
test('a referral code is URL-encoded instead of being spliced into the path', async () => {
  const realApi = jest.requireActual('./services/api');
  const calls = [];
  realApi.default.defaults.adapter = async (config) => {
    calls.push(config.url);
    return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
  };

  await realApi.validateReferralCode('AB/CD?x=1');

  expect(calls).toEqual(['/referrals/AB%2FCD%3Fx%3D1']);
});

// ---------------------------------------------------------------------------
// 7. ThemeContext restored any stored string as the theme, so corrupted storage
//    ('neon') set data-theme="neon", disabled every theme token and persisted
//    the garbage again on the next render.
// ---------------------------------------------------------------------------
test('a corrupted saved theme falls back to light and is healed in storage', () => {
  localStorage.setItem('theme', 'neon');
  render(<ThemeProvider><span /></ThemeProvider>);

  expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  expect(localStorage.getItem('theme')).toBe('light');
});

// ---------------------------------------------------------------------------
// 8. getStatusLabel/getStatusColor indexed plain object literals, so an
//    inherited key such as "constructor" returned a function and a status chip
//    rendered it (or handed it to a style/className prop).
// ---------------------------------------------------------------------------
test('status lookups never return inherited Object members', () => {
  expect(getStatusLabel('constructor')).toBe('constructor');
  expect(getStatusLabel('toString')).toBe('toString');
  expect(typeof getStatusColor('constructor')).toBe('string');
  expect(getStatusColor('toString')).toBe('#6b7280');
});

// ---------------------------------------------------------------------------
// 9. SocketContext only recognised an auth refusal in the error message. The
//    server also refuses with a structured code, and those refusals kept
//    reconnecting forever with credentials that can never work.
// ---------------------------------------------------------------------------
test('a socket auth refusal reported through the error payload stops reconnecting', async () => {
  globalThis.__tdAuth = { user: { _id: 'user123' }, token: 't' };
  render(<SocketProvider><div /></SocketProvider>);
  await waitFor(() => expect(mockHandlers.connect_error).toBeDefined());

  act(() => {
    mockHandlers.connect_error({ message: 'Forbidden', data: { code: 'UNAUTHORIZED' } });
  });

  expect(mockSocket.disconnect).toHaveBeenCalled();
});
