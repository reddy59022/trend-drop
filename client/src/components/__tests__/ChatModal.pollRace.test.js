import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, act, fireEvent } from '@testing-library/react';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { patch: jest.fn() },
  getConversationWithUser: jest.fn(),
  startConversation: jest.fn(),
}));
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../hooks/useDialogA11y', () => ({ __esModule: true, default: () => ({ dialogProps: {} }) }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));

import { getConversationWithUser, startConversation } from '../../services/api';
import ChatModal from '../ChatModal';

const buyer = { id: 'user-1', name: 'Buyer', avatar: null };
const seller = { _id: 'seller-a', name: 'Ava Seller' };
const listing = { _id: 'listing-a', title: 'Red dress', price: 40, currency: 'USD' };

beforeEach(() => {
  jest.useFakeTimers();
  Element.prototype.scrollIntoView = jest.fn();
  getConversationWithUser.mockReset();
  startConversation.mockReset();
  startConversation.mockResolvedValue({ data: {} });
  globalThis.__tdAuth = { user: buyer };
});

afterEach(() => {
  jest.useRealTimers();
});

describe('ChatModal polling', () => {
  test('a slow poll response cannot erase a message the user just sent', async () => {
    const pending = [];
    getConversationWithUser.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));

    render(<ChatModal isOpen onClose={jest.fn()} listing={listing} seller={seller} />);

    // Initial load: empty thread.
    await act(async () => { pending[0]({ data: { messages: [], offers: [] } }); });
    expect(screen.getByText(/Start a conversation with Ava Seller/)).toBeInTheDocument();

    // A poll starts and is still in flight.
    await act(async () => { jest.advanceTimersByTime(3000); });
    expect(pending).toHaveLength(2);

    // The buyer sends a message; the refresh it triggers shows it.
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Hello there' } });
    await act(async () => { fireEvent.click(screen.getByLabelText('Send message')); });
    expect(startConversation).toHaveBeenCalledWith({
      listingId: 'listing-a', sellerId: 'seller-a', text: 'Hello there',
    });
    await act(async () => {
      pending[pending.length - 1]({
        data: { messages: [{ _id: 'm1', sender: buyer, text: 'Hello there', createdAt: new Date().toISOString() }], offers: [] },
      });
    });
    expect(screen.getByText('Hello there')).toBeInTheDocument();

    // The older poll response — a snapshot from before the send — lands late.
    await act(async () => { pending[1]({ data: { messages: [], offers: [] } }); });

    expect(screen.getByText('Hello there')).toBeInTheDocument();

    // The shared afterEach drains a real setTimeout, so fake timers must be
    // gone before the test ends.
    jest.clearAllTimers();
    jest.useRealTimers();
  });
});
