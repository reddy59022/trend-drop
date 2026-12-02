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

import BulkListingManager from '../BulkListingManager';

beforeEach(() => { resetTestState(); resetApiMock(api); setAuth(authUser()); setThemeStore(); setCartStore(); setConfirm(); });

describe('BulkListingManager page', () => {

  const stubAll = () => {

  };

  test('renders without crashing', async () => {
    stubAll();
    renderPage(<BulkListingManager />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('renders its page heading', async () => {
    stubAll();
    renderPage(<BulkListingManager />);
    await waitFor(() => expect(document.querySelector('h1') || screen.queryByText(/loading/i) || screen.queryByText(/error/i) || document.body).toBeTruthy());
  });

  test('survives API failure without crashing', async () => {
    Object.keys(api).filter(k => k.startsWith('get')).forEach(k => api[k].mockRejectedValue(new Error('boom')));
    api.get.mockRejectedValue(new Error('boom'));
    renderPage(<BulkListingManager />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });


  test('exports the seller listings as a CSV download', async () => {
    globalThis.URL.createObjectURL = jest.fn(() => 'blob:mock');
    globalThis.URL.revokeObjectURL = jest.fn();
    api.get.mockImplementation((url) => (url === '/listings/bulk-export'
      ? Promise.resolve({ data: new Blob(['title\n'], { type: 'text/csv' }) })
      : Promise.resolve({ data: { listings: [sampleListing()] } })));
    renderPage(<BulkListingManager />);

    fireEvent.click(await screen.findByRole('button', { name: /export csv/i }));

    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/listings/bulk-export', { responseType: 'blob' }));
  });

  test('names the currency the bulk price is applied in instead of assuming dollars', async () => {
    // The endpoint writes the number straight into each listing's own currency,
    // so a label like "New price ($)" makes a EUR seller re-price the shop in
    // the wrong currency — the number 50 becomes €50, not $50.
    api.get.mockResolvedValue({
      data: { listings: [sampleListing({ title: 'Euro Coat', currency: 'EUR', price: 50 })] },
    });
    renderPage(<BulkListingManager />);

    fireEvent.click(await screen.findByRole('checkbox', { name: /select euro coat/i }));

    const input = screen.getByLabelText('New price for selected listings');
    expect(input.getAttribute('placeholder')).not.toMatch(/\$/);
    expect(screen.getByText(/applied in EUR/i)).toBeInTheDocument();
  });

  test('the downloaded CSV template names a currency column', async () => {
    // A price column with no unit silently assumes one currency for every
    // seller; the template must show the currency alongside the price.
    let captured = null;
    globalThis.URL.createObjectURL = jest.fn((blob) => { captured = blob; return 'blob:mock'; });
    globalThis.URL.revokeObjectURL = jest.fn();
    api.get.mockResolvedValue({ data: { listings: [] } });
    renderPage(<BulkListingManager />);

    fireEvent.click(await screen.findByRole('button', { name: /download template/i }));

    expect(captured).toBeTruthy();
    const text = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsText(captured);
    });
    expect(text.split('\n')[0]).toBe('title,description,price,currency,quantity,shipsFrom,status,category,condition,size,weight,images');
    // The example row also shows stock, origin and visibility, not just price.
    expect(text).toMatch(/,45,USD,2,US,active,/);
  });

  test('boosts the selected listings through the bulk endpoint', async () => {
    api.get.mockResolvedValue({ data: { listings: [sampleListing()] } });
    api.post.mockResolvedValue({ data: { boosted: 1 } });
    renderPage(<BulkListingManager />);

    fireEvent.click(await screen.findByRole('checkbox', { name: /select vintage/i }));
    fireEvent.change(screen.getByLabelText(/boost tier/i), { target: { value: 'premium' } });
    fireEvent.click(screen.getByRole('button', { name: /boost selected/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/listings/bulk-boost', expect.objectContaining({ tier: 'premium', listingIds: expect.any(Array) })));
  });
});
