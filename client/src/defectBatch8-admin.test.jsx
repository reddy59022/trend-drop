/**
 * Batch 8 — client admin, legal, help and B2B pages.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents (see each test's comment for the defect).
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

jest.mock('./services/api');
jest.mock('./services/features', () => ({
  __esModule: true,
  getFeatureFlags: jest.fn(() => Promise.resolve({ internationalShippingEnabled: true })),
}));
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({ __esModule: true, Elements: ({ children }) => <div>{children}</div> }));

import api from './services/api';
import { toast } from 'react-toastify';
import {
  setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock,
  authUser, adminUser, renderPage, renderPageWithRoute,
} from './test-utils';

import CrossBorder from './pages/CrossBorder';
import EnterpriseApi from './pages/EnterpriseApi';
import LegalAdmin from './pages/LegalAdmin';
import FraudProtection from './pages/FraudProtection';
import LegalDocument from './pages/LegalDocument';
import Admin from './pages/Admin';

beforeEach(() => {
  resetTestState(); resetApiMock(api);
  setAuth(authUser()); setThemeStore(); setCartStore(); setConfirm();
  toast.error.mockClear(); toast.success.mockClear();
  api.get.mockResolvedValue({ data: {} });
  api.post.mockResolvedValue({ data: {} });
  api.put.mockResolvedValue({ data: {} });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('D8.1 CrossBorder saves once per click', () => {
  test('a double click on Save Settings sends a single PUT', async () => {
    // Defect: handleSave had no in-flight guard, so two clicks while the first
    // request was open sent two PUTs (and two refetches) of the same settings.
    api.get.mockImplementation((url) => {
      if (url === '/cross-border/countries') {
        return Promise.resolve({ data: [{ code: 'US', name: 'United States' }] });
      }
      return Promise.resolve({ data: { country: 'US', currency: 'USD', taxId: '' } });
    });
    let release;
    api.put.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ data: {} }); }));

    renderPage(<CrossBorder />);
    const save = await screen.findByRole('button', { name: /save settings/i });
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    release();
  });
});

describe('D8.2 CrossBorder does not overwrite settings it could not read', () => {
  test('a failed load shows an alert, retries, and keeps Save disabled until it loads', async () => {
    // Defect: the GET failure only raised a toast; the form kept the local
    // defaults and Save wrote them over the account's stored settings.
    api.get.mockRejectedValueOnce(new Error('offline'));
    api.get.mockImplementation((url) => {
      if (url === '/cross-border/countries') {
        return Promise.resolve({ data: [{ code: 'US', name: 'United States' }] });
      }
      return Promise.resolve({ data: { country: 'US', currency: 'USD', taxId: 'T-1' } });
    });

    renderPage(<CrossBorder />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load/i);
    const save = screen.getByRole('button', { name: /save settings/i });
    expect(save).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /save settings/i })).toBeEnabled());
    expect(api.put).not.toHaveBeenCalled();
  });
});

describe('D8.3 EnterpriseApi exports once per click', () => {
  test('a double click on Export Listings posts a single export', async () => {
    // Defect: handleExport was fire-and-forget, so two clicks queued two
    // (potentially expensive) bulk exports.
    api.get.mockResolvedValue({ data: { listings: [] } });
    let release;
    api.post.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ data: { recordCount: 3 } }); }));

    renderPage(<EnterpriseApi />);
    const button = await screen.findByRole('button', { name: /export listings/i });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    release();
  });
});

describe('D8.4 EnterpriseApi reports a failed access check', () => {
  test('a rejected listings request shows an alert with retry', async () => {
    // Defect: a 403/500 from /enterprise/listings was only logged and toasted,
    // then the page rendered the full suite as if the account were entitled.
    api.get.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { response: { status: 403, data: { message: 'Enterprise access required' } } }));

    renderPage(<EnterpriseApi />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/enterprise access required|could not load/i);
    expect(screen.getByRole('button', { name: /try again|retry/i })).toBeInTheDocument();
  });
});

describe('D8.5 LegalAdmin publishes once per click', () => {
  test('a double click on Publish calls publishLegalPolicyPack once', async () => {
    // Defect: `action()` had no in-flight guard, so a fast double click could
    // submit, approve or publish the same policy pack twice.
    const pack = {
      _id: 'pack1', country: 'DE', version: 'DE-2026.1', status: 'approved',
      requiredLanguages: [], signoffs: [], documents: [],
    };
    const { listLegalPolicyPacks } = require('./services/api');
    listLegalPolicyPacks.mockResolvedValue({ data: { packs: [pack] } });
    const { listLegalPolicyTargets, getLegalPolicyReadiness } = require('./services/api');
    listLegalPolicyTargets.mockResolvedValue({ data: { targets: [] } });
    getLegalPolicyReadiness.mockResolvedValue({ data: { allReady: false } });
    const { publishLegalPolicyPack } = require('./services/api');
    let release;
    publishLegalPolicyPack.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ data: {} }); }));

    renderPage(<LegalAdmin />);
    const publish = await screen.findByRole('button', { name: /^publish$/i });
    fireEvent.click(publish);
    fireEvent.click(publish);
    await waitFor(() => expect(publishLegalPolicyPack).toHaveBeenCalledTimes(1));
    release();
  });
});

describe('D8.6 LegalAdmin refuses an empty draft', () => {
  test('submitting without a country or version does not call the API', async () => {
    // Defect: the create form had no client validation, so an empty country and
    // version were sent to the server and only failed there.
    const { listLegalPolicyPacks, listLegalPolicyTargets, getLegalPolicyReadiness, createLegalPolicyPack } = require('./services/api');
    listLegalPolicyPacks.mockResolvedValue({ data: { packs: [] } });
    listLegalPolicyTargets.mockResolvedValue({ data: { targets: [] } });
    getLegalPolicyReadiness.mockResolvedValue({ data: { allReady: false } });

    renderPage(<LegalAdmin />);
    fireEvent.click(await screen.findByRole('button', { name: /create draft/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/country|version/i);
    expect(createLegalPolicyPack).not.toHaveBeenCalled();
  });
});

describe('D8.7 FraudProtection does not present defaults as real settings', () => {
  test('a failed settings load shows an alert and a retry', async () => {
    // Defect: the settings failure was only logged; the card rendered the
    // hard-coded fallback thresholds ($500, 5/hr, ...) as the platform's real
    // configuration.
    api.get.mockRejectedValueOnce(new Error('offline'));

    renderPage(<FraudProtection />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load fraud settings/i);
    expect(screen.getByRole('button', { name: /try again|retry/i })).toBeInTheDocument();
  });
});

describe('D8.8 Admin reviews a verification once per click', () => {
  test('a double click on Approve calls reviewSellerBadge once', async () => {
    // Defect: handleReviewSellerBadge had no in-flight guard, so a fast double
    // click sent two review decisions for the same seller.
    setAuth(adminUser());
    api.get.mockResolvedValue({ data: {} });
    const { getPendingSellerVerifications, reviewSellerBadge } = require('./services/api');
    getPendingSellerVerifications.mockResolvedValue({
      data: { badges: [{ _id: 'badge1', userId: { _id: 'seller1', name: 'Seller One', email: 's@example.com', country: 'US' }, updatedAt: '2026-01-01T00:00:00.000Z' }] },
    });
    let release;
    reviewSellerBadge.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ data: {} }); }));

    render(
      <MemoryRouter initialEntries={['/admin?tab=verifications']}>
        <Routes>
          <Route path="/admin" element={<Admin />} />
        </Routes>
      </MemoryRouter>
    );

    const approve = await screen.findByRole('button', { name: /approve/i });
    fireEvent.click(approve);
    fireEvent.click(approve);
    await waitFor(() => expect(reviewSellerBadge).toHaveBeenCalledTimes(1));
    release();
  });
});

describe('D8.9 Admin tables are labelled with the section they show', () => {
  test('the verifications table caption names verifications, not payouts', async () => {
    // Defect: the verifications and insurance tables reused the captions of
    // earlier sections ("Admin payout requests", "Admin subscriptions"), so a
    // screen reader announced the wrong table name.
    setAuth(adminUser());
    api.get.mockResolvedValue({ data: {} });
    const { getPendingSellerVerifications } = require('./services/api');
    getPendingSellerVerifications.mockResolvedValue({ data: { badges: [] } });

    render(
      <MemoryRouter initialEntries={['/admin?tab=verifications']}>
        <Routes>
          <Route path="/admin" element={<Admin />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => expect(getPendingSellerVerifications).toHaveBeenCalled());
    expect(await screen.findByRole('table', { name: /seller verification/i })).toBeInTheDocument();
  });
});

describe('D8.10 LegalDocument keeps a way back on failure', () => {
  test('a failed document load still links to the legal center', async () => {
    // Defect: the error state replaced the whole article, including the
    // "Legal center" back link, leaving the reader stranded.
    const { getLegalDocument } = require('./services/api');
    getLegalDocument.mockRejectedValue(new Error('not found'));

    renderPageWithRoute(<LegalDocument />, { route: '/legal/terms', path: '/legal/:type' });

    expect(await screen.findByText(/unavailable/i)).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: /legal center/i });
    expect(links.some((link) => link.getAttribute('href') === '/legal')).toBe(true);
  });
});
