import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';

jest.mock('./services/api');
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({ __esModule: true, Elements: ({ children }) => <div>{children}</div> }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});

import { toast } from 'react-toastify';
import api, { getTransactions, getOfferSharingStats, shareOfferToLikers } from './services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser } from './test-utils';
import { formatPrice } from './utils/helpers';

import OfferSharing from './pages/OfferSharing';
import Parties from './pages/Parties';
import LiveEvents from './pages/LiveEvents';
import Transactions from './pages/Transactions';
import ReturnsCenter from './pages/ReturnsCenter';

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
  api.get.mockResolvedValue({ data: [] });
});

const listing = (overrides = {}) => ({
  _id: 'l1', title: 'Wool Coat', price: 40, currency: 'USD', images: ['https://example.com/c.jpg'], ...overrides,
});

describe('D8O1 malformed offer stats do not blank the sharing page', () => {
  test('a null stats payload renders zeroed counters', async () => {
    getOfferSharingStats.mockResolvedValue({ data: null });
    api.get.mockResolvedValue({ data: { listings: [] } });

    renderPage(<OfferSharing />);

    expect(await screen.findByText('Total Offers')).toBeInTheDocument();
    expect(screen.getAllByText('0').length).toBeGreaterThanOrEqual(3);
  });
});

describe('D8O2 sending offers to likers twice sends one batch', () => {
  test('the second tap is ignored while the first send is in flight', async () => {
    getOfferSharingStats.mockResolvedValue({ data: { totalOffers: 0, sharedOffers: 0, totalShares: 0 } });
    api.get.mockResolvedValue({ data: { listings: [listing()] } });
    shareOfferToLikers.mockReturnValue(new Promise(() => {}));

    renderPage(<OfferSharing />);
    fireEvent.click(await screen.findByText('Wool Coat'));

    const send = await screen.findByRole('button', { name: /^send offers$/i });
    fireEvent.click(send);
    fireEvent.click(send);

    expect(shareOfferToLikers).toHaveBeenCalledTimes(1);
  });
});

describe('D8O3 closing the bundle dialog clears its selection', () => {
  test('reopening the bundle dialog starts with nothing selected', async () => {
    getOfferSharingStats.mockResolvedValue({ data: { totalOffers: 0, sharedOffers: 0, totalShares: 0 } });
    api.get.mockResolvedValue({
      data: { listings: [listing(), listing({ _id: 'l2', title: 'Leather Bag', price: 60 })] },
    });

    renderPage(<OfferSharing />);
    fireEvent.click(await screen.findByRole('button', { name: /create bundle offer/i }));

    let dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByAltText('Wool Coat'));
    fireEvent.click(within(dialog).getByAltText('Leather Bag'));
    expect(within(dialog).getByRole('button', { name: /create bundle \(2 selected\)/i })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    fireEvent.click(screen.getByRole('button', { name: /create bundle offer/i }));

    dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: /create bundle \(0 selected\)/i })).toBeInTheDocument();
  });
});

describe('D8O4 a malformed parties payload does not crash the page', () => {
  test('an object instead of a list shows the empty state', async () => {
    api.get.mockResolvedValue({ data: { parties: {} } });

    renderPage(<Parties />);

    expect(await screen.findByText('No parties scheduled')).toBeInTheDocument();
  });
});

