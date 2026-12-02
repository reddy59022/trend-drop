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
jest.mock('@stripe/react-stripe-js', () => ({
  __esModule: true,
  Elements: ({ children }) => <div>{children}</div>,
  useStripe: () => ({}),
  useElements: () => ({}),
}));
jest.mock('../../components/StripeCheckoutForm', () => ({ __esModule: true, default: () => <div>Card form</div> }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});

import { toast } from 'react-toastify';
import api, { applyBundleDiscount } from '../../services/api';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, authUser, sampleListing } from '../../test-utils';

import Cart from '../Cart';

beforeEach(() => { resetTestState(); resetApiMock(api); setAuth(authUser()); setThemeStore(); setCartStore(); setConfirm(); });

describe('Cart page', () => {
  test('renders the empty-bag state with a browse CTA', () => {
    setCartStore({ cart: [] });
    api.get.mockResolvedValue({ data: {} });
    renderPage(<Cart />);
    expect(screen.getByText('Your bag is empty')).toBeInTheDocument();
  });
  test('renders cart items with quantity controls and totals', () => {
    setCartStore({ cart: [{ listingId: 'listing123', title: 'Vintage Denim Jacket', price: 49.99, currency: 'USD', quantity: 2, thumbnail: '', available: 5 }] });
    api.get.mockResolvedValue({ data: {} });
    renderPage(<Cart />);
    expect(screen.getByText('Vintage Denim Jacket')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Proceed to Checkout/ })).toBeInTheDocument();
  });
  test('increases quantity when stock arrived as a boolean flag (rehydrated cart)', () => {
    // A server-synced line used to carry `available: true`, so the plus button
    // compared `1 < true`, changed nothing and toasted "Only true available".
    const store = setCartStore({ cart: [{ listingId: 'listing123', title: 'Jacket', price: 50, currency: 'USD', quantity: 1, thumbnail: '', available: true }] });
    api.get.mockResolvedValue({ data: {} });
    renderPage(<Cart />);

    fireEvent.click(screen.getByRole('button', { name: /Increase quantity of Jacket/ }));

    expect(store.updateQuantity).toHaveBeenCalledWith('listing123', 2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  test('stops at the real stock and names the number, not the flag', () => {
    const store = setCartStore({ cart: [{ listingId: 'listing123', title: 'Jacket', price: 50, currency: 'USD', quantity: 1, thumbnail: '', available: 1 }] });
    api.get.mockResolvedValue({ data: {} });
    renderPage(<Cart />);

    fireEvent.click(screen.getByRole('button', { name: /Increase quantity of Jacket/ }));

    expect(store.updateQuantity).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Only 1 available');
  });

  test('empty bag shows no checkout button and links to search', () => {
    setCartStore({ cart: [] });
    api.get.mockResolvedValue({ data: {} });
    renderPage(<Cart />);
    expect(screen.queryByRole('button', { name: /Proceed to Checkout/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Start Shopping' })).toHaveAttribute('href', '/search');
  });
  test('bundle discount validation does not send client-controlled prices', async () => {
    setCartStore({ cart: [{ listingId: 'listing123', title: 'Jacket', price: 50, currency: 'USD', quantity: 2, thumbnail: '', available: 5 }] });
    api.get.mockResolvedValue({ data: {} });
    applyBundleDiscount.mockResolvedValue({ data: { discounts: [], totalDiscount: 0 } });
    renderPage(<Cart />);

    await waitFor(() => expect(applyBundleDiscount).toHaveBeenCalledWith({
      items: [{ listingId: 'listing123', quantity: 2 }],
    }));
  });

  test('renders the server bundle discount in the displayed total', async () => {
    setCartStore({ cart: [{ listingId: 'listing123', title: 'Jacket', price: 50, currency: 'USD', quantity: 2, thumbnail: '', available: 5 }] });
    api.get.mockResolvedValue({ data: {} });
    applyBundleDiscount.mockResolvedValue({ data: {
      discounts: [{ ruleName: 'Buy two', discountAmount: 10 }],
      totalBundleDiscount: 10,
    } });
    renderPage(<Cart />);

    // Combined-weight shipping is charged once per listing line, not once
    // per unit: $100 items + $3.99 shipping + $5 protection − $10 discount.
    await waitFor(() => expect(screen.getByText('$98.99')).toBeInTheDocument());
  });

  test('two lines from one seller and origin show one combined shipping charge', async () => {
    setCartStore({ cart: [
      { listingId: 'l1', title: 'Linen Shirt', price: 20, currency: 'USD', quantity: 1, thumbnail: '', available: 5, sellerId: 'seller1', sellerName: 'Alex', sellerCountry: 'US', weight: 1 },
      { listingId: 'l2', title: 'Wool Scarf', price: 30, currency: 'USD', quantity: 1, thumbnail: '', available: 5, sellerId: 'seller1', sellerName: 'Alex', sellerCountry: 'US', weight: 2 },
    ] });
    api.get.mockResolvedValue({ data: {} });
    api.post.mockImplementation((url, body) => {
      if (body.itemPrice === 50 && body.weightKg === 3) {
        return Promise.resolve({ data: { buyer: { itemPrice: 50, shippingCost: 9.99, buyerProtectionFee: 2.5, totalPaid: 62.49 } } });
      }
      if (body.itemPrice === 20) {
        return Promise.resolve({ data: { buyer: { itemPrice: 20, shippingCost: 5.99, buyerProtectionFee: 1, totalPaid: 26.99 } } });
      }
      return Promise.resolve({ data: { buyer: { itemPrice: 30, shippingCost: 7.99, buyerProtectionFee: 1.5, totalPaid: 39.49 } } });
    });
    renderPage(<Cart />);

    expect(await screen.findByText(/Package 1/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Shipping: $9.99')).toBeInTheDocument());
    expect(screen.queryByText('Shipping: $13.98')).not.toBeInTheDocument();
    expect(screen.getAllByText(/Package \d+/)).toHaveLength(1);
    expect(screen.getByText(/ships from US/)).toBeInTheDocument();
  });

  test('quotes a live carrier rate once the delivery address is complete', async () => {
    setCartStore({ cart: [
      { listingId: 'l1', title: 'Linen Shirt', price: 20, currency: 'USD', quantity: 1, thumbnail: '', available: 5, sellerId: 'seller1', sellerName: 'Alex', sellerCountry: 'US', weight: 1 },
    ] });
    api.get.mockImplementation((url) => Promise.resolve({
      data: String(url).includes('/listings/')
        ? { listing: { _id: 'l1', title: 'Linen Shirt', available: true, sold: false, quantity: 5 } }
        : String(url).includes('/payments/publishable-key')
          ? { configured: true, publishableKey: 'pk_test_carrier_quotes' }
          : {},
    }));
    api.post.mockImplementation((url, body) => {
      if (url === '/payments/shipping-quote') {
        expect(body.items).toEqual([{ listingId: 'l1', quantity: 1 }]);
        return Promise.resolve({ data: { quotes: [{
          key: 'seller1::US', shippingCost: 10.5, currency: 'USD',
          source: 'carrier', carrier: 'USPS', service: 'Ground Advantage',
        }] } });
      }
      return Promise.resolve({ data: {
        buyer: { itemPrice: 20, shippingCost: 3.99, buyerProtectionFee: 1, totalPaid: 24.99 },
      } });
    });
    const { loadStripe } = require('@stripe/stripe-js');
    loadStripe.mockReturnValue(Promise.resolve({}));
    renderPage(<Cart />);

    // Stripe initialization resolves after its key request. Retry the click
    // until the payment form is mounted rather than racing that state.
    await waitFor(() => {
      const checkout = screen.queryByRole('button', { name: /Proceed to Checkout/ });
      if (checkout) fireEvent.click(checkout);
      expect(screen.queryByLabelText('Full name')).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('Full name'), { target: { value: 'Alex Buyer' } });
    fireEvent.change(screen.getByLabelText('Street address'), { target: { value: '10 Buyer Way' } });
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Austin' } });
    fireEvent.change(screen.getByLabelText('State or region'), { target: { value: 'TX' } });
    fireEvent.change(screen.getByLabelText('ZIP or postal code'), { target: { value: '78701' } });

    await waitFor(() => expect(screen.getByText('Shipping: $10.50')).toBeInTheDocument());
    expect(screen.getByText(/Live carrier rate/)).toBeInTheDocument();
  });

  test('promo apply flow calls validatePromo', async () => {
    setCartStore({ cart: [{ listingId: 'listing123', title: 'Jacket', price: 50, currency: 'USD', quantity: 1, thumbnail: '', available: 5 }] });
    api.get.mockResolvedValue({ data: {} });
    api.validatePromo.mockResolvedValue({ data: { valid: true, promo: { code: 'SAVE10', discountAmount: 5 } } });
    renderPage(<Cart />);
    const input = screen.getByPlaceholderText('Promo code');
    input.focus();
    const { fireEvent: fe } = require('@testing-library/react');
    fe.change(input, { target: { value: 'SAVE10' } });
    const apply = screen.getByRole('button', { name: /apply/i });
    fe.click(apply);
    await waitFor(() => expect(api.validatePromo).toHaveBeenCalledWith({
      code: 'SAVE10',
      items: [{ listingId: 'listing123', quantity: 1 }],
    }));
  });

  test('offers account credit and lets the buyer choose a partial amount', async () => {
    setAuth(authUser({ balance: { available: 20, pending: 0, currency: 'USD' } }));
    setCartStore({ cart: [{ listingId: 'listing123', title: 'Jacket', price: 50, currency: 'USD', quantity: 1, thumbnail: '', available: 5 }] });
    api.get.mockResolvedValue({ data: {} });
    api.post.mockResolvedValue({ data: {
      buyer: { itemPrice: 50, shippingCost: 3.99, buyerProtectionFee: 2.5, totalPaid: 56.49 },
    } });
    renderPage(<Cart />);

    const toggle = await screen.findByLabelText(/Use account credit/);
    expect(toggle).toBeInTheDocument();
    fireEvent.click(toggle);

    const amount = screen.getByLabelText(/Credit to apply/i);
    expect(amount).toHaveValue(20);
    fireEvent.change(amount, { target: { value: '5' } });
    expect(amount).toHaveValue(5);
    expect(screen.getByText('Account credit')).toBeInTheDocument();
  });

  test('updates the displayed total when a promo is applied', async () => {
    setCartStore({ cart: [{ listingId: 'listing123', title: 'Jacket', price: 50, currency: 'USD', quantity: 1, thumbnail: '', available: 5, sellerId: 'seller1' }] });
    api.get.mockResolvedValue({ data: {} });
    api.post.mockResolvedValue({ data: {
      buyer: { itemPrice: 50, shippingCost: 4, buyerProtectionFee: 2.5, totalPaid: 56.5 },
    } });
    api.validatePromo.mockResolvedValue({ data: { valid: true, promo: { code: 'SAVE10', discountAmount: 5 } } });
    renderPage(<Cart />);

    await waitFor(() => expect(screen.getByText('$56.50')).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText('Promo code'), { target: { value: 'SAVE10' } });
    fireEvent.click(screen.getByRole('button', { name: /apply/i }));

    await waitFor(() => expect(screen.getByText('$51.50')).toBeInTheDocument());
  });

  test('skips card entry when account credit covers the whole order', async () => {
    setAuth(authUser({ balance: { available: 100, pending: 0, currency: 'USD' } }));
    setCartStore({ cart: [{ listingId: 'listing123', title: 'Jacket', price: 50, currency: 'USD', quantity: 1, thumbnail: '', available: 5, sellerId: 'seller1' }] });
    api.get.mockImplementation((url) => Promise.resolve({
      data: String(url).includes('/listings/')
        ? { listing: { _id: 'listing123', title: 'Jacket', available: true, sold: false, quantity: 5 } }
        : {},
    }));
    api.post.mockResolvedValue({ data: {
      buyer: { itemPrice: 50, shippingCost: 3.99, buyerProtectionFee: 2.5, totalPaid: 56.49 },
    } });
    renderPage(<Cart />);

    fireEvent.click(await screen.findByLabelText(/Use account credit/));
    fireEvent.click(await screen.findByRole('button', { name: /Proceed to Checkout/ }));

    // Credit covers the total: the buyer gets a card-free submit instead of
    // the Stripe card form (which never loads here — no publishable key).
    expect(await screen.findByText(/No card needed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Place order with credit/i })).toBeInTheDocument();
    expect(screen.queryByText(/Loading payment system/i)).not.toBeInTheDocument();
  });

  test('keeps card entry when credit only covers part of the order', async () => {
    setAuth(authUser({ balance: { available: 10, pending: 0, currency: 'USD' } }));
    setCartStore({ cart: [{ listingId: 'listing123', title: 'Jacket', price: 50, currency: 'USD', quantity: 1, thumbnail: '', available: 5, sellerId: 'seller1' }] });
    api.get.mockImplementation((url) => Promise.resolve({
      data: String(url).includes('/listings/')
        ? { listing: { _id: 'listing123', title: 'Jacket', available: true, sold: false, quantity: 5 } }
        : {},
    }));
    api.post.mockResolvedValue({ data: {
      buyer: { itemPrice: 50, shippingCost: 3.99, buyerProtectionFee: 2.5, totalPaid: 56.49 },
    } });
    renderPage(<Cart />);

    fireEvent.click(await screen.findByLabelText(/Use account credit/));
    fireEvent.click(await screen.findByRole('button', { name: /Proceed to Checkout/ }));

    await waitFor(() => expect(screen.queryByText(/No card needed/i)).not.toBeInTheDocument());
  });
});
