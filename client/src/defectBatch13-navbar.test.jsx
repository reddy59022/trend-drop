/**
 * Defect batch 13 — notification badge header contract.
 *
 * The notifications list now reports two numbers: `X-Total-Count` is the paged
 * total of the filtered list (so pagination works) and `X-Unread-Count` is the
 * unread badge count. The header read `X-Total-Count`, so the badge showed every
 * notification in the list instead of the unread ones.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('./services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme }));
jest.mock('./hooks/useDialogA11y', () => ({ __esModule: true, default: () => ({ dialogProps: {} }) }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));

import api from './services/api';
import Navbar from './components/Navbar';
import { authUser } from './test-utils';

const themeStub = () => ({
  theme: 'light',
  toggleTheme: jest.fn(),
  language: 'en',
  changeLanguage: jest.fn(),
  currency: 'USD',
  changeCurrency: jest.fn(),
  country: 'US',
  changeCountry: jest.fn(),
});

beforeEach(() => {
  globalThis.__tdAuth = { user: authUser(), loading: false, logout: jest.fn() };
  globalThis.__tdCart = { cart: [], addToCart: jest.fn() };
  globalThis.__tdTheme = themeStub();
});

const renderNavbar = () => render(
  <MemoryRouter>
    <Navbar />
  </MemoryRouter>,
);

describe('notification badge header', () => {
  test('the badge shows the unread count, not the paged total', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).startsWith('/notifications')) {
        // 12 notifications in the filtered list, 3 of them unread.
        return Promise.resolve({ data: {}, headers: { 'x-total-count': '12', 'x-unread-count': '3' } });
      }
      return Promise.resolve({ data: [] });
    });

    renderNavbar();

    expect(await screen.findByLabelText('Notifications, 3 unread')).toBeInTheDocument();
    expect(screen.queryByLabelText('Notifications, 12 unread')).not.toBeInTheDocument();
  });

  test('a server that only reports the total still drives the badge', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).startsWith('/notifications')) {
        return Promise.resolve({ data: {}, headers: { 'x-total-count': '4' } });
      }
      return Promise.resolve({ data: [] });
    });

    renderNavbar();

    expect(await screen.findByLabelText('Notifications, 4 unread')).toBeInTheDocument();
  });
});
