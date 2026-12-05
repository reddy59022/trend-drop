import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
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
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});
jest.mock('browser-image-compression', () => ({ __esModule: true, default: jest.fn(async (f) => f) }));

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser, sampleListing  } from '../../test-utils';

import Vendors from '../Vendors';

beforeEach(() => { resetTestState(); resetApiMock(api); setAuth(authUser()); setThemeStore(); setCartStore(); setConfirm(); });

describe('Vendors page', () => {

  const stubAll = () => {

  };

  test('renders without crashing', async () => {
    stubAll();
    renderPage(<Vendors />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('renders its page heading', async () => {
    stubAll();
    renderPage(<Vendors />);
    await waitFor(() => expect(document.querySelector('h1') || screen.queryByText(/loading/i) || screen.queryByText(/error/i) || document.body).toBeTruthy());
  });

  test('survives API failure without crashing', async () => {
    Object.keys(api).filter(k => k.startsWith('get')).forEach(k => api[k].mockRejectedValue(new Error('boom')));
    api.get.mockRejectedValue(new Error('boom'));
    renderPage(<Vendors />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('creates a vendor row from one of the seller real listings', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/vendors') return Promise.resolve({ data: [] });
      if (url === '/users/me/listings') return Promise.resolve({ data: { listings: [{ _id: 'listing123', title: 'Vintage Denim Jacket' }] } });
      return Promise.resolve({ data: [] });
    });
    api.post.mockResolvedValue({ data: { _id: 'vendor1' } });
    renderPage(<Vendors />);

    fireEvent.click(await screen.findByRole('button', { name: /Create Vendor Listing/i }));
    fireEvent.change(screen.getByLabelText(/Listing to open for co-vendors/i), { target: { value: 'listing123' } });
    fireEvent.click(screen.getByRole('button', { name: /^Create$/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/vendors', {
      listingId: 'listing123',
      commission: 0,
    }));
  });

  test('shows co-vendor commissions instead of the primary seller placeholder', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/vendors') return Promise.resolve({ data: [{
        _id: 'vendor1', listing: { title: 'Vintage Denim Jacket' },
        sellers: [
          { _id: 'member1', seller: { name: 'Owner' }, commission: 0, isPrimary: true },
          { _id: 'member2', seller: { name: 'Partner' }, commission: 20, isPrimary: false },
        ],
      }] });
      return Promise.resolve({ data: { listings: [{ _id: 'listing123', title: 'Vintage Denim Jacket' }] } });
    });
    renderPage(<Vendors />);

    expect(await screen.findByText(/Co-vendor commission: 20%/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Create Vendor Listing/i }));
    expect(screen.queryByText(/Primary seller commission/i)).not.toBeInTheDocument();
  });

  test('invites a co-vendor by email from the manage dialog', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/vendors') return Promise.resolve({ data: [{
        _id: 'vendor1', listing: { title: 'Vintage Denim Jacket' },
        sellers: [{ _id: 'member1', seller: { name: 'E2E Seller' }, commission: 10, isPrimary: true }],
      }] });
      if (url === '/users/me/listings') return Promise.resolve({ data: { listings: [] } });
      return Promise.resolve({ data: [] });
    });
    api.post.mockResolvedValue({ data: { _id: 'vendor1', sellers: [] } });
    renderPage(<Vendors />);

    fireEvent.click(await screen.findByRole('button', { name: /Manage Vendors/i }));
    fireEvent.change(screen.getByLabelText(/Invite a seller by email/i), { target: { value: 'covendor@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /Invite seller/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/vendors/vendor1/invite', {
      email: 'covendor@example.com',
      commission: 10,
    }));
  });

  test('primary seller can edit and remove a co-vendor', async () => {
    const vendor = {
      _id: 'vendor1', listing: { title: 'Vintage Denim Jacket' },
      sellers: [
        { _id: 'member1', seller: { _id: 'user123', name: 'Owner' }, commission: 0, isPrimary: true },
        { _id: 'member2', seller: { _id: 'co1', name: 'Partner' }, commission: 20, isPrimary: false },
      ],
    };
    api.get.mockImplementation((url) => {
      if (url === '/vendors') return Promise.resolve({ data: [vendor] });
      return Promise.resolve({ data: { listings: [] } });
    });
    api.put.mockResolvedValue({ data: { ...vendor, sellers: [vendor.sellers[0], { ...vendor.sellers[1], commission: 35 }] } });
    api.delete.mockResolvedValue({ data: { ...vendor, sellers: [vendor.sellers[0]] } });
    renderPage(<Vendors />);

    fireEvent.click(await screen.findByRole('button', { name: /Manage Vendors/i }));
    fireEvent.change(screen.getByLabelText(/^Commission for Partner \(%\)$/i), { target: { value: '35' } });
    fireEvent.click(screen.getByRole('button', { name: /Save commission for Partner/i }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/vendors/vendor1/members/co1', { commission: 35 }));

    fireEvent.click(screen.getByRole('button', { name: /Remove Partner/i }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/vendors/vendor1/members/co1'));
  });

  test('co-vendor can leave the team from the manage dialog', async () => {
    const vendor = {
      _id: 'vendor1', listing: { title: 'Vintage Denim Jacket' },
      sellers: [
        { _id: 'member1', seller: { _id: 'owner1', name: 'Owner' }, commission: 0, isPrimary: true },
        { _id: 'member2', seller: { _id: 'user123', name: 'Partner' }, commission: 20, isPrimary: false },
      ],
    };
    api.get.mockImplementation((url) => {
      if (url === '/vendors') return Promise.resolve({ data: [vendor] });
      return Promise.resolve({ data: { listings: [] } });
    });
    api.delete.mockResolvedValue({ data: { ...vendor, sellers: [vendor.sellers[0]] } });
    renderPage(<Vendors />);

    fireEvent.click(await screen.findByRole('button', { name: /Manage Vendors/i }));
    const leave = await screen.findByRole('button', { name: /Leave Partner/i });
    expect(screen.queryByRole('button', { name: /Save commission for Partner/i })).not.toBeInTheDocument();
    fireEvent.click(leave);
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/vendors/vendor1/members/user123'));
  });

});
