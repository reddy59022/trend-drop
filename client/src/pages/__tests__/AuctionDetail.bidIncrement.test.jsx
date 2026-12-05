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
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({ __esModule: true, Elements: ({ children }) => <div>{children}</div> }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPageWithRoute, authUser } from '../../test-utils';
import AuctionDetail from '../AuctionDetail';

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser({ _id: 'bidder1', name: 'Bidder' }));
  setThemeStore();
  setCartStore();
  setConfirm();
});

const auction = () => ({
  _id: 'auction123',
  seller: { _id: 'seller1', name: 'Seller' },
  status: 'active',
  endTime: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
  currentBid: 100,
  reservePrice: 100,
  currency: 'EUR',
  minBidIncrement: 5,
  bids: [],
  listing: { _id: 'listing123', title: 'Linen coat', images: [], currency: 'EUR', price: 100 },
});

describe('AuctionDetail minimum bid', () => {
  test('the minimum bid uses the auction increment, not a hardcoded one unit', async () => {
    const data = auction();
    api.get.mockImplementation((url) => (
      String(url).includes('/auctions/auction123')
        ? Promise.resolve({ data: { auction: data } })
        : Promise.resolve({ data: {} })
    ));

    renderPageWithRoute(<AuctionDetail />, { route: '/auction/auction123', path: '/auction/:id' });

    // €100 current bid with a €5 increment → the next bid is €105, not €101.
    await waitFor(() => expect(screen.getByText(/Minimum bid: €105\.00/)).toBeInTheDocument());

    const input = screen.getByLabelText('Your bid amount');
    const button = screen.getByRole('button', { name: /bid now/i });

    fireEvent.change(input, { target: { value: '101' } });
    expect(button).toBeDisabled();

    fireEvent.change(input, { target: { value: '105' } });
    expect(button).not.toBeDisabled();
  });
});
