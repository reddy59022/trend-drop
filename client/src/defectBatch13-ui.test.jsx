/**
 * Defect batch 13 — client pages.
 *
 * Every test below was written first and failed against the code as it stood;
 * the fix that makes it pass is in the file named in its comment.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { screen, waitFor, fireEvent } from '@testing-library/react';

jest.mock('./services/api');
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('./services/native', () => ({
  __esModule: true,
  shareItem: jest.fn(async () => true),
  copyText: jest.fn(async () => true),
  hapticTap: jest.fn(),
  isNative: () => false,
  getSocketBaseURL: () => 'http://localhost:5000',
}));

import api, { getTransactions, getSearchColors, getSearchSizes, getSearchBrands } from './services/api';
import {
  setAuth,
  setThemeStore,
  setCartStore,
  setConfirm,
  resetTestState,
  resetApiMock,
  renderPage,
  authUser,
} from './test-utils';

import Settings from './pages/Settings';
import Transactions from './pages/Transactions';
import Search from './pages/Search';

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
// Settings
// ---------------------------------------------------------------------------

describe('B13C1 the social tab shows the links that are already saved', () => {
  test('a stored Instagram handle is loaded into the field', async () => {
    // Defect (Settings): socialLinks was never seeded from the user record, so
    // the tab always opened blank and the saved handles looked deleted.
    setAuth(authUser({ socialLinks: { instagram: 'vintagevault' } }));

    renderPage(<Settings />, { route: '/settings?tab=social' });

    expect(await screen.findByDisplayValue('vintagevault')).toBeInTheDocument();
  });
});

describe('B13C2 saving from another tab does not wipe stored social links', () => {
  test('the profile save carries the stored handle instead of an empty object', async () => {
    // Defect (Settings): handleSubmit always sent `socialLinks: formData.socialLinks
    // || {}`, and the form never held the stored values, so saving the Profile
    // tab (the default) wrote `{}` over every saved link.
    const auth = setAuth(authUser({ socialLinks: { instagram: 'vintagevault' } }));
    auth.updateProfile.mockResolvedValue({});

    renderPage(<Settings />, { route: '/settings' });

    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));

    await waitFor(() => expect(auth.updateProfile).toHaveBeenCalled());
    const payload = auth.updateProfile.mock.calls[0][0];
    expect(payload.socialLinks).toEqual(expect.objectContaining({ instagram: 'vintagevault' }));
  });
});

describe('B13C3 storefront settings are preserved when another tab is saved', () => {
  test('the tagline the seller saved earlier survives a profile save', async () => {
    // Defect (Settings): `store: formData.store || {}` had the same root cause
    // as the social links — the store record was never loaded into the form.
    const auth = setAuth(authUser({ store: { tagline: 'Vintage Vault' } }));
    auth.updateProfile.mockResolvedValue({});

    renderPage(<Settings />, { route: '/settings' });

    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));

    await waitFor(() => expect(auth.updateProfile).toHaveBeenCalled());
    expect(auth.updateProfile.mock.calls[0][0].store)
      .toEqual(expect.objectContaining({ tagline: 'Vintage Vault' }));
  });
});

describe('B13C5 an unparsable joined date is not rendered as Invalid Date', () => {
  test('the account tab shows a dash instead', async () => {
    // Defect (Settings): the account tab called `new Date(user.createdAt)
    // .toLocaleDateString()` directly, so a bad or missing stamp rendered the
    // literal "Invalid Date" under "Member since".
    setAuth(authUser({ createdAt: 'not-a-date' }));

    renderPage(<Settings />, { route: '/settings?tab=account' });

    await screen.findByText(/Member since/i);
    expect(screen.queryByText(/Invalid Date/i)).not.toBeInTheDocument();
  });
});

describe('B13C6 saving a new currency switches the display currency', () => {
  test('the chosen currency is applied to the app, not only stored', async () => {
    // Defect (Settings): persistence never reached the shared formatter, so
    // every price kept rendering in the old currency until a full reload.
    const auth = setAuth(authUser({ currency: 'USD' }));
    auth.updateProfile.mockResolvedValue({});
    const theme = setThemeStore({ currency: 'USD' });

    renderPage(<Settings />, { route: '/settings?tab=preferences' });

    fireEvent.change(screen.getByLabelText('Currency'), { target: { value: 'EUR' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));

    await waitFor(() => expect(theme.changeCurrency).toHaveBeenCalledWith('EUR'));
  });
});

describe('B13C7 the avatar picker is named and reachable', () => {
  test('the file input is labelled and not display:none', async () => {
    // Defect (Settings): the avatar input was `display: none` inside a label
    // with no text and no aria-label — invisible to assistive technology and
    // unreachable by keyboard.
    renderPage(<Settings />, { route: '/settings' });

    const input = document.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    expect(input.getAttribute('aria-label')).toMatch(/profile photo/i);
    expect(input.style.display).not.toBe('none');
  });
});

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

const txn = (overrides = {}) => ({
  _id: 'txn1',
  listing: { _id: 'listing1', title: 'Wool Coat', images: [] },
  buyer: { _id: 'user123', name: 'Test User' },
  seller: { _id: 'seller9', name: 'Seller Nine' },
  viewerRole: 'buyer',
  status: 'paid',
  currency: 'USD',
  paymentBreakdown: { subtotal: 20, shippingCost: 4, buyerProtectionFee: 1, totalPaid: 25 },
  createdAt: new Date().toISOString(),
  ...overrides,
});

describe('B13C8 an order whose listing was deleted has no dead link', () => {
  test('the title renders without a /listing/undefined link', async () => {
    // Defect (Transactions): the title was always a Link built from
    // `txn.listing?._id`, so an order whose listing no longer exists rendered
    // "/listing/undefined" — a link the API layer refuses to even request.
    getTransactions.mockResolvedValue({
      data: { transactions: [txn({ listing: null })], pagination: { total: 1, totalPages: 1, currentPage: 1 } },
    });

    renderPage(<Transactions />);

    expect(await screen.findByText('Listing unavailable')).toBeInTheDocument();
    const deadLinks = screen.queryAllByRole('link')
      .filter((link) => String(link.getAttribute('href') || '').includes('undefined'));
    expect(deadLinks).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

describe('B13C10 an inverted price range is explained instead of searching', () => {
  test('no listing request is sent and the shopper is told why', async () => {
    // Defect (Search): min 100 with max 10 was sent to the server, matched
    // nothing, and the page then reported "No items found" — reading as a real
    // empty result for a request that could never match.
    api.get.mockResolvedValue({ data: { listings: [], pagination: { total: 0, totalPages: 0 } } });
    getSearchBrands.mockResolvedValue({ data: [] });
    getSearchColors.mockResolvedValue({ data: [] });
    getSearchSizes.mockResolvedValue({ data: [] });

    renderPage(<Search />, { route: '/search' });

    // Count only catalogue reads: the page also asks for marketplace stats.
    const listingCalls = () => api.get.mock.calls
      .filter((call) => String(call[0]).startsWith('/listings?')).length;
    await waitFor(() => expect(listingCalls()).toBeGreaterThan(0));

    fireEvent.change(screen.getByLabelText('Minimum price'), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText('Maximum price'), { target: { value: '10' } });

    expect(await screen.findByText(/minimum price cannot be higher/i)).toBeInTheDocument();
    const inverted = api.get.mock.calls.filter((call) => {
      const url = String(call[0]);
      return url.includes('minPrice=100') && url.includes('maxPrice=10');
    });
    expect(inverted).toHaveLength(0);
  });
});

describe('B13C11 clearing the category clears its colour suggestions', () => {
  test('a colour that only exists in the old category is no longer offered', async () => {
    // Defect (Search): the suggestion effect only ever filled the lists, never
    // emptied them, so after clearing the category the sidebar still offered
    // the previous category's colours and sizes — filters that now match nothing.
    api.get.mockResolvedValue({ data: { listings: [], pagination: { total: 0, totalPages: 0 } } });
    getSearchBrands.mockResolvedValue({ data: [] });
    getSearchColors.mockResolvedValue({ data: [{ color: 'Emerald', count: 4 }] });
    getSearchSizes.mockResolvedValue({ data: [{ size: 'Petite', count: 2 }] });

    renderPage(<Search />, { route: '/search?category=Women' });

    expect(await screen.findByRole('button', { name: 'Emerald' })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /Clear All/i })[0]);

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Emerald' })).not.toBeInTheDocument());
  });
});
