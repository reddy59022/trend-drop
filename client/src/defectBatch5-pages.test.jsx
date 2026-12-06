import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('./services/api');
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = () => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});

import api, { getConversations, getConversationWithUser, startConversation } from './services/api';
import { toast } from 'react-toastify';
import {
  setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock,
  renderPage, renderPageWithRoute, authUser, sampleListing,
} from './test-utils';

import Messages from './pages/Messages';
import Profile from './pages/Profile';
import Settings from './pages/Settings';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

const conversation = (overrides = {}) => ({
  _id: 'conv1',
  otherUser: { _id: 'other1', name: 'Other One', avatar: '' },
  lastMessage: { text: 'hello there', createdAt: iso() },
  updatedAt: iso(),
  unreadCount: 0,
  ...overrides,
});

const message = (overrides = {}) => ({
  _id: 'm1',
  text: 'hello there',
  sender: 'other1',
  createdAt: iso(),
  ...overrides,
});

beforeEach(() => {
  // jsdom has no layout; the message log scrolls itself into view.
  Element.prototype.scrollIntoView = jest.fn();
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
  api.get.mockResolvedValue({ data: [] });
  getConversations.mockResolvedValue({ data: [] });
  getConversationWithUser.mockResolvedValue({ data: { messages: [], offers: [], listings: [] } });
});

describe('D5P1 a failed conversation load is not reported as "no conversations"', () => {
  test('the list shows an alert with a retry instead of the empty state', async () => {
    getConversations.mockRejectedValueOnce(new Error('boom'));
    renderPage(<Messages />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
    expect(screen.queryByText(/no conversations yet/i)).not.toBeInTheDocument();

    getConversations.mockResolvedValue({ data: [conversation()] });
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Other One')).toBeInTheDocument();
  });
});

describe('D5P2 a failed thread load is not reported as "no messages yet"', () => {
  test('opening a thread that fails shows an alert, not an invitation to start chatting', async () => {
    getConversations.mockResolvedValue({ data: [conversation()] });
    getConversationWithUser.mockRejectedValue(new Error('boom'));
    renderPage(<Messages />);

    fireEvent.click(await screen.findByText('Other One'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
    expect(screen.queryByText(/no messages yet/i)).not.toBeInTheDocument();
  });
});

describe('D5P3 the conversation search filter tolerates non-string fields', () => {
  test('a numeric probable name does not crash the list', async () => {
    getConversations.mockResolvedValue({
      data: [conversation({ otherUser: { _id: 'other9', name: 12345 } })],
    });

    expect(() => renderPage(<Messages />)).not.toThrow();
    expect(await screen.findByText('12345')).toBeInTheDocument();
  });
});

describe('D5P4 a slower, older thread response cannot replace the open thread', () => {
  test('the thread clicked last keeps showing its own messages', async () => {
    getConversations.mockResolvedValue({
      data: [
        conversation({ _id: 'convA', otherUser: { _id: 'userA', name: 'Alice' } }),
        conversation({ _id: 'convB', otherUser: { _id: 'userB', name: 'Bob' } }),
      ],
    });
    const alice = deferred();
    const bob = deferred();
    getConversationWithUser.mockImplementation((userId) => (userId === 'userA' ? alice.promise : bob.promise));

    renderPage(<Messages />);
    fireEvent.click(await screen.findByText('Alice'));
    // Back to the list without Alice's request finishing, then open Bob.
    fireEvent.click(await screen.findByRole('button', { name: /back to conversations/i }));
    fireEvent.click(await screen.findByText('Bob'));

    bob.resolve({ data: { messages: [message({ _id: 'b1', text: 'bob message' })], offers: [], listings: [] } });
    await flush();
    alice.resolve({ data: { messages: [message({ _id: 'a1', text: 'alice message' })], offers: [], listings: [] } });
    await flush();

    expect(await screen.findByText('bob message')).toBeInTheDocument();
    expect(screen.queryByText('alice message')).not.toBeInTheDocument();
  });
});

describe('D5P5 sending without a listing context tells the buyer instead of silently doing nothing', () => {
  test('the composer explains the message could not be sent', async () => {
    getConversations.mockResolvedValue({ data: [conversation({ listing: null })] });
    getConversationWithUser.mockResolvedValue({ data: { messages: [message()], offers: [], listings: [] } });
    renderPage(<Messages />);

    fireEvent.click(await screen.findByText('Other One'));
    const input = await screen.findByLabelText(/message other one/i);
    fireEvent.change(input, { target: { value: 'are you there?' } });
    fireEvent.click(screen.getByRole('button', { name: /send message/i }));
    await flush();

    expect(startConversation).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
    expect(input).toHaveValue('are you there?');
  });
});

describe('D5P6 unread counts are summed numerically', () => {
  test('two string counts add up instead of concatenating', async () => {
    getConversations.mockResolvedValue({
      data: [
        conversation({ _id: 'c1', unreadCount: '1', lastMessage: { text: 'one', createdAt: iso(-1000) } }),
        conversation({ _id: 'c2', unreadCount: '2', lastMessage: { text: 'two', createdAt: iso() } }),
      ],
    });
    renderPage(<Messages />);

    expect(await screen.findByText('Other One')).toBeInTheDocument();
    expect(await screen.findByText('3')).toBeInTheDocument();
    expect(screen.queryByText('12')).not.toBeInTheDocument();
  });
});

describe('D5P7 a failed profile load is not a blank page', () => {
  test('it shows an alert with a retry', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/users/')) return Promise.reject(new Error('boom'));
      return Promise.resolve({ data: [] });
    });
    renderPageWithRoute(<Profile />, { route: '/profile/other1', path: '/profile/:id' });

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load|try again/i);
  });
});

