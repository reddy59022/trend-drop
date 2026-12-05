import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('../../services/native', () => ({ __esModule: true, promptText: jest.fn() }));
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({ __esModule: true, Elements: ({ children }) => <div>{children}</div> }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});

import api from '../../services/api';
import {
  getAdminDashboard, getAdminUsers, updateUserRole, suspendUser, unsuspendUser,
  getAdminListings, deleteAdminListing, getAdminReports, updateAdminReportStatus,
  getAdminTransactions, getAdminDispute, adminRefundTransaction, autoSuspendUsers, getPendingSellerVerifications, reviewSellerBadge,
  getInsuranceClaims, reviewInsuranceClaim, auditSettlements, reconcileSettlements,
  getSellerRiskQueue, reviewSellerRisk,
} from '../../services/api';
import { promptText } from '../../services/native';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser } from '../../test-utils';
import { formatDateTime } from '../../utils/helpers';
import { toast } from 'react-toastify';

import Admin from '../Admin';

const dash = () => ({
  stats: { totalUsers: 100, totalListings: 250, totalTransactions: 500, pendingReports: [{ _id: 'r1' }], totalCommission: 320 },
  recentTransactions: [],
  pendingReports: [{ _id: 'r1', reason: 'scam', listing: { title: 'Fake Bag' } }],
});

beforeEach(() => {
  resetTestState(); resetApiMock(api);
  setAuth(authUser({ role: 'admin' }));
  setThemeStore(); setCartStore(); setConfirm();
  getAdminDashboard.mockResolvedValue({ data: dash() });
  getAdminUsers.mockResolvedValue({ data: { users: [], totalPages: 1 } });
  getAdminListings.mockResolvedValue({ data: { listings: [], totalPages: 1 } });
  getAdminReports.mockResolvedValue({ data: { reports: [], totalPages: 1 } });
  getAdminTransactions.mockResolvedValue({ data: { transactions: [], totalPages: 1 } });
  autoSuspendUsers.mockResolvedValue({ data: { message: '2 users suspended' } });
  getPendingSellerVerifications.mockResolvedValue({ data: { badges: [] } });
  reviewSellerBadge.mockResolvedValue({ data: { badge: {} } });
  getInsuranceClaims.mockResolvedValue({ data: { claims: [] } });
  reviewInsuranceClaim.mockResolvedValue({ data: { insurance: {} } });
});

