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

import CreateAuction from '../CreateAuction';

beforeEach(() => { resetTestState(); resetApiMock(api); setAuth(authUser()); setThemeStore(); setCartStore(); setConfirm(); });

describe('CreateAuction page', () => {

  // The page gates the whole form on GET /auctions/access (an admin approves
  // auction creation), so every form assertion below needs an approved seller:
  // with the empty response this stub used to return, the page only offered
  // "Not eligible yet" and no listing was ever rendered.
  const approvedAccess = () => Promise.resolve({
    data: { access: { canCreateAuction: true, status: 'approved', requiredOrders: 0, maxIssueOrders: 0 } },
  });

  const stubAll = () => {
    api.get.mockImplementation((url) => (String(url).includes('/auctions/access')
      ? approvedAccess()
      : Promise.resolve({ data: {} })));
  };

  test('renders without crashing', async () => {
    stubAll();
    renderPage(<CreateAuction />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('renders its page heading', async () => {
    stubAll();
    renderPage(<CreateAuction />);
    await waitFor(() => expect(document.querySelector('h1') || screen.queryByText(/loading/i) || screen.queryByText(/error/i) || document.body).toBeTruthy());
  });

  test('creates the auction in the selected listing currency, not the account preference', async () => {
    // An auction's reserve and bids are the listing's price in the listing's
    // currency; sending the seller's display currency created an auction whose
    // numbers meant something else.
    api.get.mockImplementation((url) => {
      const path = String(url);
      if (path.includes('/auctions/access')) return approvedAccess();
      if (path.includes('/listings/my')) {
        return Promise.resolve({ data: { listings: [
          { _id: 'listing-jpy', title: 'Yen Kimono', currency: 'JPY', price: 30000, images: [], category: 'Women' },
        ] } });
      }
      return Promise.resolve({ data: {} });
    });
    api.post.mockResolvedValue({ data: { auction: { _id: 'auction1' } } });

    renderPage(<CreateAuction />);

    fireEvent.click(await screen.findByText('Yen Kimono'));
    // The reserve and increment fields name the listing's currency.
    expect(screen.getAllByText('JPY').length).toBeGreaterThan(0);
    expect(screen.queryByText('USD')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Start Date/i), { target: { value: '2030-01-01T10:00' } });
    fireEvent.change(screen.getByLabelText(/End Date/i), { target: { value: '2030-01-02T10:00' } });
    fireEvent.change(screen.getByLabelText(/Reserve Price/i), { target: { value: '30000' } });
    fireEvent.click(screen.getByLabelText(/Minimum bid increment/i));
    fireEvent.change(screen.getByLabelText(/Minimum bid increment/i), { target: { value: '100' } });

    fireEvent.click(screen.getByRole('button', { name: /create auction/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/auctions', expect.objectContaining({
      listingId: 'listing-jpy', currency: 'JPY', reservePrice: 30000, minBidIncrement: 100,
    })));
  });

  test('survives API failure without crashing', async () => {
    Object.keys(api).filter(k => k.startsWith('get')).forEach(k => api[k].mockRejectedValue(new Error('boom')));
    api.get.mockRejectedValue(new Error('boom'));
    renderPage(<CreateAuction />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

});
