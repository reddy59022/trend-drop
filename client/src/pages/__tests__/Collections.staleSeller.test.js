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
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useParams: () => ({ sellerId: globalThis.__tdCollectionsSeller }),
  useNavigate: () => globalThis.__tdNavigate,
}));

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, authUser, sampleListing } from '../../test-utils';
import Collections from '../Collections';

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm();
  globalThis.__tdNavigate = jest.fn();
});

describe('Collections page when the seller changes', () => {
  test("never shows the previous seller's collection items under the new seller's URL", async () => {
    globalThis.__tdCollectionsSeller = 'seller-a';
    api.getSellerCollections.mockResolvedValue({ data: [{ _id: 'c-a', name: 'A collection', listings: [] }] });
    api.getCollection.mockImplementation((collectionId) => (
      collectionId === 'c-a'
        ? Promise.resolve({ data: { listings: [sampleListing({ _id: 'l-a', title: 'A item' })] } })
        : Promise.resolve({ data: { listings: [sampleListing({ _id: 'l-b', title: 'B item' })] } })
    ));

    const { rerender } = render(<MemoryRouter><Collections /></MemoryRouter>);
    expect(await screen.findByText('A item')).toBeInTheDocument();

    api.getSellerCollections.mockResolvedValue({ data: [{ _id: 'c-b', name: 'B collection', listings: [] }] });
    globalThis.__tdCollectionsSeller = 'seller-b';
    await act(async () => { rerender(<MemoryRouter><Collections /></MemoryRouter>); });

    await waitFor(() => {
      expect(screen.queryByText('A item')).not.toBeInTheDocument();
    });
    expect(await screen.findByText('B item')).toBeInTheDocument();
  });
});