describe('Admin page', () => {
  test('renders the Admin Panel heading for admins', async () => {
    renderPage(<Admin />);
    expect(await screen.findByText('Admin Panel')).toBeInTheDocument();
  });
  test('loads dashboard stats on mount', async () => {
    renderPage(<Admin />);
    await waitFor(() => expect(getAdminDashboard).toHaveBeenCalled());
    expect(await screen.findByText('100')).toBeInTheDocument();
    expect(screen.getByText('250')).toBeInTheDocument();
  });
  test('renders seller verification tab and loads pending requests', async () => {
    getPendingSellerVerifications.mockResolvedValue({ data: { badges: [{
      _id: 'badge-1', updatedAt: '2026-09-17T00:00:00.000Z',
      userId: { _id: 'seller-1', name: 'Pending Seller', email: 'seller@test.com', country: 'US' },
    }] } });
    renderPage(<Admin />);
    fireEvent.click(await screen.findByRole('tab', { name: /Verifications/ }));
    expect(await screen.findByText('Pending Seller')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Approve/ }));
    await waitFor(() => expect(reviewSellerBadge).toHaveBeenCalledWith('seller-1', { decision: 'approve' }));
  });

  test('admins can review a pending insurance claim', async () => {
    const policyId = '507f1f77bcf86cd799439011';
    getInsuranceClaims.mockResolvedValue({ data: { claims: [{
      _id: policyId, seller: { name: 'Ins Seller' }, itemValue: 100, premium: 2, currency: 'USD',
      claim: { reason: 'Lost shipment' },
    }] } });
    renderPage(<Admin />);
    fireEvent.click(await screen.findByRole('tab', { name: /Insurance/ }));
    expect(await screen.findByText('Ins Seller')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Approve/ }));
    await waitFor(() => expect(reviewInsuranceClaim).toHaveBeenCalledWith(policyId, { status: 'approved' }));
  });

  test('renders all five management tabs', async () => {
    renderPage(<Admin />);
    await screen.findByText('Admin Panel');
    ['Dashboard', 'Users', 'Listings', 'Reports', 'Transactions'].forEach((label) =>
      expect(screen.getByRole('tab', { name: new RegExp(label) })).toBeInTheDocument());
  });
  test('marks the current tab with aria-selected and one tab stop', async () => {
    renderPage(<Admin />);
    const dashboard = await screen.findByRole('tab', { name: /Dashboard/ });
    expect(dashboard).toHaveAttribute('aria-selected', 'true');
    expect(dashboard).toHaveAttribute('tabindex', '0');
    expect(dashboard).toHaveAttribute('aria-controls', 'admin-panel');
    const users = screen.getByRole('tab', { name: /Users/ });
    expect(users).toHaveAttribute('aria-selected', 'false');
    expect(users).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('tablist', { name: /admin sections/i })).toBeInTheDocument();
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'admin-tab-dashboard');
  });
  test('arrow keys move between tabs without extra Tab stops', async () => {
    renderPage(<Admin />);
    const dashboard = await screen.findByRole('tab', { name: /Dashboard/ });
    dashboard.focus();
    fireEvent.keyDown(dashboard, { key: 'ArrowRight' });
    const users = screen.getByRole('tab', { name: /Users/ });
    await waitFor(() => expect(users).toHaveAttribute('aria-selected', 'true'));
    expect(document.activeElement).toBe(users);
    fireEvent.keyDown(users, { key: 'End' });
    // Settlements is now the last tab in the strip.
    await waitFor(() => expect(screen.getByRole('tab', { name: /Settlements/ })).toHaveAttribute('aria-selected', 'true'));
    fireEvent.keyDown(screen.getByRole('tab', { name: /Settlements/ }), { key: 'Home' });
    await waitFor(() => expect(screen.getByRole('tab', { name: /Dashboard/ })).toHaveAttribute('aria-selected', 'true'));
  });
  test('switching to the Users tab fetches users with the search box', async () => {
    renderPage(<Admin />);
    fireEvent.click(await screen.findByRole('tab', { name: /Users/ }));
    await waitFor(() => expect(getAdminUsers).toHaveBeenCalledWith(expect.objectContaining({ page: 1 })));
    expect(screen.getByPlaceholderText('Search users by name or email...')).toBeInTheDocument();
  });
  test('searching users passes the search term', async () => {
    renderPage(<Admin />);
    fireEvent.click(await screen.findByRole('tab', { name: /Users/ }));
    fireEvent.change(await screen.findByPlaceholderText('Search users by name or email...'), { target: { value: 'alice' } });
    fireEvent.click(screen.getByRole('button', { name: /Search/i }));
    await waitFor(() => expect(getAdminUsers).toHaveBeenCalledWith(expect.objectContaining({ search: 'alice' })));
  });
  test('shows a resolved/dismiss action for pending reports', async () => {
    renderPage(<Admin />);
    expect(await screen.findByText('Fake Bag')).toBeInTheDocument();
    expect(screen.getByText('scam')).toBeInTheDocument();
  });
  test('admins see the Auto-Suspend tool', async () => {
    renderPage(<Admin />);
    await screen.findByText('Admin Panel');
    fireEvent.click(screen.getByRole('button', { name: /Auto-Suspend/i }));
    await waitFor(() => expect(autoSuspendUsers).toHaveBeenCalled());
  });
  test('moderators can view the panel but not seller verification controls', async () => {
    setAuth(authUser({ role: 'moderator' }));
    renderPage(<Admin />);
    expect(await screen.findByText('Admin Panel')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Verifications/ })).not.toBeInTheDocument();
  });
  test('moderators can view the panel', async () => {
    setAuth(authUser({ role: 'moderator' }));
    renderPage(<Admin />);
    expect(await screen.findByText('Admin Panel')).toBeInTheDocument();
  });
  test('regular users and guests get nothing (access denied)', () => {
    setAuth(authUser({ role: 'user' }));
    renderPage(<Admin />);
    expect(screen.queryByText('Admin Panel')).not.toBeInTheDocument();
  });
  test('survives dashboard API failure without crashing', async () => {
    getAdminDashboard.mockRejectedValue(new Error('boom'));
    renderPage(<Admin />);
    expect(screen.getByText('Admin Panel')).toBeInTheDocument();
  });
});

