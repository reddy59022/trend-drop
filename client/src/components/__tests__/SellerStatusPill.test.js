import '@testing-library/jest-dom';
import React from 'react';
import { screen } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser } from '../../test-utils';
import SellerStatusPill from '../SellerStatusPill';

const payload = {
  state: 'setup_incomplete',
  severity: 'warning',
  label: 'Setup incomplete',
  visibilityNotice: 'Buyers cannot see your listings until seller onboarding and your ship-from address are complete.',
};

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm();
});

describe('SellerStatusPill', () => {
  test('shows the live label and links to the seller status page', async () => {
    api.get.mockResolvedValue({ data: payload });
    renderPage(<SellerStatusPill />);

    const link = await screen.findByRole('link', { name: /seller status: setup incomplete/i });
    expect(link).toHaveAttribute('href', '/seller/status');
    expect(link).toHaveAttribute('title', expect.stringMatching(/cannot see your listings/i));
  });

  test('renders nothing when the status cannot be loaded', async () => {
    api.get.mockRejectedValue(new Error('offline'));
    const { container } = renderPage(<SellerStatusPill />);

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(container.querySelector('.seller-status-pill')).toBeNull();
  });
});
