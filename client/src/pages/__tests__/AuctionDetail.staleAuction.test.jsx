import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({ __esModule: true, Elements: ({ children }) => <div>{children}</div> }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn(), connected: false });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});
jest.mock('browser-image-compression', () => ({ __esModule: true, default: jest.fn(async (f) => f) }));
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useParams: () => ({ id: globalThis.__tdAuctionId }),
  useNavigate: () => globalThis.__tdNavigate,
}));

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, authUser } from '../../test-utils';
import AuctionDetail from '../AuctionDetail';

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm();
  globalThis.__tdNavigate = jest.fn();
});

const auctionPayload = (id, title, currentBid) => ({
  data: {
    auction: {
      _id: id,
      title,
      currentBid,
      startingPrice: 10,
      currency: 'USD',
      status: 'active',
      endTime: new Date(Date.now() + 3600 * 1000).toISOString(),
      seller: { _id: 'seller-1', name: 'Seller' },
      bids: [],
      streamInfo: { isLive: false, viewerCount: 0 },
    },
  },
});

describe('AuctionDetail page when the auction changes', () => {
  test("a slow load of the previous auction cannot become the auction on screen", async () => {
    let resolveFirst;
    const firstLoad = new Promise((resolve) => { resolveFirst = resolve; });

    globalThis.__tdAuctionId = 'auction-a';
    api.get.mockImplementation((url) => {
      if (url === '/auctions/auction-a') return firstLoad;
      if (url === '/auctions/auction-b') return Promise.resolve(auctionPayload('auction-b', 'Second auction', 999));
      return Promise.resolve({ data: {} });
    });

    const { rerender } = render(<MemoryRouter><AuctionDetail /></MemoryRouter>);

    globalThis.__tdAuctionId = 'auction-b';
    await act(async () => { rerender(<MemoryRouter><AuctionDetail /></MemoryRouter>); });

    expect(await screen.findByText('$999.00')).toBeInTheDocument();

    await act(async () => {
      resolveFirst(auctionPayload('auction-a', 'First auction', 111));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByText('$111.00')).not.toBeInTheDocument();
    });
  });
});