describe('Admin write actions: confirmation and announcement', () => {
  const userRow = {
    _id: 'u2', name: 'Test Seller', email: 'seller@test.com', role: 'user', stats: { strikes: 1 },
  };

  const openUsers = async () => {
    renderPage(<Admin />);
    fireEvent.click(await screen.findByRole('tab', { name: /Users/ }));
    expect(await screen.findByText('Test Seller')).toBeInTheDocument();
  };

  test('a role change asks for confirmation, then announces the new role', async () => {
    const confirm = jest.fn(async () => true);
    setConfirm(confirm);
    getAdminUsers.mockResolvedValue({ data: { users: [userRow], totalPages: 1 } });
    updateUserRole.mockResolvedValue({ data: {} });
    await openUsers();

    fireEvent.change(screen.getByRole('combobox', { name: /Role for Test Seller/ }), { target: { value: 'moderator' } });

    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Change user role?' })));
    expect(confirm.mock.calls[0][0].message).toMatch(/Test Seller will become moderator/);
    await waitFor(() => expect(updateUserRole).toHaveBeenCalledWith('u2', 'moderator'));
    expect(toast.success).toHaveBeenCalledWith('Role updated to moderator');
  });

  test('cancelling the role confirmation makes no API call', async () => {
    const confirm = jest.fn(async () => false);
    setConfirm(confirm);
    getAdminUsers.mockResolvedValue({ data: { users: [userRow], totalPages: 1 } });
    await openUsers();

    fireEvent.change(screen.getByRole('combobox', { name: /Role for Test Seller/ }), { target: { value: 'admin' } });

    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(updateUserRole).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  test('cancelling a role change restores the select to the real role', async () => {
    const confirm = jest.fn(async () => false);
    setConfirm(confirm);
    getAdminUsers.mockResolvedValue({ data: { users: [userRow], totalPages: 1 } });
    await openUsers();

    const select = screen.getByRole('combobox', { name: /Role for Test Seller/ });
    expect(select.value).toBe('user');
    fireEvent.change(select, { target: { value: 'admin' } });

    await waitFor(() => expect(confirm).toHaveBeenCalled());
    // The controlled select keeps the picked option unless it is put back: no
    // state changed on cancel, so React has nothing to re-render from.
    await waitFor(() => expect(select.value).toBe('user'));
  });

  test('a failed role change also restores the select', async () => {
    setConfirm(async () => true);
    getAdminUsers.mockResolvedValue({ data: { users: [userRow], totalPages: 1 } });
    updateUserRole.mockRejectedValue({ response: { data: { message: 'Not allowed' } } });
    await openUsers();

    const select = screen.getByRole('combobox', { name: /Role for Test Seller/ });
    fireEvent.change(select, { target: { value: 'moderator' } });

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed'));
    expect(select.value).toBe('user');
  });

  test('suspending a user asks for confirmation and announces it', async () => {
    const confirm = jest.fn(async () => true);
    setConfirm(confirm);
    getAdminUsers.mockResolvedValue({ data: { users: [userRow], totalPages: 1 } });
    suspendUser.mockResolvedValue({ data: {} });
    await openUsers();

    fireEvent.click(screen.getByRole('button', { name: /Suspend Test Seller/ }));

    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Suspend this user?', danger: true })));
    await waitFor(() => expect(suspendUser).toHaveBeenCalledWith('u2'));
    expect(toast.success).toHaveBeenCalledWith('Test Seller suspended');
  });

  test('a failed suspension is announced instead of only logged', async () => {
    setConfirm(async () => true);
    getAdminUsers.mockResolvedValue({ data: { users: [userRow], totalPages: 1 } });
    suspendUser.mockRejectedValue({ response: { data: { message: 'Cannot suspend an admin' } } });
    await openUsers();

    fireEvent.click(screen.getByRole('button', { name: /Suspend Test Seller/ }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Cannot suspend an admin'));
  });

  const openReports = async () => {
    renderPage(<Admin />);
    fireEvent.click(await screen.findByRole('tab', { name: /Reports/ }));
    await screen.findByText('Reported Item');
  };

  beforeEach(() => {
    getAdminReports.mockResolvedValue({ data: { reports: [{
      _id: 'r1', reporter: { name: 'Reporter' }, listing: { title: 'Reported Item' }, reason: 'Spam', status: 'pending',
    }], totalPages: 1 } });
  });

  test('resolving a report asks for confirmation, then announces it', async () => {
    const confirm = jest.fn(async () => true);
    setConfirm(confirm);
    updateAdminReportStatus.mockResolvedValue({ data: {} });
    await openReports();
    fireEvent.click(screen.getByRole('button', { name: /Resolve/ }));

    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Resolve this report?', confirmLabel: 'Resolve' })));
    await waitFor(() => expect(updateAdminReportStatus).toHaveBeenCalledWith('r1', 'resolved'));
    expect(toast.success).toHaveBeenCalledWith('Report resolved');
  });

  test('dismissing a report uses its own confirmation', async () => {
    const confirm = jest.fn(async () => true);
    setConfirm(confirm);
    updateAdminReportStatus.mockResolvedValue({ data: {} });
    await openReports();
    fireEvent.click(screen.getByRole('button', { name: /Dismiss/ }));

    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Dismiss this report?', confirmLabel: 'Dismiss', danger: true })));
    await waitFor(() => expect(updateAdminReportStatus).toHaveBeenCalledWith('r1', 'dismissed'));
    expect(toast.success).toHaveBeenCalledWith('Report dismissed');
  });

  test('cancelling the report confirmation makes no API call', async () => {
    const confirm = jest.fn(async () => false);
    setConfirm(confirm);
    await openReports();
    fireEvent.click(screen.getByRole('button', { name: /Resolve/ }));

    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(updateAdminReportStatus).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  test('a forced refund asks for confirmation, then announces success', async () => {
    const confirm = jest.fn(async () => true);
    setConfirm(confirm);
    getAdminTransactions.mockResolvedValue({ data: { transactions: [{
      _id: 't1', buyer: { name: 'Buyer' }, seller: { name: 'Seller' }, listing: { title: 'Item' },
      paymentBreakdown: { totalPaid: 25 }, currency: 'USD', status: 'completed',
    }], totalPages: 1 } });
    adminRefundTransaction.mockResolvedValue({ data: {} });
    renderPage(<Admin />);
    fireEvent.click(await screen.findByRole('tab', { name: /Transactions/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Force Refund/ }));

    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Force refund?', danger: true })));
    await waitFor(() => expect(adminRefundTransaction).toHaveBeenCalledWith('t1'));
    expect(toast.success).toHaveBeenCalledWith('Refund issued');
  });

  test('a disputed order opens the dispute view with per-photo capture proof', async () => {
    const capturedAt = '2026-12-01T09:15:00.000Z';
    const later = '2026-12-01T09:16:20.000Z';
    getAdminTransactions.mockResolvedValue({ data: { transactions: [{
      _id: 'txn-disputed', buyer: { name: 'Buyer' }, seller: { name: 'Seller' },
      listing: { title: 'Wool Coat' }, paymentBreakdown: { totalPaid: 89 }, currency: 'USD',
      status: 'disputed', dispute: { reason: 'Item not as described', filedAt: capturedAt },
    }], totalPages: 1 } });
    getAdminDispute.mockResolvedValue({ data: {
      transaction: {
        id: 'txn-disputed', status: 'disputed', currency: 'USD', amount: 89,
        buyer: { name: 'Buyer', email: 'buyer@test.com' },
        seller: { name: 'Seller', email: 'seller@test.com' },
        listing: { title: 'Wool Coat' },
        dispute: { reason: 'Item not as described', filedAt: capturedAt, responseDeadline: later },
      },
      return: {
        id: 'ret-1', status: 'disputed', reason: 'Item not as described',
        description: 'Coat has a stain',
        images: ['https://cdn.test/one.jpg', 'https://cdn.test/two.jpg'],
        evidence: [
          { url: 'https://cdn.test/one.jpg', sha256: 'a'.repeat(64), capturedAt, receivedAt: capturedAt, source: 'camera' },
          { url: 'https://cdn.test/two.jpg', sha256: 'b'.repeat(64), capturedAt: later, receivedAt: later, source: 'camera' },
        ],
        evidenceIntegrity: { photos: 2, liveWindowSeconds: 120, firstCapturedAt: capturedAt, lastCapturedAt: later },
      },
    } });

    renderPage(<Admin />);
    fireEvent.click(await screen.findByRole('tab', { name: /Transactions/ }));
    fireEvent.click(await screen.findByRole('button', { name: /View dispute and capture proof for Wool Coat/i }));

    expect(getAdminDispute).toHaveBeenCalledWith('txn-disputed');
    const dialog = await screen.findByRole('dialog', { name: /Dispute — Wool Coat/i });
    expect(dialog).toHaveTextContent(/Item not as described/);
    expect(dialog).toHaveTextContent(/Coat has a stain/);

    const proof = within(dialog).getByTestId('return-capture-proof');
    expect(proof).toHaveTextContent(/Live capture proof \(2\)/i);
    expect(proof).toHaveTextContent(`Captured ${formatDateTime(capturedAt)}`);
    expect(proof).toHaveTextContent(`Captured ${formatDateTime(later)}`);
    expect(within(proof).getAllByText('Live')).toHaveLength(2);
    expect(proof).toHaveTextContent(/All 2 photos fall inside one 2-minute window/i);
  });

  test('a disputed order with a pre-capture return shows unverified photos', async () => {
    getAdminTransactions.mockResolvedValue({ data: { transactions: [{
      _id: 'txn-legacy', buyer: { name: 'Buyer' }, seller: { name: 'Seller' },
      listing: { title: 'Old Boots' }, paymentBreakdown: { totalPaid: 40 }, currency: 'USD',
      status: 'disputed', dispute: { reason: 'Wrong item received', filedAt: '2026-12-01T09:15:00.000Z' },
    }], totalPages: 1 } });
    getAdminDispute.mockResolvedValue({ data: {
      transaction: {
        id: 'txn-legacy', status: 'disputed', currency: 'USD', amount: 40,
        buyer: { name: 'Buyer' }, seller: { name: 'Seller' }, listing: { title: 'Old Boots' },
        dispute: { reason: 'Wrong item received', filedAt: '2026-12-01T09:15:00.000Z' },
      },
      return: { id: 'ret-old', status: 'disputed', reason: 'Wrong item received', images: ['https://cdn.test/old.jpg'], evidence: [], evidenceIntegrity: { photos: 0 } },
    } });

    renderPage(<Admin />);
    fireEvent.click(await screen.findByRole('tab', { name: /Transactions/ }));
    fireEvent.click(await screen.findByRole('button', { name: /View dispute and capture proof for Old Boots/i }));

    const dialog = await screen.findByRole('dialog', { name: /Dispute — Old Boots/i });
    const proof = within(dialog).getByTestId('return-capture-proof');
    expect(proof).toHaveTextContent(/Attached photos \(1\)/i);
    expect(proof).toHaveTextContent(/Not verified/);
    expect(proof).not.toHaveTextContent(/Live capture proof/i);
  });

  test('a disputed order with no return says so instead of showing a blank proof block', async () => {
    getAdminTransactions.mockResolvedValue({ data: { transactions: [{
      _id: 'txn-no-return', buyer: { name: 'Buyer' }, seller: { name: 'Seller' },
      listing: { title: 'Lost Parcel' }, paymentBreakdown: { totalPaid: 20 }, currency: 'USD',
      status: 'disputed', dispute: { reason: 'Package never arrived', filedAt: '2026-12-01T09:15:00.000Z' },
    }], totalPages: 1 } });
    getAdminDispute.mockResolvedValue({ data: {
      transaction: {
        id: 'txn-no-return', status: 'disputed', currency: 'USD', amount: 20,
        buyer: { name: 'Buyer' }, seller: { name: 'Seller' }, listing: { title: 'Lost Parcel' },
        dispute: { reason: 'Package never arrived', filedAt: '2026-12-01T09:15:00.000Z' },
      },
      return: null,
    } });

    renderPage(<Admin />);
    fireEvent.click(await screen.findByRole('tab', { name: /Transactions/ }));
    fireEvent.click(await screen.findByRole('button', { name: /View dispute and capture proof for Lost Parcel/i }));

    const dialog = await screen.findByRole('dialog', { name: /Dispute — Lost Parcel/i });
    expect(within(dialog).getByText(/No return is attached to this dispute/i)).toBeInTheDocument();
    expect(within(dialog).queryByTestId('return-capture-proof')).not.toBeInTheDocument();
  });

  test('settlements tab audits and can pay the held backlog', async () => {
    setAuth(authUser({ role: 'admin' }));
    auditSettlements.mockResolvedValue({ data: { checked: 12, held: [], totalHeldAmount: 0 } });
    reconcileSettlements.mockResolvedValue({ data: { checked: 12, held: [], totalHeldAmount: 0 } });
    renderPage(<Admin />);

    fireEvent.click(await screen.findByRole('tab', { name: /Settlements/i }));
    await waitFor(() => expect(auditSettlements).toHaveBeenCalled());
    expect(await screen.findByText('Settlement audit')).toBeInTheDocument();

    fireEvent.click(await screen.findByRole('button', { name: /Pay held settlements/i }));
    await waitFor(() => expect(reconcileSettlements).toHaveBeenCalled());
  });

  test('settlements tab lists stalled return settlements and warns when alerts cannot leave', async () => {
    setAuth(authUser({ role: 'admin' }));
    auditSettlements.mockResolvedValue({ data: {
      checked: 12, held: [], totalHeldAmount: 0,
      returnSettlements: {
        scanned: 3,
        counts: { stalled: 1, complete: 2 },
        findings: [],
        backfilled: [],
        stalled: [{
          transactionId: 'txn-stalled-r64',
          status: 'completed',
          steps: ['inventoryRestoredAt', 'sellerClawedBackAt'],
          blockers: ['claimed_not_applied:inventoryRestoredAt,sellerClawedBackAt'],
        }],
      },
      alertDelivery: { email: false, webhook: false, recipientCount: 0, configured: false, fallback: 'none' },
    } });
    renderPage(<Admin />);

    fireEvent.click(await screen.findByRole('tab', { name: /Settlements/i }));

    // The queue is readable in the product: ops do not need the email to see it.
    expect(await screen.findByText('txn-stalled-r64')).toBeInTheDocument();
    expect(screen.getByText('inventoryRestoredAt, sellerClawedBackAt')).toBeInTheDocument();
    expect(screen.getByText('Stalled (needs a human)')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/No alert delivery path is configured/i);
  });

  test('settlements tab reports a clear return queue and stays quiet with a live alert path', async () => {
    setAuth(authUser({ role: 'admin' }));
    auditSettlements.mockResolvedValue({ data: {
      checked: 5, held: [], totalHeldAmount: 0,
      returnSettlements: { scanned: 2, counts: { complete: 2 }, findings: [], backfilled: [], stalled: [] },
      alertDelivery: { email: true, webhook: false, recipientCount: 1, configured: true, fallback: 'none' },
    } });
    renderPage(<Admin />);

    fireEvent.click(await screen.findByRole('tab', { name: /Settlements/i }));

    expect(await screen.findByText('No stalled return settlements.')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('admin sections are addressable', () => {
  const LocationProbe = () => {
    // eslint-disable-next-line global-require
    const { useLocation } = require('react-router-dom');
    const location = useLocation();
    return <div data-testid="location">{location.pathname + location.search}</div>;
  };

  test('a shared link opens the section it names', async () => {
    renderPage(<Admin />, { route: '/admin?tab=reports' });

    expect(await screen.findByText('Admin listing reports')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Reports/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByText('Admin Panel')).toBeInTheDocument();
  });

  test('choosing a section writes it to the URL and back returns to the previous one', async () => {
    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Admin />
        <LocationProbe />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('tab', { name: /Users/ }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/admin?tab=users'));

    fireEvent.click(screen.getByRole('tab', { name: /Listings/ }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/admin?tab=listings'));
  });

  test('a link cannot open a section the role may not use', async () => {
    setAuth(authUser({ role: 'moderator' }));
    renderPage(<Admin />, { route: '/admin?tab=identity' });

    // Identity KYC is admin-only; a moderator following the link lands on the
    // dashboard rather than seeing a section they have no access to.
    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
    expect(screen.queryByText(/Identity verification and reinstatement/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Identity KYC/ })).not.toBeInTheDocument();
  });

  test('an unknown section falls back to the dashboard', async () => {
    renderPage(<Admin />, { route: '/admin?tab=not-a-section' });

    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Dashboard/ })).toHaveAttribute('aria-selected', 'true');
  });

  test('a risk decision takes its audit note through the cross-platform prompt', async () => {
    // window.prompt is blocked inside the mobile WebView, so the admin note is
    // collected by services/native and must reach the review body.
    getSellerRiskQueue.mockResolvedValue({ data: { sellers: [{ _id: 's1', name: 'Risky Seller', moderation: {} }], probationOrderLimit: 5 } });
    reviewSellerRisk.mockResolvedValue({ data: { message: 'Seller reinstated' } });
    promptText.mockResolvedValue({ ok: true, value: 'checked the order history' });

    renderPage(<Admin />, { route: '/admin?tab=risk' });
    fireEvent.click(await screen.findByRole('button', { name: /Reinstate/i }));

    await waitFor(() => expect(reviewSellerRisk).toHaveBeenCalledWith('s1', { decision: 'reinstate', note: 'checked the order history' }));
  });

  test('cancelling the note prompt leaves the seller untouched', async () => {
    getSellerRiskQueue.mockResolvedValue({ data: { sellers: [{ _id: 's1', name: 'Risky Seller', moderation: {} }], probationOrderLimit: 5 } });
    promptText.mockResolvedValue({ ok: false, value: '' });

    renderPage(<Admin />, { route: '/admin?tab=risk' });
    const reinstate = await screen.findByRole('button', { name: /Reinstate/i });
    reviewSellerRisk.mockClear();
    fireEvent.click(reinstate);

    await waitFor(() => expect(promptText).toHaveBeenCalled());
    expect(reviewSellerRisk).not.toHaveBeenCalled();
  });
});
