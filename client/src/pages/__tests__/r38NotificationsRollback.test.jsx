/**
 * R38.7 — Notifications.handleDelete captured the whole list from the render
 * scope and restored it on failure. Two deletes in flight share that render:
 * the first succeeds, the second fails, and its rollback puts the FIRST one
 * back on screen (it stays gone on the server, so it vanishes on refresh).
 */
import '@testing-library/jest-dom';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), put: jest.fn(), delete: jest.fn() },
}));
// Stable identity: the page's effect is keyed on `user`, so a fresh object per
// render would refetch the list on every render and mask the local state.
const mockUser = { _id: 'u1', name: 'Reader' };
jest.mock('../../context/AuthContext', () => ({
  __esModule: true,
  useAuth: () => ({ user: mockUser }),
}));
jest.mock('../../context/ConfirmContext', () => ({
  __esModule: true,
  useConfirm: () => jest.fn(async () => true),
}));
jest.mock('react-toastify', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

import api from '../../services/api';
import Notifications from '../Notifications';

const notification = (id, message) => ({
  _id: id,
  type: 'like',
  message,
  read: false,
  createdAt: new Date().toISOString(),
  from: { name: 'Someone' },
});

let resolveFirst;
let rejectSecond;

beforeEach(() => {
  jest.clearAllMocks();
  api.get.mockResolvedValue({
    data: [notification('n1', 'first notification'), notification('n2', 'second notification')],
  });
  api.put.mockResolvedValue({ data: {} });
  api.delete.mockImplementation((url) => {
    if (url.includes('n1')) return new Promise((resolve) => { resolveFirst = resolve; });
    return new Promise((resolve, reject) => { rejectSecond = reject; });
  });
});

const renderPage = () => render(
  <MemoryRouter>
    <Notifications />
  </MemoryRouter>,
);

test('R38.7 a failed delete restores only its own row', async () => {
  renderPage();
  await waitFor(() => expect(screen.getByText('first notification')).toBeInTheDocument());

  const buttons = screen.getAllByLabelText('Delete notification');
  // Both deletes start from the same render, so both capture the same list.
  fireEvent.click(buttons[0]);
  fireEvent.click(buttons[1]);

  // Both rows are optimistically gone.
  await waitFor(() => expect(screen.queryByText('first notification')).not.toBeInTheDocument());
  await waitFor(() => expect(screen.queryByText('second notification')).not.toBeInTheDocument());

  await act(async () => { resolveFirst({ data: {} }); await Promise.resolve(); });
  await act(async () => {
    rejectSecond(new Error('network down'));
    await Promise.resolve().catch(() => {});
  });

  await waitFor(() => expect(screen.getByText('second notification')).toBeInTheDocument());
  // The delete that SUCCEEDED must stay deleted.
  expect(screen.queryByText('first notification')).not.toBeInTheDocument();
});
