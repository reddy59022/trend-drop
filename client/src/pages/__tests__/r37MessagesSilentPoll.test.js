/**
 * R37.14 — Messages polls every 10s. The catch unconditionally called
 * toast.error, and the `silent` flag only suppressed setLoading, so one dropped
 * connection stacked a new "Could not load messages" toast every 10 seconds
 * over the thread the user was reading.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { act, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../services/api', () => ({
  __esModule: true,
  getConversations: jest.fn(),
  getConversationWithUser: jest.fn(),
  startConversation: jest.fn(),
}));
jest.mock('../../context/AuthContext', () => ({
  __esModule: true,
  useAuth: () => ({ user: { _id: 'u1', name: 'Reader' } }),
}));
jest.mock('react-toastify', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

import { getConversations } from '../../services/api';
import { toast } from 'react-toastify';
import Messages from '../Messages';

let pollFn;
const realSetInterval = global.setInterval;

beforeEach(() => {
  jest.clearAllMocks();
  pollFn = null;
  // Capture the 10s poll without waiting for it (fake timers hang cleanup).
  jest.spyOn(global, 'setInterval').mockImplementation((fn) => {
    pollFn = fn;
    return 0;
  });
});

afterEach(() => {
  global.setInterval.mockRestore();
  global.setInterval = realSetInterval;
});

const flush = async () => {
  await act(async () => { await Promise.resolve(); });
};

test('R37.14 a failing background poll does not toast again', async () => {
  getConversations.mockRejectedValue(new Error('offline'));

  render(
    <MemoryRouter>
      <Messages />
    </MemoryRouter>,
  );

  await flush();
  expect(pollFn).toEqual(expect.any(Function));

  toast.error.mockClear();
  // One background poll, still offline.
  await act(async () => { await pollFn(); });

  expect(toast.error).not.toHaveBeenCalled();
});
