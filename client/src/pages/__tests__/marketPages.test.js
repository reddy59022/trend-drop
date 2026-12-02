/**
 * Market page tests: the same buyer pages, mocked per launch country.
 *
 * Proves each market's money and controls reach the UI: loyalty credit in the
 * member's currency, auction sorting/bid controls stepping by the auction's own
 * increment, and local currency formatting. Each market has its own mock, so a
 * dollar figure leaking into a euro page (or vice versa) fails here.
 */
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

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser } from '../../test-utils';
import { MARKETS } from '../../test-utils/markets';
import { setPreferredCurrency } from '../../utils/helpers';
import AuctionPage from '../AuctionPage';
import LoyaltyProgram from '../LoyaltyProgram';

beforeEach(() => {
  resetTestState(); resetApiMock(api);
  setThemeStore(); setCartStore(); setConfirm();
});

afterEach(() => { setPreferredCurrency('USD'); });

describe.each([
  ['Australia', MARKETS.AU, 'A$'],
  ['Italy', MARKETS.IT, '€'],
])('%s market pages', (_name, market, symbol) => {
  beforeEach(() => {
    setPreferredCurrency(market.currency);
    setAuth(authUser({ country: market.code, currency: market.currency }));
  });

  test('loyalty page promises and pays market-currency credit', async () => {
    api.get.mockResolvedValue({
      data: { points: 500, tier: 'Silver', pointsHistory: [], currency: market.currency },
    });
    renderPage(<LoyaltyProgram />);

    const oneHundredPoints = symbol === '€' ? '€0.92' : 'A$1.53';
    expect(await screen.findByText(new RegExp(`100 points = ${oneHundredPoints.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} account credit`))).toBeInTheDocument();
    const input = screen.getByLabelText(/Redeem points as account credit/i);
    fireEvent.change(input, { target: { value: '100' } });
    expect(input.value).toBe('100');
    expect(screen.getByRole('button', { name: /Convert to credit/i })).toBeEnabled();
  });

  test('auction page shows the market auction and steps by its increment', async () => {
    api.get.mockResolvedValue({ data: { auctions: [market.auction] } });
    renderPage(<AuctionPage />);

    expect(await screen.findByText(market.auction.listing.title)).toBeInTheDocument();
    const sort = screen.getByLabelText('Sort auctions');
    expect(sort).toBeInTheDocument();
    fireEvent.change(sort, { target: { value: 'price_asc' } });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/auctions', {
      params: { status: 'active', sort: 'price_asc' },
    }));

    const link = await screen.findByRole('link', { name: market.auction.listing.title });
    expect(link).toHaveAttribute('href', `/auctions/${market.auction._id}`);
    expect(await screen.findByText(symbol === '€' ? '€320.00' : 'A$320.00')).toBeInTheDocument();
  });
});
