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
jest.mock('../../hooks/useDialogA11y', () => ({ __esModule: true, default: () => ({ dialogProps: {} }) }));

import api from '../../services/api';
import { toast } from 'react-toastify';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser } from '../../test-utils';

import Parties from '../Parties';

const party = (overrides = {}) => ({
  _id: 'party1',
  title: 'Fall Clearance Party',
  description: 'Doorbuster deals',
  startTime: '2026-12-10T10:00:00.000Z',
  endTime: '2026-12-10T12:00:00.000Z',
  participantCount: 4,
  discountPercent: 15,
  status: 'scheduled',
  ...overrides,
});

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
  api.get.mockResolvedValue({ data: { parties: [party()] } });
});

describe('Parties scheduling guard', () => {
  test('rejects an end time that is before the start time', async () => {
    renderPage(<Parties />);
    fireEvent.click(await screen.findByRole('button', { name: /Host a Party/i }));

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Backwards party' } });
    fireEvent.change(screen.getByLabelText('Start Date & Time'), { target: { value: '2026-12-10T10:00' } });
    fireEvent.change(screen.getByLabelText('End Date & Time'), { target: { value: '2026-12-10T09:00' } });
    fireEvent.click(screen.getByRole('button', { name: /Create Party/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/end.*after.*start/i)));
    expect(api.post).not.toHaveBeenCalledWith('/parties', expect.anything(), expect.anything());
  });
});

describe('Parties guest join affordance', () => {
  test('signed-out visitors get a sign-in link instead of a join button that can only 401', async () => {
    setAuth(null);
    renderPage(<Parties />);

    await screen.findByText('Fall Clearance Party');
    const signIn = await screen.findByRole('link', { name: /sign in to join/i });
    expect(signIn).toHaveAttribute('href', '/login');
    expect(screen.queryByRole('button', { name: /join party/i })).toBeNull();
  });
});
