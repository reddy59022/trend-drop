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
jest.mock('../../components/ShopBoostCard', () => ({ __esModule: true, default: () => <div data-testid="boost-card" /> }));
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({ __esModule: true, Elements: ({ children }) => <div>{children}</div> }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});

import api from '../../services/api';
import {
  getPayoutDashboard, getCommissionInfo, getRatingsBySeller, getBundleRules,
  getPromos, createPromo, createBundleRule, sendOfferToLikers,
} from '../../services/api';
import { toast } from 'react-toastify';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser, sampleListing } from '../../test-utils';

import SellerDashboard from '../SellerDashboard';
import BulkListingManager from '../BulkListingManager';

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
  getPayoutDashboard.mockResolvedValue({
    data: { commissionRate: 0.08, commissionPercent: 8, totalSales: 0, totalEarnings: 0, pendingAmount: 0, payoutHistory: [] },
  });
  getCommissionInfo.mockResolvedValue({ data: { commissionPercent: 8, sellerKeeps: '92%' } });
  getRatingsBySeller.mockResolvedValue({ data: { averageRating: 4.5, count: 2 } });
  getBundleRules.mockResolvedValue({ data: [] });
  getPromos.mockResolvedValue({ data: [] });
  api.get.mockImplementation((url) => (
    String(url).includes('/listings/user/')
      ? Promise.resolve({ data: { listings: [sampleListing({ seller: { _id: 'user123' } })] } })
      : Promise.resolve({ data: { listings: [sampleListing()] } })
  ));
});

describe('BulkListingManager price guard', () => {
  const openWithOneSelected = async () => {
    renderPage(<BulkListingManager />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /select vintage/i }));
    return screen.getByLabelText('New price for selected listings');
  };

  test('refuses to write a zero price to every selected listing', async () => {
    const price = await openWithOneSelected();
    fireEvent.change(price, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /update price/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/greater than 0/i)));
    expect(api.patch).not.toHaveBeenCalledWith('/listings/bulk-price', expect.anything());
  });

  test('refuses to write a negative price to every selected listing', async () => {
    const price = await openWithOneSelected();
    fireEvent.change(price, { target: { value: '-12' } });
    fireEvent.click(screen.getByRole('button', { name: /update price/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/greater than 0/i)));
    expect(api.patch).not.toHaveBeenCalledWith('/listings/bulk-price', expect.anything());
  });
});

describe('SellerDashboard promo/bundle/offer guards', () => {
  test('refuses a percentage promo above 100% that would make orders negative', async () => {
    renderPage(<SellerDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Promo Codes' }));
    fireEvent.click(screen.getByRole('button', { name: /New Promo/i }));
    fireEvent.change(screen.getByLabelText('Promo code'), { target: { value: 'TOOMUCH' } });
    fireEvent.change(screen.getByLabelText('Promo discount value'), { target: { value: '150' } });
    fireEvent.click(screen.getByRole('button', { name: /Create Promo/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/100/)));
    expect(createPromo).not.toHaveBeenCalled();
  });

  test('refuses a bundle discount above 100%', async () => {
    renderPage(<SellerDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bundle Rules' }));
    fireEvent.click(screen.getByRole('button', { name: /New Rule/i }));
    fireEvent.change(await screen.findByPlaceholderText(/Rule name/i), { target: { value: 'Everything must go' } });
    fireEvent.change(screen.getByLabelText('Bundle discount percent'), { target: { value: '150' } });
    fireEvent.click(screen.getByRole('button', { name: /Create Rule/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/between 1 and 100/i)));
    expect(createBundleRule).not.toHaveBeenCalled();
  });

  test('refuses a fixed offer that is not below the listing price', async () => {
    renderPage(<SellerDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Offers to Likers' }));
    fireEvent.change(await screen.findByLabelText(/select listing/i), { target: { value: 'listing123' } });
    fireEvent.change(screen.getByLabelText(/discount type/i), { target: { value: 'fixed' } });
    // The listing costs 49.99 in its own currency; a 49.99 "discount" sells it for 0.
    fireEvent.change(screen.getByLabelText(/discount value/i), { target: { value: '49.99' } });
    fireEvent.click(screen.getByRole('button', { name: /Send Offer to Likers/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/less than the listing price/i)));
    expect(sendOfferToLikers).not.toHaveBeenCalled();
  });
});