describe('D8O5 creating a party twice creates one party', () => {
  test('the second submit is ignored while the first create is in flight', async () => {
    api.get.mockResolvedValue({ data: { parties: [] } });
    api.post.mockReturnValue(new Promise(() => {}));

    renderPage(<Parties />);
    fireEvent.click(await screen.findByRole('button', { name: /host a party/i }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Summer Sale' } });
    fireEvent.change(screen.getByLabelText('Start Date & Time'), { target: { value: '2027-01-01T10:00' } });
    fireEvent.change(screen.getByLabelText('End Date & Time'), { target: { value: '2027-01-01T12:00' } });

    const create = screen.getByRole('button', { name: /^create party$/i });
    fireEvent.click(create);
    fireEvent.click(create);

    expect(api.post).toHaveBeenCalledTimes(1);
  });
});

describe('D8O6 joining a party twice joins once', () => {
  test('the second tap is ignored while the join is in flight', async () => {
    api.get.mockResolvedValue({
      data: {
        parties: [{
          _id: 'p1', title: 'Night Market', description: 'Deals', category: 'Women',
          startTime: '2027-01-01T10:00:00.000Z', discountPercent: 10, participantCount: 2, status: 'upcoming',
        }],
      },
    });
    api.post.mockReturnValue(new Promise(() => {}));

    renderPage(<Parties />);
    const join = await screen.findByRole('button', { name: /join party/i });
    fireEvent.click(join);
    fireEvent.click(join);

    expect(api.post).toHaveBeenCalledTimes(1);
  });
});

describe('D8O7 a live event cannot end before it starts', () => {
  test('an inverted range is refused before the API call', async () => {
    api.get.mockResolvedValue({ data: [] });

    renderPage(<LiveEvents />);
    fireEvent.click(await screen.findByRole('button', { name: /host event/i }));
    fireEvent.change(screen.getByLabelText('Event Title'), { target: { value: 'Flash Sale' } });
    fireEvent.change(screen.getByLabelText('Start Time'), { target: { value: '2027-01-01T12:00' } });
    fireEvent.change(screen.getByLabelText('End Time'), { target: { value: '2027-01-01T10:00' } });
    fireEvent.click(screen.getByRole('button', { name: /^create event$/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe('D8O8 a page past the last one recovers instead of showing no orders', () => {
  test('an empty out-of-range page requests the last real page', async () => {
    getTransactions.mockImplementation((params) => {
      if (params.page === 2) {
        return Promise.resolve({
          data: {
            transactions: [],
            pagination: { total: 1, totalPages: 1, currentPage: 2, hasNextPage: false, hasPrevPage: true },
          },
        });
      }
      return Promise.resolve({
        data: {
          transactions: [{ _id: 't1', status: 'paid', currency: 'USD', buyer: { _id: 'user123' }, seller: { _id: 's1' }, listing: { _id: 'l1', title: 'Wool Coat' }, shipping: {}, paymentBreakdown: { subtotal: 40, totalPaid: 42 } }],
          pagination: { total: 2, totalPages: 2, currentPage: 1, hasNextPage: true, hasPrevPage: false },
        },
      });
    });

    renderPage(<Transactions />);
    await screen.findByText('Wool Coat');

    // The first response advertised a second page that no longer exists.
    fireEvent.click(screen.getByRole('button', { name: /next/i }));

    await waitFor(() => expect(getTransactions).toHaveBeenCalledWith(expect.objectContaining({ page: 1 })));
    expect(screen.queryByText('No orders found')).not.toBeInTheDocument();
  });
});

describe('D8O9 confirming a received return twice refunds once', () => {
  test('the second tap is ignored while the first update is in flight', async () => {
    const returned = {
      _id: 'r1', status: 'shipped', currency: 'EUR', refundAmount: 25,
      buyer: { _id: 'buyer1', name: 'Buyer One' },
      seller: { _id: 'user123', name: 'Test User' },
      listing: { _id: 'l1', title: 'Wool Coat', images: [] },
      createdAt: new Date().toISOString(),
    };
    api.get.mockImplementation((url) => {
      if (url === '/returns') return Promise.resolve({ data: [returned] });
      if (url === '/returns/eligible') return Promise.resolve({ data: { eligible: [], ineligible: [], returnWindowDays: 3 } });
      return Promise.resolve({ data: {} });
    });
    api.put.mockReturnValue(new Promise(() => {}));

    renderPage(<ReturnsCenter />);
    const receive = await screen.findByRole('button', { name: /confirm received/i });
    fireEvent.click(receive);
    fireEvent.click(receive);

    expect(api.put).toHaveBeenCalledTimes(1);
  });
});

describe('D8O10 a return refund is shown in its own currency', () => {
  test('a EUR refund is not printed as dollars', async () => {
    const returned = {
      _id: 'r2', status: 'refunded', currency: 'EUR', refundAmount: 25,
      buyer: { _id: 'buyer1', name: 'Buyer One' },
      seller: { _id: 'user123', name: 'Test User' },
      listing: { _id: 'l1', title: 'Wool Coat', images: [] },
      createdAt: new Date().toISOString(),
    };
    api.get.mockImplementation((url) => {
      if (url === '/returns') return Promise.resolve({ data: [returned] });
      if (url === '/returns/eligible') return Promise.resolve({ data: { eligible: [], ineligible: [], returnWindowDays: 3 } });
      return Promise.resolve({ data: {} });
    });

    renderPage(<ReturnsCenter />);

    expect(await screen.findByText(`Refund: ${formatPrice(25, 'EUR')}`)).toBeInTheDocument();
    expect(screen.queryByText(`Refund: ${formatPrice(25, 'USD')}`)).not.toBeInTheDocument();
  });
});
