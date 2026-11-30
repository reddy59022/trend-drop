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
jest.mock('../../components/StripeCheckoutForm', () => ({
  __esModule: true,
  default: ({ totalAmount }) => <div data-testid="subscription-payment-form">{totalAmount}</div>,
}));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});
jest.mock('browser-image-compression', () => ({ __esModule: true, default: jest.fn(async (f) => f) }));

import api from '../../services/api';
import { loadStripe } from '@stripe/stripe-js';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser } from '../../test-utils';
import Subscriptions from '../Subscriptions';

const PLANS = [
  { id: 'free', name: 'Free', price: 0, annualPrice: 0, features: { reducedFees: false } },
  { id: 'basic', name: 'Basic', price: 9.99, annualPrice: 95.90, features: { reducedFees: true } },
  { id: 'pro', name: 'Pro', price: 29.99, annualPrice: 287.90, features: { reducedFees: true } },
  { id: 'enterprise', name: 'Enterprise', price: 99.99, annualPrice: 959.90, features: { reducedFees: true } },
];

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  loadStripe.mockResolvedValue({});
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm();
  api.get.mockImplementation((url) => {
    if (url === '/subscriptions/plans') return Promise.resolve({ data: PLANS });
    if (url === '/subscriptions') return Promise.resolve({ data: { tier: 'free' } });
    if (url === '/payments/publishable-key') {
      return Promise.resolve({ data: { configured: true, publishableKey: 'pk_test_123' } });
    }
    return Promise.resolve({ data: [] });
  });
  api.post.mockResolvedValue({ data: { tier: 'pro', billingCycle: 'monthly' } });
});

describe('Subscriptions page', () => {
  test('renders without crashing', async () => {
    renderPage(<Subscriptions />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('renders its page heading', async () => {
    renderPage(<Subscriptions />);
    expect(await screen.findByRole('heading', { name: /Seller Subscriptions/i })).toBeInTheDocument();
  });

  test('survives API failure without crashing', async () => {
    api.get.mockRejectedValue(new Error('boom'));
    renderPage(<Subscriptions />);
    await waitFor(() => expect(document.body).not.toBeEmptyDOMElement());
  });

  test('starts checkout for the selected annual plan instead of activating it directly', async () => {
    api.post.mockResolvedValue({
      data: {
        clientSecret: 'cs_sub_1',
        paymentIntentId: 'pi_sub_1',
        amount: 959.90,
        currency: 'USD',
        tier: 'enterprise',
        billingCycle: 'annual',
      },
    });

    renderPage(<Subscriptions />);
    expect(await screen.findByText('Enterprise')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Annual/i }));
    expect(screen.getByText('$959.90')).toBeInTheDocument();
    const subscribeButtons = await screen.findAllByRole('button', { name: 'Subscribe' });
    await waitFor(() => expect(subscribeButtons[2]).not.toBeDisabled());
    fireEvent.click(subscribeButtons[2]);

    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/subscriptions/checkout',
      { tier: 'enterprise', billingCycle: 'annual' },
    ));
    expect(api.post).not.toHaveBeenCalledWith('/subscriptions/subscribe', expect.anything());
    expect(await screen.findByText('Pay for enterprise')).toBeInTheDocument();
    expect(loadStripe).toHaveBeenCalled();
    expect(await screen.findByTestId('subscription-payment-form')).toHaveTextContent('$959.90');
  });

  test('shows annual plan pricing instead of monthly pricing when annual is selected', async () => {
    renderPage(<Subscriptions />);
    expect(await screen.findByText('Basic')).toBeInTheDocument();
    expect(screen.getByText('$9.99')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Annual/i }));
    expect(screen.getByText('$95.90')).toBeInTheDocument();
    expect(screen.queryByText('$9.99')).not.toBeInTheDocument();
  });

  test('disables the current plan instead of re-subscribing to it', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/subscriptions/plans') return Promise.resolve({ data: PLANS });
      if (url === '/subscriptions') {
        return Promise.resolve({ data: { tier: 'basic', endDate: new Date(Date.now() + 86400000).toISOString(), cancelAtPeriodEnd: false } });
      }
      if (url === '/payments/publishable-key') {
        return Promise.resolve({ data: { configured: true, publishableKey: 'pk_test_123' } });
      }
      return Promise.resolve({ data: [] });
    });
    renderPage(<Subscriptions />);

    const current = await screen.findByRole('button', { name: 'Current Plan' });
    expect(current).toBeDisabled();
    fireEvent.click(current);
    expect(api.post).not.toHaveBeenCalled();
  });

  test('cancels at period end instead of revoking the paid period immediately', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/subscriptions/plans') return Promise.resolve({ data: PLANS });
      if (url === '/subscriptions') {
        return Promise.resolve({ data: { tier: 'pro', endDate: new Date(Date.now() + 86400000).toISOString() } });
      }
      if (url === '/payments/publishable-key') {
        return Promise.resolve({ data: { configured: true, publishableKey: 'pk_test_123' } });
      }
      return Promise.resolve({ data: [] });
    });
    globalThis.__tdConfirm = jest.fn().mockResolvedValue(true);
    api.post.mockResolvedValue({ data: { message: 'ok' } });

    renderPage(<Subscriptions />);
    fireEvent.click(await screen.findByRole('button', { name: /Cancel at period end/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/subscriptions/cancel'));
  });
});