describe('D5P8 retrying a failed profile load brings the profile back', () => {
  test('the retry refetches and renders the seller', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/users/other1') return Promise.reject(new Error('boom'));
      return Promise.resolve({ data: [] });
    });
    renderPageWithRoute(<Profile />, { route: '/profile/other1', path: '/profile/:id' });

    await screen.findByRole('alert');
    api.get.mockImplementation((url) => {
      if (url === '/users/other1') {
        return Promise.resolve({ data: { user: { _id: 'other1', name: 'Seller One', followers: [] }, listingsCount: 0 } });
      }
      if (url.startsWith('/listings/user/')) return Promise.resolve({ data: { listings: [] } });
      return Promise.resolve({ data: { active: false } });
    });
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));

    expect(await screen.findByText('Seller One')).toBeInTheDocument();
  });
});

describe('D5P9 a profile whose listings payload is not an array still renders', () => {
  test('a null listings list falls back to the empty closet', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/users/other1') {
        return Promise.resolve({ data: { user: { _id: 'other1', name: 'Seller One', followers: [] }, listingsCount: 2 } });
      }
      if (url.startsWith('/listings/user/')) return Promise.resolve({ data: { listings: null } });
      return Promise.resolve({ data: { active: false } });
    });

    expect(() => renderPageWithRoute(<Profile />, { route: '/profile/other1', path: '/profile/:id' })).not.toThrow();
    expect(await screen.findByText('Seller One')).toBeInTheDocument();
    expect(screen.getByText(/no listings yet/i)).toBeInTheDocument();
  });
});

describe('D5P10 a partial shipping address from the API stays controlled', () => {
  test('typing into a field the API never returned does not warn about an uncontrolled input', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    setAuth(authUser({ shippingAddress: { city: 'Austin' } }));
    api.get.mockResolvedValue({ data: { payoutsEnabled: false } });
    renderPage(<Settings />, { route: '/settings?tab=shipping' });

    const fullName = await screen.findByLabelText(/full name/i);
    fireEvent.change(fullName, { target: { value: 'Test User' } });

    expect(fullName).toHaveValue('Test User');
    const uncontrolled = errorSpy.mock.calls.filter((args) => String(args[0]).includes('uncontrolled'));
    expect(uncontrolled).toHaveLength(0);
    errorSpy.mockRestore();
  });
});

describe('D5P11 the avatar upload cannot run twice at once', () => {
  test('a second file chosen while the first uploads does not start another upload', async () => {
    const upload = deferred();
    const updateAvatar = jest.fn(() => upload.promise);
    setAuth(authUser({}));
    globalThis.__tdAuth.updateAvatar = updateAvatar;
    api.get.mockResolvedValue({ data: { payoutsEnabled: false } });
    const { container } = renderPage(<Settings />);

    const input = container.querySelector('input[type="file"]');
    const file = new File(['x'], 'a.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [file] } });
    fireEvent.change(input, { target: { files: [file] } });
    await flush();

    expect(updateAvatar).toHaveBeenCalledTimes(1);
    upload.resolve({});
  });
});

describe('D5P12 a non-image file is refused as an avatar', () => {
  test('a PDF is not uploaded', async () => {
    api.get.mockResolvedValue({ data: { payoutsEnabled: false } });
    const { container } = renderPage(<Settings />);

    const input = container.querySelector('input[type="file"]');
    fireEvent.change(input, { target: { files: [new File(['x'], 'cv.pdf', { type: 'application/pdf' })] } });
    await flush();

    expect(globalThis.__tdAuth.updateAvatar).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });
});
