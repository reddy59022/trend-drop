import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { Link } from 'react-router-dom';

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

import api, { deleteRating } from './services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, renderPageWithRoute, authUser, sampleListing } from './test-utils';

import Collections from './pages/Collections';
import Closet from './pages/Closet';
import Feed from './pages/Feed';
import Reviews from './pages/Reviews';

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser({ _id: 'seller1', id: 'seller1' }));
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
  api.get.mockResolvedValue({ data: [] });
});

describe('D7S1 a malformed collections payload does not blank the page', () => {
  test('a non-array response renders the empty state instead of crashing', async () => {
    api.getSellerCollections.mockResolvedValue({ data: {} });
    renderPageWithRoute(<Collections />, { route: '/collections/seller1', path: '/collections/:sellerId' });

    expect(await screen.findByText('No collections yet')).toBeInTheDocument();
  });
});

describe('D7S2 double-clicking Create adds one collection, not two', () => {
  test('the second tap is ignored while the first create is in flight', async () => {
    api.getSellerCollections.mockResolvedValue({ data: [] });
    const pending = deferred();
    api.createCollection.mockReturnValue(pending.promise);

    renderPageWithRoute(<Collections />, { route: '/collections/seller1', path: '/collections/:sellerId' });
    fireEvent.click(await screen.findByRole('button', { name: /new collection/i }));
    fireEvent.change(screen.getByPlaceholderText('Collection name'), { target: { value: 'Winter' } });

    const create = screen.getByRole('button', { name: /^create$/i });
    fireEvent.click(create);
    fireEvent.click(create);

    expect(api.createCollection).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve({ data: { _id: 'c2' } }); });
  });
});

describe('D7S3 renaming the open collection updates its heading', () => {
  test('the new name is shown without reselecting the collection', async () => {
    api.getSellerCollections
      .mockResolvedValueOnce({ data: [{ _id: 'c1', name: 'Summer Fits', listings: [] }] })
      .mockResolvedValue({ data: [{ _id: 'c1', name: 'Summer Sale', listings: [] }] });
    api.getCollection.mockResolvedValue({ data: { listings: [] } });
    api.updateCollection.mockResolvedValue({ data: { _id: 'c1' } });

    renderPageWithRoute(<Collections />, { route: '/collections/seller1', path: '/collections/:sellerId' });
    expect(await screen.findByRole('heading', { name: 'Summer Fits' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /edit collection summer fits/i }));
    fireEvent.change(screen.getByLabelText('Collection name'), { target: { value: 'Summer Sale' } });
    fireEvent.click(screen.getByRole('button', { name: /save collection/i }));

    expect(await screen.findByRole('heading', { name: 'Summer Sale' })).toBeInTheDocument();
  });
});

describe('D7S4 creating a collection with a blank name explains the problem', () => {
  test('an empty name shows an error instead of silently doing nothing', async () => {
    api.getSellerCollections.mockResolvedValue({ data: [] });

    renderPageWithRoute(<Collections />, { route: '/collections/seller1', path: '/collections/:sellerId' });
    fireEvent.click(await screen.findByRole('button', { name: /new collection/i }));
    fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/name/i);
    expect(api.createCollection).not.toHaveBeenCalled();
  });
});

describe('D7S5 a different closet does not show the previous seller item count', () => {
  test('the count clears while the new closet loads', async () => {
    api.get.mockResolvedValueOnce({ data: { listings: [sampleListing()], total: 5, totalPages: 1 } });
    api.get.mockReturnValue(new Promise(() => {}));

    renderPageWithRoute(
      <><Link to="/closet/sellerB">other closet</Link><Closet /></>,
      { route: '/closet/sellerA', path: '/closet/:id' },
    );
    expect(await screen.findByText(/5 items/i)).toBeInTheDocument();

    fireEvent.click(screen.getByText('other closet'));

    await waitFor(() => expect(screen.queryByText(/5 items/i)).not.toBeInTheDocument());
  });
});

describe('D7S6 an out-of-range closet page recovers instead of showing an empty closet', () => {
  test('an empty page beyond the last page requests the last page', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).includes('page=3')) {
        return Promise.resolve({ data: { listings: [], total: 20, totalPages: 2 } });
      }
      if (String(url).includes('page=2')) {
        return Promise.resolve({ data: { listings: [sampleListing({ _id: 'l2', title: 'Second Page Coat' })], total: 20, totalPages: 2 } });
      }
      // The first page advertises three pages; by the time the shopper reaches
      // page 3 the last one has been emptied, so only two remain.
      return Promise.resolve({ data: { listings: [sampleListing()], total: 20, totalPages: 3 } });
    });

    renderPageWithRoute(<Closet />, { route: '/closet/seller1', path: '/closet/:id' });
    await screen.findByText('Vintage Denim Jacket');

    fireEvent.click(screen.getByRole('button', { name: 'Page 3' }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(expect.stringContaining('page=2')));
    expect(await screen.findByText('Second Page Coat')).toBeInTheDocument();
  });
});

describe('D7S7 changing the feed sort does not leave stale listings on screen', () => {
  test('the previous results clear while the new sort loads', async () => {
    api.get.mockResolvedValueOnce({ data: { listings: [sampleListing()], total: 1, totalPages: 1, currentPage: 1 } });
    api.get.mockReturnValue(new Promise(() => {}));

    renderPageWithRoute(<Feed />, { route: '/feed', path: '/feed' });
    expect(await screen.findByText('Vintage Denim Jacket')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'price_low' } });

    expect(screen.queryByText('Vintage Denim Jacket')).not.toBeInTheDocument();
  });
});

describe('D7S8 a non-array feed payload does not crash the page', () => {
  test('a malformed listings field renders the empty state', async () => {
    api.get.mockResolvedValue({ data: { listings: {}, total: 0, totalPages: 1, currentPage: 1 } });

    renderPageWithRoute(<Feed />, { route: '/feed', path: '/feed' });

    expect(await screen.findByText('Your feed is empty')).toBeInTheDocument();
  });
});

describe('D7S9 the bare reviews route does not fabricate a zero rating', () => {
  test('a page with no seller says who to pick instead of showing 0.0', async () => {
    renderPage(<Reviews />);

    expect(await screen.findByText(/no seller/i)).toBeInTheDocument();
    expect(screen.queryByText('0.0')).not.toBeInTheDocument();
    expect(screen.queryByText(/based on 0 reviews/i)).not.toBeInTheDocument();
  });
});

describe('D7S10 double-clicking Delete sends one delete request', () => {
  test('the second tap is ignored while the delete is in flight', async () => {
    api.getRatingsBySeller.mockResolvedValue({
      data: {
        averageRating: 4,
        count: 1,
        ratings: [{
          _id: 'r1',
          rating: 4,
          review: 'Great',
          createdAt: new Date().toISOString(),
          reviewer: { _id: 'seller1', name: 'Seller One', avatar: '' },
        }],
      },
    });
    const pending = deferred();
    deleteRating.mockReturnValue(pending.promise);

    renderPageWithRoute(<Reviews />, { route: '/reviews/seller1', path: '/reviews/:sellerId' });
    const del = await screen.findByRole('button', { name: /delete/i });
    fireEvent.click(del);
    fireEvent.click(del);

    await waitFor(() => expect(deleteRating).toHaveBeenCalledTimes(1));
    await act(async () => { pending.resolve({ data: {} }); });
  });
});
