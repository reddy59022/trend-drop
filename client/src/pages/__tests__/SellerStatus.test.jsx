import '@testing-library/jest-dom';
import React from 'react';
import { screen, waitFor, fireEvent } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser } from '../../test-utils';
import SellerStatus from '../SellerStatus';

const steps = (overrides = {}) => [
  { key: 'profileSetup', label: 'Profile setup', required: true, completed: true },
  { key: 'firstListing', label: 'First listing', required: false, completed: true },
  { key: 'identityVerification', label: 'Identity verification', required: false, completed: false },
  { key: 'shippingSetup', label: 'Shipping setup', required: true, completed: false },
  { key: 'paymentSetup', label: 'Payment setup', required: true, completed: false },
  { key: 'tipsReview', label: 'Seller tips', required: true, completed: false },
].map((step) => ({ ...step, ...(overrides[step.key] || {}) }));

const fixture = (overrides = {}) => ({
  state: 'setup_incomplete',
  severity: 'warning',
  label: 'Setup incomplete',
  canSell: false,
  listingsVisible: false,
  visibilityNotice: 'Buyers cannot see your listings until seller onboarding and your ship-from address are complete.',
  blockers: [{ code: 'ONBOARDING_INCOMPLETE', message: 'Finish seller onboarding before creating a listing.' }],
  onboarding: {
    completed: false,
    progress: 40,
    requiredComplete: false,
    steps: steps(),
    completedAt: null,
  },
  verification: {
    status: 'not_submitted',
    documentsUploaded: 0,
    documentsRequired: ['government_id', 'selfie'],
    missingDocuments: ['government_id', 'selfie'],
    documentsComplete: false,
    requiredForSelling: false,
    submittedAt: null,
    rejectionReason: '',
  },
  probation: {
    active: true,
    ordersReceived: 2,
    orderLimit: 5,
    remainingOrders: 3,
    issueCount: 1,
    issueThreshold: 5,
    issueWindow: 20,
    remainingIssues: 4,
    underReview: false,
    reviewState: 'none',
  },
  moderation: { status: 'clear', requiresAdminReview: false },
  hiddenListings: 0,
  ...overrides,
});

