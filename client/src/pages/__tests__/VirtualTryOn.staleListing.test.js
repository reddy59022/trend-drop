import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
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
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useParams: () => ({ listingId: globalThis.__tdTryOnListingId }),
  useNavigate: () => globalThis.__tdNavigate,
}));

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, authUser } from '../../test-utils';
import VirtualTryOn from '../VirtualTryOn';

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm();
  globalThis.__tdNavigate = jest.fn();
});

describe('VirtualTryOn page when the listing changes', () => {
  test('a try-on saved from the bare page does not inherit the previously viewed listing', async () => {
    globalThis.__tdTryOnListingId = 'listing-a';
    api.get.mockImplementation((url) => {
      if (url === '/listings/listing-a') {
        return Promise.resolve({ data: { listing: { _id: 'listing-a', title: 'Red dress', price: 40, currency: 'USD' } } });
      }
      if (url === '/virtual-try-on/settings') return Promise.resolve({ data: {} });
      if (url === '/virtual-try-on') return Promise.resolve({ data: [] });
      return Promise.resolve({ data: {} });
    });
    api.post.mockResolvedValue({ data: { fitAnalysis: null, listingId: null } });

    const { rerender } = render(<MemoryRouter><VirtualTryOn /></MemoryRouter>);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/listings/listing-a'));

    // The visitor leaves the listing try-on for the general try-on page.
    globalThis.__tdTryOnListingId = undefined;
    await act(async () => { rerender(<MemoryRouter><VirtualTryOn /></MemoryRouter>); });

    // Upload a photo so the Save action becomes available.
    fireEvent.click(screen.getAllByRole('button', { name: /upload/i })[0]);
    const fileInput = document.getElementById('virtual-try-on-upload-photo');
    const file = new File(['photo'], 'tryon.png', { type: 'image/png' });
    await act(async () => { fireEvent.change(fileInput, { target: { files: [file] } }); });

    let saveButton;
    await waitFor(() => {
      saveButton = screen.getAllByRole('button', { name: /save try-on/i })[0];
      expect(saveButton).not.toBeDisabled();
    });
    await act(async () => { fireEvent.click(saveButton); });

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const sessionCall = api.post.mock.calls.find(([url]) => url === '/virtual-try-on/session');
    expect(sessionCall).toBeDefined();
    expect(sessionCall[1].listingId).toBeUndefined();
  });
});
