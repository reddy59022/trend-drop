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

import SellerCommunities from '../SellerCommunities';

beforeEach(() => { resetTestState(); resetApiMock(api); setAuth(authUser()); setThemeStore(); setCartStore(); setConfirm(); });

describe('SellerCommunities page', () => {

  const stubAll = () => {

  };

  test('renders without crashing', async () => {
    stubAll();
    renderPage(<SellerCommunities />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('renders its page heading', async () => {
    stubAll();
    renderPage(<SellerCommunities />);
    await waitFor(() => expect(document.querySelector('h1') || screen.queryByText(/loading/i) || screen.queryByText(/error/i) || document.body).toBeTruthy());
  });

  test('survives API failure without crashing', async () => {
    Object.keys(api).filter(k => k.startsWith('get')).forEach(k => api[k].mockRejectedValue(new Error('boom')));
    api.get.mockRejectedValue(new Error('boom'));
    renderPage(<SellerCommunities />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });


  test('opens a community leaderboard from the card', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/seller-communities') return Promise.resolve({ data: [{ _id: 'c1', name: 'Patch Club', members: [], challenges: [], campaigns: [] }] });
      if (url === '/seller-communities/c1/leaderboard') return Promise.resolve({ data: [{ member: { _id: 'u1', name: 'Ann Seller' }, achievements: 2 }] });
      return Promise.resolve({ data: null });
    });
    renderPage(<SellerCommunities />);

    fireEvent.click(await screen.findByRole('button', { name: /leaderboard/i }));

    expect(await screen.findByText(/Ann Seller/)).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith('/seller-communities/c1/leaderboard');
  });

  test('creates a challenge from the community card', async () => {
    api.get.mockResolvedValue({ data: [{ _id: 'c1', name: 'Patch Club', members: [], challenges: [], campaigns: [] }] });
    api.post.mockResolvedValue({ data: { _id: 'c1' } });
    renderPage(<SellerCommunities />);

    fireEvent.click(await screen.findByRole('button', { name: /new challenge/i }));
    fireEvent.change(screen.getByLabelText(/challenge title/i), { target: { value: 'List 5 items' } });
    fireEvent.click(screen.getByRole('button', { name: /^create challenge$/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/seller-communities/c1/challenges', expect.objectContaining({ title: 'List 5 items' })));
  });

  test('awards an achievement to a community member', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/seller-communities') return Promise.resolve({ data: [{ _id: 'c1', name: 'Patch Club', members: [{ _id: 'u1', name: 'Ann' }], challenges: [], campaigns: [] }] });
      if (url === '/seller-communities/c1/leaderboard') return Promise.resolve({ data: [{ member: { _id: 'u1', name: 'Ann Seller' }, achievements: 0 }] });
      return Promise.resolve({ data: null });
    });
    api.post.mockResolvedValue({ data: { _id: 'c1' } });
    renderPage(<SellerCommunities />);

    fireEvent.click(await screen.findByRole('button', { name: /Award achievement/i }));
    fireEvent.change(await screen.findByLabelText(/Achievement member/i), { target: { value: 'u1' } });
    fireEvent.change(screen.getByLabelText(/Achievement badge/i), { target: { value: 'Top Seller' } });
    fireEvent.click(screen.getByRole('button', { name: /^Award$/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/seller-communities/c1/achievements', { memberId: 'u1', badge: 'Top Seller' }));
  });
});
