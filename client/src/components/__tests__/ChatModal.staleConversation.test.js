import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { patch: jest.fn() },
  getConversationWithUser: jest.fn(),
  startConversation: jest.fn(),
}));
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../hooks/useDialogA11y', () => ({ __esModule: true, default: () => ({ dialogProps: {} }) }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));

import { getConversationWithUser } from '../../services/api';
import ChatModal from '../ChatModal';

const buyer = { id: 'user-1', name: 'Buyer', avatar: null };
const sellerA = { _id: 'seller-a', name: 'Ava Seller' };
const sellerB = { _id: 'seller-b', name: 'Ben Seller' };
const listingA = { _id: 'listing-a', title: 'Red dress', price: 40, currency: 'USD' };
const listingB = { _id: 'listing-b', title: 'Blue coat', price: 90, currency: 'USD' };

const conversation = (text) => ({ data: { messages: [{ _id: `m-${text}`, sender: sellerA, text, createdAt: new Date().toISOString() }], offers: [] } });

beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
  getConversationWithUser.mockReset();
  globalThis.__tdAuth = { user: buyer };
  jest.useRealTimers();
});

describe('ChatModal when the chat target changes while open', () => {
  test('reloads the conversation for the new seller and drops the previous thread', async () => {
    getConversationWithUser.mockImplementation((sellerId) =>
      Promise.resolve(conversation(sellerId === 'seller-a' ? 'Message from Ava' : 'Message from Ben'))
    );

    const { rerender } = render(
      <ChatModal isOpen onClose={jest.fn()} listing={listingA} seller={sellerA} />
    );
    expect(await screen.findByText('Message from Ava')).toBeInTheDocument();

    rerender(<ChatModal isOpen onClose={jest.fn()} listing={listingB} seller={sellerB} />);

    expect(await screen.findByText('Message from Ben')).toBeInTheDocument();
    expect(getConversationWithUser).toHaveBeenCalledWith('seller-b');
    expect(screen.queryByText('Message from Ava')).not.toBeInTheDocument();
    expect(screen.getByText('Ben Seller')).toBeInTheDocument();
  });

  test('a late response for the previous seller cannot overwrite the new conversation', async () => {
    let resolveAva;
    getConversationWithUser.mockImplementation((sellerId) => {
      if (sellerId === 'seller-b') return Promise.resolve(conversation('Message from Ben'));
      return new Promise((resolve) => { resolveAva = resolve; });
    });

    const { rerender } = render(
      <ChatModal isOpen onClose={jest.fn()} listing={listingA} seller={sellerA} />
    );
    rerender(<ChatModal isOpen onClose={jest.fn()} listing={listingB} seller={sellerB} />);
    expect(await screen.findByText('Message from Ben')).toBeInTheDocument();

    await act(async () => { resolveAva(conversation('Late message from Ava')); });

    expect(screen.queryByText('Late message from Ava')).not.toBeInTheDocument();
    expect(screen.getByText('Message from Ben')).toBeInTheDocument();
  });
});
