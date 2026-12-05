import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { toast } from 'react-toastify';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({
  __esModule: true,
  Elements: ({ children }) => <div>{children}</div>,
  CardNumberElement: () => <div data-testid="card-number" />,
  CardExpiryElement: () => <div data-testid="card-expiry" />,
  CardCvcElement: () => <div data-testid="card-cvc" />,
  useStripe: () => globalThis.__tdStripe,
  useElements: () => globalThis.__tdStripeElements,
}));

import api, { createGuestIntent, createGuestOrder } from '../../services/api';
import { loadStripe } from '@stripe/stripe-js';
import {
  resetTestState, resetApiMock, setAuth, setThemeStore, setCartStore, setConfirm, routerFuture,
} from '../../test-utils';

import Cart from '../Cart';

const ITEM = {
  listingId: 'listing123', title: 'Vintage Denim Jacket', price: 50,
  currency: 'USD', quantity: 1, thumbnail: '', available: 5,
  sellerId: 'seller1', sellerName: 'Alex',
};

const SHIPPING = { fullName: 'Guest Buyer', street1: '1 Guest Way', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US', phone: '' };

const mockStripe = () => {
  globalThis.__tdStripe = {
    createPaymentMethod: jest.fn().mockResolvedValue({ paymentMethod: { id: 'pm_guest_1' } }),
    confirmCardPayment: jest.fn().mockResolvedValue({
      paymentIntent: { id: 'pi_guest_1', status: 'requires_capture', amount: 5650 },
      error: undefined,
    }),
    handleCardAction: jest.fn(),
  };
  globalThis.__tdStripeElements = { getElement: () => ({}) };
  loadStripe.mockImplementation(() => Promise.resolve(globalThis.__tdStripe));
};

const wireApi = () => {
  api.get.mockImplementation((url) => {
    if (url === '/payments/publishable-key') {
      return Promise.resolve({ data: { publishableKey: 'pk_test_guest', configured: true, testMode: false } });
    }
    if (typeof url === 'string' && url.startsWith('/listings/')) {
      return Promise.resolve({
        data: { listing: { _id: ITEM.listingId, title: ITEM.title, price: ITEM.price, available: true, sold: false, quantity: 5 } },
      });
    }
    return Promise.resolve({ data: {} });
  });
  api.post.mockImplementation((url) => {
    if (url === '/payments/breakdown') {
      return Promise.resolve({ data: { buyer: { itemPrice: 50, shippingCost: 4, buyerProtectionFee: 2.5, totalPaid: 56.5 } } });
    }
    return Promise.resolve({ data: {} });
  });
  createGuestIntent.mockResolvedValue({
    data: { clientSecret: 'cs_guest_1', paymentIntentId: 'pi_guest_1', amount: 56.5 },
  });
  createGuestOrder.mockResolvedValue({ data: { _id: 'txn_guest_1', status: 'paid' } });
};

const fillShipping = () => {
  fireEvent.change(screen.getByLabelText('Full name'), { target: { value: SHIPPING.fullName } });
  fireEvent.change(screen.getByLabelText('Street address'), { target: { value: SHIPPING.street1 } });
  fireEvent.change(screen.getByLabelText('City'), { target: { value: SHIPPING.city } });
  fireEvent.change(screen.getByLabelText('State or region'), { target: { value: SHIPPING.state } });
  fireEvent.change(screen.getByLabelText('ZIP or postal code'), { target: { value: SHIPPING.postalCode } });
};

const renderCart = () => render(
  <MemoryRouter future={routerFuture}>
    <Cart />
  </MemoryRouter>,
);

beforeEach(() => {
  jest.clearAllMocks();
  resetTestState();
  resetApiMock(api);
  setAuth(null); // signed out
  setThemeStore();
  setCartStore({ cart: [ITEM], clearCart: jest.fn() });
  setConfirm();
  mockStripe();
  wireApi();
});

describe('guest checkout in the cart', () => {
  test('a signed-out visitor with one item is offered guest checkout', async () => {
    renderCart();
    expect(await screen.findByRole('button', { name: /Checkout as guest/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Proceed to Checkout/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Sign in$/i })).toHaveAttribute('href', '/login');
  });

  test('a multi-item bag explains the one-item limit instead of promising a checkout', async () => {
    setCartStore({ cart: [ITEM, { ...ITEM, listingId: 'listing456', title: 'Second Jacket' }], clearCart: jest.fn() });
    renderCart();
    expect(await screen.findByText(/Guest checkout buys one item at a time/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Checkout as guest/i })).not.toBeInTheDocument();
  });

  test('a guest who never enters an email is blocked before any card authorization', async () => {
    renderCart();
    fireEvent.click(await screen.findByRole('button', { name: /Checkout as guest/i }));
    const pay = await screen.findByRole('button', { name: /Pay/i });
    fillShipping();
    fireEvent.click(pay);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Enter your email so we can send your receipt/i);
    expect(createGuestIntent).not.toHaveBeenCalled();
    expect(globalThis.__tdStripe.confirmCardPayment).not.toHaveBeenCalled();
  });

  test('the full guest flow authorizes, orders, and confirms without an account', async () => {
    renderCart();
    fireEvent.click(await screen.findByRole('button', { name: /Checkout as guest/i }));

    const email = await screen.findByLabelText(/Email address/i);
    fireEvent.change(email, { target: { value: 'Guest@Example.com' } });
    fillShipping();
    fireEvent.click(await screen.findByRole('button', { name: /Pay/i }));

    await waitFor(() => expect(createGuestIntent).toHaveBeenCalledTimes(1));
    expect(createGuestIntent).toHaveBeenCalledWith({
      listingId: ITEM.listingId,
      buyerEmail: 'guest@example.com',
      shippingAddress: expect.objectContaining({ fullName: SHIPPING.fullName, postalCode: SHIPPING.postalCode }),
      buyerCountry: 'US',
    });

    await waitFor(() => expect(globalThis.__tdStripe.confirmCardPayment).toHaveBeenCalledWith('cs_guest_1', { payment_method: 'pm_guest_1' }));
    await waitFor(() => expect(createGuestOrder).toHaveBeenCalledWith(expect.objectContaining({
      paymentIntentId: 'pi_guest_1',
      listingId: ITEM.listingId,
      buyerEmail: 'guest@example.com',
    })));

    expect(await screen.findByText('Order confirmed')).toBeInTheDocument();
    expect(screen.getByText(/guest@example.com/)).toBeInTheDocument();
    expect(globalThis.__tdCart.clearCart).toHaveBeenCalled();
    // The account checkout path must never run for a guest.
    expect(api.post).not.toHaveBeenCalledWith('/payments/create-intent', expect.anything());
    expect(api.post).not.toHaveBeenCalledWith('/payments/confirm-batch', expect.anything());
  });

  test('a declined card surfaces the error and leaves the bag intact', async () => {
    globalThis.__tdStripe.confirmCardPayment.mockResolvedValue({
      error: { message: 'Your card was declined.' },
      paymentIntent: undefined,
    });
    renderCart();
    fireEvent.click(await screen.findByRole('button', { name: /Checkout as guest/i }));
    fireEvent.change(await screen.findByLabelText(/Email address/i), { target: { value: 'guest@example.com' } });
    fillShipping();
    fireEvent.click(await screen.findByRole('button', { name: /Pay/i }));

    await waitFor(() => expect(globalThis.__tdStripe.confirmCardPayment).toHaveBeenCalled());
    // The decline is surfaced to the guest (same channel as the account
    // checkout), and no order or cart mutation follows it.
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Your card was declined.'));
    expect(createGuestOrder).not.toHaveBeenCalled();
    expect(globalThis.__tdCart.clearCart).not.toHaveBeenCalled();
  });
});
