/**
 * R40.5 — AuctionDetail registered its stream listeners on the SHARED socket
 * and never removed them. Rejoining or restarting a stream added a second
 * handler for every event (one offer answered twice, viewer counts drifting),
 * and the handlers kept firing setState after the page was gone.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { fireEvent, screen, waitFor } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/SocketContext', () => ({ __esModule: true, useSocket: () => ({ socket: null, connected: false }), SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({ __esModule: true, Elements: ({ children }) => <div>{children}</div> }));
jest.mock('socket.io-client', () => {
  const socket = {
    on: jest.fn(),
    off: jest.fn(),
    emit: jest.fn(),
    disconnect: jest.fn(),
    connected: true,
  };
  const ioMock = () => socket;
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock, __socket: socket };
});

import { __socket as socket } from 'socket.io-client';
import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPageWithRoute, authUser } from '../../test-utils';
import AuctionDetail from '../AuctionDetail';

const auction = () => ({
  _id: 'auctionStream',
  seller: { _id: 'seller1', name: 'Seller' },
  status: 'active',
  endTime: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
  currentBid: 100,
  currency: 'USD',
  minBidIncrement: 5,
  bids: [],
  streamInfo: { isLive: true, streamId: 'stream-1', sellerId: 'seller1' },
  listing: { _id: 'listingStream', title: 'Live lot', images: [], currency: 'USD', price: 100 },
});

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  socket.on.mockClear();
  socket.off.mockClear();
  socket.emit.mockClear();
  setAuth(authUser({ _id: 'viewer1', name: 'Viewer' }));
  setThemeStore();
  setCartStore();
  setConfirm();

  global.RTCPeerConnection = jest.fn(() => ({
    addTrack: jest.fn(),
    createOffer: jest.fn(() => Promise.resolve({ type: 'offer', sdp: 'x' })),
    createAnswer: jest.fn(() => Promise.resolve({ type: 'answer', sdp: 'x' })),
    setLocalDescription: jest.fn(() => Promise.resolve()),
    setRemoteDescription: jest.fn(() => Promise.resolve()),
    addIceCandidate: jest.fn(() => Promise.resolve()),
    close: jest.fn(),
    connectionState: 'new',
    onicecandidate: null,
    onconnectionstatechange: null,
    ontrack: null,
  }));
  global.RTCSessionDescription = jest.fn((value) => value);
  global.RTCIceCandidate = jest.fn((value) => value);
});

test('R40.5 every stream listener is removed when the auction page unmounts', async () => {
  const data = auction();
  api.get.mockImplementation((url) => (
    String(url).includes('/auctions/auctionStream')
      ? Promise.resolve({ data: { auction: data } })
      : Promise.resolve({ data: {} })
  ));

  const { unmount } = renderPageWithRoute(<AuctionDetail />, {
    route: '/auction/auctionStream',
    path: '/auction/:id',
  });

  const join = await screen.findByRole('button', { name: /join live stream/i });
  fireEvent.click(join);

  await waitFor(() => expect(socket.on).toHaveBeenCalledWith('stream:offer', expect.any(Function)));
  const registered = socket.on.mock.calls.filter(([event]) => String(event).startsWith('stream:'));

  unmount();

  // Registered on a shared socket ⇒ must be detached with the same handler.
  registered.forEach(([event, handler]) => {
    expect(socket.off).toHaveBeenCalledWith(event, handler);
  });
});
