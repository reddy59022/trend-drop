/**
 * Batch 8 — client seller pages.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents (see each test's comment for the defect).
 */
import '@testing-library/jest-dom';
import React from 'react';
import { screen, fireEvent, waitFor } from '@testing-library/react';

jest.mock('./services/api');
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));

import api, { acceptLegalDocuments } from './services/api';
import {
  setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock,
  renderPage, authUser,
} from './test-utils';

import PriceSuggestion from './pages/PriceSuggestion';
import BulkListingManager from './pages/BulkListingManager';
import SellerOnboarding from './pages/SellerOnboarding';

const listing = (overrides = {}) => ({
  _id: 'l1',
  title: 'Alpha Jacket',
  price: 40,
  currency: 'USD',
  images: [],
  category: 'Men',
  quantity: 2,
  available: true,
  sold: false,
  ...overrides,
});

let createObjectURL;
let revokeObjectURL;
let anchorClick;

beforeEach(() => {
  resetTestState(); resetApiMock(api);
  setAuth(authUser()); setThemeStore(); setCartStore(); setConfirm();
  createObjectURL = jest.fn(() => 'blob:template');
  revokeObjectURL = jest.fn();
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;
  anchorClick = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterEach(() => {
  anchorClick.mockRestore();
});

describe('D8.1 a failed similar-listings call keeps the price suggestion', () => {
  test('the suggestion is still rendered and no error alert appears', async () => {
    // Defect: both requests ran in one try/catch, so a failure of the secondary
    // "similar sold items" call threw away the suggestion and reported the
    // whole request as failed.
    api.post.mockImplementation((url) => {
      if (url === '/price-suggestions/suggest') {
        return Promise.resolve({
          data: {
            suggestedPrice: 120,
            priceRange: { min: 84, max: 156 },
            breakdown: { basePrice: 100, brandMultiplier: 1.2, conditionMultiplier: 1, seasonality: 1 },
          },
        });
      }
      return Promise.reject(new Error('similar lookup down'));
    });

    renderPage(<PriceSuggestion />);
    fireEvent.change(screen.getByPlaceholderText('e.g., Nike Air Max 2023'), { target: { value: 'Levi jacket' } });
    fireEvent.click(screen.getByRole('button', { name: /get price suggestion/i }));

    expect(await screen.findByText(/Suggested Price/i)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // The pre-fix page rendered "Failed to get price suggestion" next to the
    // successful suggestion, telling the seller the request had failed.
    expect(screen.queryByText(/failed to get price suggestion/i)).not.toBeInTheDocument();
  });
});

describe('D8.2 a partial suggestion response does not crash the page', () => {
  test('a suggestion without priceRange or breakdown still renders', async () => {
    // Defect: the render read suggestion.priceRange.min and
    // suggestion.breakdown.* unconditionally, so an older/partial response
    // unmounted the whole page after a successful request.
    api.post.mockImplementation((url) => (
      url === '/price-suggestions/suggest'
        ? Promise.resolve({ data: { suggestedPrice: 75 } })
        : Promise.resolve({ data: { similar: [] } })
    ));

    renderPage(<PriceSuggestion />);
    fireEvent.change(screen.getByPlaceholderText('e.g., Nike Air Max 2023'), { target: { value: 'Plain tee' } });
    fireEvent.click(screen.getByRole('button', { name: /get price suggestion/i }));

    expect(await screen.findByText(/Suggested Price/i)).toBeInTheDocument();
    expect(screen.queryByText(/Price Breakdown/i)).not.toBeInTheDocument();
  });
});

describe('D8.3 the price-suggestion error is announced', () => {
  test('the failure message is exposed as an alert', async () => {
    // Defect: the error was a plain div, so assistive technology never
    // announced the failed request.
    api.post.mockRejectedValue({ response: { data: { message: 'Market data unavailable' } } });

    renderPage(<PriceSuggestion />);
    fireEvent.change(screen.getByPlaceholderText('e.g., Nike Air Max 2023'), { target: { value: 'Boots' } });
    fireEvent.click(screen.getByRole('button', { name: /get price suggestion/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Market data unavailable');
  });
});

describe('D8.4 a failed bulk listing load is not reported as an empty catalogue', () => {
  test('an alert with retry is shown, and retry recovers the list', async () => {
    // Defect: the catch only toasted, so the page fell through to the
    // "No Listings Yet" empty state for a seller who has listings.
    api.get.mockRejectedValueOnce(new Error('network down'));

    renderPage(<BulkListingManager />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/could not load your listings/i);
    expect(screen.queryByText(/No Listings Yet/i)).not.toBeInTheDocument();

    api.get.mockResolvedValue({ data: { listings: [listing()] } });
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));

    expect(await screen.findByText('Alpha Jacket')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('D8.5 cancelling a bulk delete keeps the selection', () => {
  test('declining the confirmation leaves the checkboxes selected', async () => {
    // Defect: the cancel branch broke out of the switch but still reached the
    // shared setSelectedListings([]), silently clearing the seller's selection.
    api.get.mockResolvedValue({ data: { listings: [listing()] } });
    setConfirm(async () => false);

    renderPage(<BulkListingManager />);
    const checkbox = await screen.findByLabelText('Select Alpha Jacket');
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /delete selected/i }));

    await waitFor(() => expect(api.delete).not.toHaveBeenCalled());
    expect(screen.getByLabelText('Select Alpha Jacket').checked).toBe(true);
  });
});

describe('D8.6 the CSV template download releases its object URL', () => {
  test('the blob URL is revoked after the download starts', async () => {
    // Defect: only the export path revoked the object URL; every template
    // download leaked a blob for the lifetime of the document.
    api.get.mockResolvedValue({ data: { listings: [] } });

    renderPage(<BulkListingManager />);
    fireEvent.click(await screen.findByRole('button', { name: /download template/i }));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:template');
  });
});

describe('D8.7 a failed onboarding load shows an error, not zero progress', () => {
  test('an alert with retry replaces the 0%-complete steps', async () => {
    // Defect: the catch only toasted, so the page rendered "0% Complete" with
    // every step pending — indistinguishable from lost onboarding progress.
    api.get.mockImplementation((url) => {
      if (url === '/users/me/onboarding') return Promise.reject(new Error('network down'));
      return Promise.resolve({ data: { tips: [], versions: { seller: '2.0' } } });
    });

    renderPage(<SellerOnboarding />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/could not load your onboarding/i);
    expect(screen.queryByText(/0% Complete/i)).not.toBeInTheDocument();

    api.get.mockResolvedValue({
      data: { onboarding: { completed: false, currentStep: 0, steps: {} }, tips: [], versions: { seller: '2.0' } },
    });
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));

    expect(await screen.findByText(/Welcome to TrendDrop/i)).toBeInTheDocument();
  });
});

describe('D8.8 recording the seller agreement is not double-submitted', () => {
  test('two rapid clicks send one request and disable the button', async () => {
    // Defect: the button stayed enabled while the request was in flight, so a
    // double click recorded the same legal agreement twice.
    const pending = {};
    acceptLegalDocuments.mockImplementation(() => new Promise((resolve) => { pending.resolve = resolve; }));
    api.get.mockImplementation((url) => {
      if (url === '/users/me/onboarding') {
        return Promise.resolve({ data: { onboarding: { completed: false, currentStep: 0, steps: {} } } });
      }
      if (url === '/legal/documents') return Promise.resolve({ data: { versions: { seller: '2.0' } } });
      return Promise.resolve({ data: { tips: [] } });
    });

    renderPage(<SellerOnboarding />);
    const checkbox = await screen.findByRole('checkbox');
    fireEvent.click(checkbox);

    const button = screen.getByRole('button', { name: /record seller agreement/i });
    await waitFor(() => expect(button).not.toBeDisabled());
    fireEvent.click(button);
    fireEvent.click(button);

    expect(acceptLegalDocuments).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();

    pending.resolve({ data: {} });
    await waitFor(() => expect(button).not.toBeDisabled());
  });
});
