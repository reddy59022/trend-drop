/**
 * Defect batch 13 — client contexts, API wrappers and money helpers.
 *
 * Each test was written first and failed against the code as it stood.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

jest.mock('./services/api');

jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));

import { toast } from 'react-toastify';
import { CartProvider, useCart } from './context/CartContext';
import { setAuth, setThemeStore, resetTestState, authUser } from './test-utils';
import api from './services/api';
import { convertAmountFloor } from './utils/helpers';

// The API wrappers must be exercised against the REAL module (the manual mock
// replaces every wrapper with a jest.fn and would hide the validation).
const realApi = jest.requireActual('./services/api');

beforeEach(() => {
  resetTestState();
  setAuth(authUser());
  setThemeStore();
  toast.error.mockClear();
  toast.success.mockClear();
});

// ---------------------------------------------------------------------------
// D13.1 — a failed removal is not silent
// ---------------------------------------------------------------------------

const CartHarness = () => {
  const { cart, removeFromCart } = useCart();
  return (
    <div>
      <span data-testid="cart-count">{cart.length}</span>
      <button type="button" onClick={() => removeFromCart('l1')}>Remove line</button>
    </div>
  );
};

describe('D13.1 removing a line whose delete failed is reported', () => {
  test('the shopper is told the line could not be removed', async () => {
    // Defect (CartContext): on a failed DELETE the cart silently re-synced from
    // the server, so the removed line reappeared with no explanation — the
    // shopper's tap looked simply ignored.
    api.get.mockResolvedValue({
      data: { cart: { items: [{ listing: { _id: 'l1', title: 'Wool Coat', price: 20 }, quantity: 1 }] } },
    });
    api.delete.mockRejectedValue(new Error('offline'));
    localStorage.setItem('cart', JSON.stringify([{ listingId: 'l1', title: 'Wool Coat', price: 20, quantity: 1 }]));

    render(<CartProvider><CartHarness /></CartProvider>);

    await waitFor(() => expect(screen.getByTestId('cart-count')).toHaveTextContent('1'));
    fireEvent.click(screen.getByRole('button', { name: /Remove line/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
  });
});

// ---------------------------------------------------------------------------
// D13.2 — API wrappers reject placeholder ids before the network
// ---------------------------------------------------------------------------

describe('D13.2 wrappers that take an id reject a placeholder', () => {
  test('getAdminDispute("undefined") never builds /admin/disputes/undefined', async () => {
    // Defect (api.js): every sibling wrapper validates its id, but this one
    // interpolated it raw, so a missing route param produced a request the
    // interceptor then rejected with an unrelated "Invalid request URL".
    const spy = jest.spyOn(realApi.default, 'get').mockResolvedValue({ data: {} });

    await expect(realApi.getAdminDispute('undefined')).rejects.toThrow(/Invalid transaction ID/);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('removeCartItem(undefined) never builds /cart/items/undefined', async () => {
    const spy = jest.spyOn(realApi.default, 'delete').mockResolvedValue({ data: {} });

    await expect(realApi.removeCartItem(undefined)).rejects.toThrow(/Invalid listing ID/);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// D13.3 — the floor converter keeps the "never NaN" contract
// ---------------------------------------------------------------------------

describe('D13.3 a non-numeric payout amount floors to zero, not NaN', () => {
  test('convertAmountFloor returns 0 for unparseable money', () => {
    // Defect (helpers): convertAmount() already treats a non-finite amount as
    // zero (money must never render "NaN"), but convertAmountFloor returned the
    // raw NaN — and it is the path the loyalty-credit preview uses.
    expect(convertAmountFloor('not-money', 'USD', 'GBP')).toBe(0);
  });
});