const stubStatus = (data) => {
  api.get.mockImplementation((url) => {
    if (url === '/seller/status') return Promise.resolve({ data });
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

describe('Seller status page', () => {
  test('shows the visibility warning and the warning chip while setup is incomplete', async () => {
    stubStatus(fixture());
    renderPage(<SellerStatus />);

    // Wait for the loaded state first: the loading branch renders its own h1,
    // and asserting on that node after React swaps it out fails as detached.
    expect(await screen.findByText('Setup incomplete')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /seller status/i })).toBeInTheDocument();
    expect(screen.getByText(/buyers cannot see your listings until seller onboarding/i)).toBeInTheDocument();
    expect(screen.getByText(/finish seller onboarding/i)).toBeInTheDocument();
  });

  test('renders onboarding progress and every step with a text state, not colour alone', async () => {
    stubStatus(fixture());
    renderPage(<SellerStatus />);

    const bar = await screen.findByRole('progressbar', { name: /onboarding progress/i });
    expect(bar).toHaveAttribute('aria-valuenow', '40');
    expect(screen.getByText('Profile setup')).toBeInTheDocument();
    expect(screen.getByText('Shipping setup')).toBeInTheDocument();
    // The step row and the documents link both carry the name — by design.
    expect(screen.getAllByText('Identity verification').length).toBeGreaterThan(0);
    // Two states, both spelled out.
    expect(screen.getAllByText(/^Complete$/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/^Pending$/i).length).toBeGreaterThan(0);
  });

  test('counts identity documents and links to the verification screen', async () => {
    stubStatus(fixture());
    renderPage(<SellerStatus />);

    await screen.findByRole('heading', { name: /seller status/i });
    expect(screen.getByText(/0 of 2 documents uploaded/i)).toBeInTheDocument();
    expect(screen.getByText(/government id/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /identity verification/i })).toHaveAttribute('href', '/seller/verification');
  });

  test('shows the first-five and twenty-order trust window from live counts', async () => {
    stubStatus(fixture());
    renderPage(<SellerStatus />);

    await screen.findByRole('heading', { name: /seller status/i });
    expect(screen.getByText(/2 of 5 orders/i)).toBeInTheDocument();
    expect(screen.getByText(/1 of 5 buyer issues/i)).toBeInTheDocument();
    expect(screen.getByText(/first 20 orders/i)).toBeInTheDocument();
    expect(screen.getByText(/on probation for 3 more orders/i)).toBeInTheDocument();
  });

  test('the documents chip follows the document status, not the account colour', async () => {
    stubStatus(fixture({
      state: 'ready', severity: 'success', label: 'Ready to sell', canSell: true, listingsVisible: true,
      visibilityNotice: 'Your listings are visible to buyers.', blockers: [],
      verification: {
        status: 'not_submitted', documentsUploaded: 0, documentsRequired: ['government_id', 'selfie'],
        missingDocuments: ['government_id', 'selfie'], documentsComplete: false, requiredForSelling: false,
        submittedAt: null, rejectionReason: '',
      },
    }));
    renderPage(<SellerStatus />);

    const chip = await screen.findByText('Not submitted');
    // Not warning-amber: nothing is wrong, the seller simply has not uploaded.
    expect(chip.closest('.td-status-chip')).toHaveClass('td-tone-neutral');
  });

  test('documents are only called needed when they actually block selling', async () => {
    stubStatus(fixture({
      state: 'under_review', severity: 'warning', label: 'Under review', canSell: false, listingsVisible: false,
      visibilityNotice: 'Buyers cannot see your listings while we review your account.',
      blockers: ['Identity verification is under review.'],
      verification: {
        status: 'pending', documentsUploaded: 0, documentsRequired: ['government_id', 'selfie'],
        missingDocuments: ['government_id', 'selfie'], documentsComplete: false, requiredForSelling: true,
        submittedAt: '2026-01-01T00:00:00.000Z', rejectionReason: '',
      },
    }));
    const { unmount } = renderPage(<SellerStatus />);
    expect(await screen.findByText(/needed — government id/i)).toBeInTheDocument();
    unmount();

    stubStatus(fixture({
      state: 'ready', severity: 'success', label: 'Ready to sell', canSell: true, listingsVisible: true,
      visibilityNotice: 'Your listings are visible to buyers.', blockers: [],
      verification: {
        status: 'not_submitted', documentsUploaded: 0, documentsRequired: ['government_id', 'selfie'],
        missingDocuments: ['government_id', 'selfie'], documentsComplete: false, requiredForSelling: false,
        submittedAt: null, rejectionReason: '',
      },
    }));
    renderPage(<SellerStatus />);
    expect(await screen.findByText(/only if we ask — government id/i)).toBeInTheDocument();
    expect(screen.queryByText(/needed — government id/i)).not.toBeInTheDocument();
    expect(screen.getByText(/we request these only if a review needs/i)).toBeInTheDocument();
    expect(screen.getByText(/only if we ask — government id/i)).toHaveClass('is-optional');
  });

  test('a ready seller gets a success chip and the visible-to-buyers message', async () => {
    stubStatus(fixture({
      state: 'ready',
      severity: 'success',
      label: 'Ready to sell',
      canSell: true,
      listingsVisible: true,
      visibilityNotice: 'Your listings are visible to buyers.',
      blockers: [],
      onboarding: { completed: true, progress: 100, requiredComplete: true, steps: steps({ shippingSetup: { completed: true }, paymentSetup: { completed: true }, tipsReview: { completed: true } }), completedAt: '2026-01-01T00:00:00.000Z' },
    }));
    renderPage(<SellerStatus />);

    await screen.findByRole('heading', { name: /seller status/i });
    expect(screen.getByText('Ready to sell')).toBeInTheDocument();
    expect(screen.getByText(/your listings are visible to buyers/i)).toBeInTheDocument();
  });

  test('an account under review shows the danger state, the hold and what unblocks it', async () => {
    stubStatus(fixture({
      state: 'under_review',
      severity: 'danger',
      label: 'Under review',
      canSell: false,
      listingsVisible: false,
      visibilityNotice: 'Buyers cannot see your listings while your account is under trust review. Upload the requested identity documents and request reinstatement to be reviewed.',
      blockers: [{ code: 'SELLER_UNDER_REVIEW', message: 'Your account is under trust review after a buyer issue on an early order.' }],
      verification: {
        status: 'not_submitted', documentsUploaded: 0, documentsRequired: ['government_id', 'selfie'],
        missingDocuments: ['government_id', 'selfie'], documentsComplete: false, requiredForSelling: true,
        submittedAt: null, rejectionReason: '',
      },
      probation: {
        active: true, ordersReceived: 2, orderLimit: 5, remainingOrders: 3,
        issueCount: 1, issueThreshold: 5, issueWindow: 20, remainingIssues: 4,
        underReview: true, reviewState: 'pending', reviewOrderNumber: 2,
      },
    }));
    renderPage(<SellerStatus />);

    await screen.findByRole('heading', { name: /seller status/i });
    expect(screen.getByText('Under review')).toBeInTheDocument();
    expect(screen.getByText(/upload the requested identity documents/i)).toBeInTheDocument();
    expect(screen.getByText(/review is pending/i)).toBeInTheDocument();
  });

  test('a failed load offers a retry that refetches', async () => {
    api.get.mockRejectedValueOnce(new Error('network down'));
    renderPage(<SellerStatus />);

    const retry = await screen.findByRole('button', { name: /try again/i });
    stubStatus(fixture());
    fireEvent.click(retry);

    await waitFor(() => expect(screen.getByText('Setup incomplete')).toBeInTheDocument());
  });
});
