import '@testing-library/jest-dom';
import React from 'react';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { toast } from 'react-toastify';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser } from '../../test-utils';
import SellerVerification from '../SellerVerification';

// Exact shape of GET /api/verification/me (server/routes/verification.js).
const payload = (overrides = {}) => ({
  verification: {
    status: 'not_submitted',
    submittedAt: null,
    reviewedAt: null,
    rejectionReason: '',
    reviewNote: '',
    documentKinds: [],
    requiredDocuments: ['government_id', 'selfie'],
  },
  reinstatement: null,
  flagged: false,
  requiresAdminReview: false,
  canRequestReenable: false,
  canCancelReinstatement: false,
  requestBlockedReason: '',
  documents: {
    required: ['government_id', 'selfie'],
    optional: ['proof_of_address', 'business_registration'],
    acceptedKinds: ['government_id', 'selfie', 'proof_of_address', 'business_registration'],
    maxFileBytes: 8 * 1024 * 1024,
    maxPdfPages: 7,
    acceptedTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'],
  },
  ...overrides,
});

const stubMe = (data) => {
  api.get.mockImplementation((url) => {
    if (url === '/verification/me') return Promise.resolve({ data });
    return Promise.resolve({ data: {} });
  });
};

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm();
});

describe('SellerVerification page', () => {
  test('shows the server PDF page limit and the upload form when nothing was submitted', async () => {
    stubMe(payload());
    renderPage(<SellerVerification />);

    expect(await screen.findByText(/identity not submitted/i)).toBeInTheDocument();
    expect(document.body).toHaveTextContent('at most 7 pages');
    expect(screen.getByRole('button', { name: /submit for verification/i })).toBeInTheDocument();
  });

  test('a failed load reports the failure instead of pretending nothing was submitted', async () => {
    api.get.mockRejectedValueOnce(new Error('network down'));
    renderPage(<SellerVerification />);

    expect(await screen.findByRole('button', { name: /try again/i })).toBeInTheDocument();
    expect(screen.queryByText(/identity not submitted/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /submit for verification/i })).not.toBeInTheDocument();

    stubMe(payload());
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByText(/identity not submitted/i)).toBeInTheDocument();
  });

  test('a pending review hides the form and says documents are with reviewers', async () => {
    stubMe(payload({
      verification: {
        ...payload().verification,
        status: 'pending',
        submittedAt: '2026-01-01T00:00:00.000Z',
        documentKinds: ['government_id', 'selfie'],
      },
    }));
    renderPage(<SellerVerification />);

    expect(await screen.findByText(/^under review$/i)).toBeInTheDocument();
    expect(screen.getByText(/most reviews finish within 1 business day/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /submit for verification/i })).not.toBeInTheDocument();
  });

  test('a rejection shows the reviewer reason and lets the seller resubmit', async () => {
    stubMe(payload({
      verification: {
        ...payload().verification,
        status: 'rejected',
        rejectionReason: 'The selfie is too blurry to match the ID',
      },
    }));
    renderPage(<SellerVerification />);

    expect(await screen.findByText(/verification rejected/i)).toBeInTheDocument();
    expect(screen.getByText(/the selfie is too blurry/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /submit for verification/i })).toBeInTheDocument();
  });

  test('a flagged account explains why reinstatement is blocked, using the server reason', async () => {
    stubMe(payload({
      flagged: true,
      canRequestReenable: false,
      requestBlockedReason: 'Upload your identity documents before requesting reinstatement.',
    }));
    renderPage(<SellerVerification />);

    expect(await screen.findByText(/your business is paused/i)).toBeInTheDocument();
    const button = screen.getByRole('button', { name: /request business reinstatement/i });
    expect(button).toBeDisabled();
    expect(screen.getByText(/upload your identity documents before requesting reinstatement/i)).toBeInTheDocument();
  });

  test('submits a reinstatement request with the reviewer message and reloads the state', async () => {
    stubMe(payload({ flagged: true, canRequestReenable: true }));
    api.post.mockResolvedValue({ data: { message: 'Reinstatement request submitted.' } });
    renderPage(<SellerVerification />);

    fireEvent.change(await screen.findByLabelText(/message to the reviewer/i), {
      target: { value: 'Refund issued and buyer confirmed.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /request business reinstatement/i }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/verification/reinstate', { message: 'Refund issued and buyer confirmed.' }),
    );
    await waitFor(() => expect(api.get.mock.calls.filter(([url]) => url === '/verification/me').length).toBeGreaterThan(1));
  });

  test('withdraws a pending request only after the seller confirms', async () => {
    stubMe(payload({
      flagged: true,
      canCancelReinstatement: true,
      reinstatement: { _id: 'r1', status: 'pending', message: 'Please review', createdAt: '2026-01-01T00:00:00.000Z' },
    }));
    api.post.mockResolvedValue({ data: { message: 'withdrawn' } });
    const confirm = jest.fn().mockResolvedValue(true);
    setConfirm(confirm);

    renderPage(<SellerVerification />);
    fireEvent.click(await screen.findByRole('button', { name: /withdraw request/i }));

    await waitFor(() => expect(confirm).toHaveBeenCalled());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/verification/reinstate/cancel'));
  });

  test('a declined request offers a new appeal instead of the initial one', async () => {
    stubMe(payload({
      flagged: true,
      canRequestReenable: true,
      reinstatement: {
        _id: 'r2',
        status: 'rejected',
        message: 'First attempt',
        createdAt: '2026-01-01T00:00:00.000Z',
        decisionNote: 'Identity still unverified.',
      },
    }));
    renderPage(<SellerVerification />);

    expect(await screen.findByText(/your last request was declined/i)).toBeInTheDocument();
    expect(screen.getByText(/identity still unverified/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /submit a new reinstatement request/i })).toBeInTheDocument();
  });
});
