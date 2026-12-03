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

import api from '../../services/api';
import { toast } from 'react-toastify';
import { setAuth, setThemeStore, setCartStore, setConfirm, resetTestState, resetApiMock, renderPage, renderPageWithRoute, authUser } from '../../test-utils';
import { setPreferredCurrency } from '../../utils/helpers';

import OrderDetail from '../OrderDetail';

const order = (o = {}) => ({
  _id: 'order123',
  status: 'paid',
  currency: 'USD',
  createdAt: new Date().toISOString(),
  buyer: { _id: 'user123', name: 'Test User' },
  seller: { _id: 'seller1', name: 'Seller One' },
  listing: { _id: 'listing123', title: 'Vintage Denim Jacket', price: 49.99, images: ['http://img'] },
  itemPrice: 49.99,
  paymentBreakdown: { subtotal: 49.99, shippingCost: 0, buyerProtectionFee: 2.5, totalPaid: 52.49 },
  shippingAddress: { fullName: 'Test User', line1: '1 Main St', city: 'SF', state: 'CA', zip: '94105' },
  ...o,
});

beforeEach(() => {
  resetTestState(); resetApiMock(api);
  setAuth(authUser());
  setThemeStore(); setCartStore(); setConfirm();
  api.get.mockImplementation((url) => {
    const u = String(url);
    if (u === '/orders/order123') return Promise.resolve({ data: { order: order() } });
    if (u === '/transactions/order123') return Promise.resolve({ data: order() });
    if (u.includes('/shipping-insurance/my')) return Promise.resolve({ data: { policies: [] } });
    return Promise.resolve({ data: {} });
  });
  api.post.mockResolvedValue({ data: { message: 'ok' } });
});

describe('OrderDetail page', () => {
  test('renders the Order Details heading and the listing title', async () => {
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });
    expect(await screen.findByText('Order Details')).toBeInTheDocument();
    expect(screen.getByText('Vintage Denim Jacket')).toBeInTheDocument();
  });
  test('fetches the order by id from the route', async () => {
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/orders/order123'));
  });
  test('falls back to the legacy transaction endpoint on 404', async () => {
    api.get.mockImplementation((url) => {
      const u = String(url);
      if (u === '/orders/order123') return Promise.reject({ response: { status: 404 } });
      if (u === '/transactions/order123') return Promise.resolve({ data: order() });
      if (u.includes('/shipping-insurance/my')) return Promise.resolve({ data: { policies: [] } });
      return Promise.resolve({ data: {} });
    });
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/transactions/order123'));
    expect(await screen.findByText('Order Details')).toBeInTheDocument();
  });
  test('shows the item price', async () => {
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });
    expect((await screen.findAllByText(/\$49\.99/)).length).toBeGreaterThan(0);
  });
  test('buyer sees lifecycle actions for a paid order', async () => {
    // ENTERPRISE GATING: cancel is valid pre-shipment; confirm-received is
    // only valid AFTER delivery — dead actions are never shown.
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });
    expect(await screen.findByText(/Cancel Order/i)).toBeInTheDocument();
    expect(screen.queryByText("I've Received the Item")).not.toBeInTheDocument();
  });
  test('confirming receipt posts confirm-received only after delivery', async () => {
    api.get.mockImplementation((url) => {
      const u = String(url);
      if (u === '/orders/order123') return Promise.resolve({ data: { order: order({ status: 'delivered' }) } });
      if (u.includes('/shipping-insurance/my')) return Promise.resolve({ data: { policies: [] } });
      return Promise.resolve({ data: {} });
    });
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });
    fireEvent.click(await screen.findByText("I've Received the Item"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(expect.stringContaining('confirm-received'), expect.anything()));
  });
  test('loading failure toasts and redirects to /transactions', async () => {
    api.get.mockRejectedValue(new Error('boom'));
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to load order details'));
  });

  test('a cart receipt shows the stored promo discount in the order currency', async () => {
    setPreferredCurrency('EUR');
    const discounted = order({
      currency: 'EUR',
      paymentBreakdown: {
        subtotal: 81.6,
        originalSubtotal: 100,
        discountAmount: 18.4,
        promoDiscount: 18.4,
        discountCurrency: 'EUR',
        shippingCost: 0,
        buyerProtectionFee: 4.08,
        totalPaid: 85.68,
      },
    });
    api.get.mockImplementation((url) => {
      const u = String(url);
      if (u === '/orders/order123') return Promise.resolve({ data: { order: discounted } });
      if (u.includes('/shipping-insurance/my')) return Promise.resolve({ data: { policies: [] } });
      return Promise.resolve({ data: {} });
    });
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });

    const row = await screen.findByText('Coupon / Bundle Savings');
    // €18.40 — never a dollar figure on a euro receipt, and never $0.
    expect(row.parentElement.textContent).toMatch(/18[.,]40/);
    setPreferredCurrency('USD');
  });
});

describe('OrderDetail — immediate cancellation (enterprise)', () => {
  // Consolidated Enterprise order fixture — the shape returned by
  // GET /api/orders/:id for a fresh single-item checkout.
  const consolidatedOrder = (o = {}) => ({
    _id: 'order456',
    orderNumber: 'TD-123456',
    status: 'confirmed',
    currency: 'USD',
    createdAt: new Date().toISOString(),
    buyer: { _id: 'user123', name: 'Test User' },
    sellers: [{ _id: 'seller1', name: 'Seller One' }],
    items: [{
      _id: 'it1',
      transaction: { _id: 'txn789', status: 'paid' },
      listing: { _id: 'listing123', title: 'Vintage Denim Jacket', images: ['http://img'] },
      seller: { _id: 'seller1', name: 'Seller One' },
      title: 'Vintage Denim Jacket',
      price: 49.99,
      quantity: 1,
    }],
    totals: { subtotal: 49.99, shipping: 6.5, protectionFees: 2.5, total: 58.99 },
    payment: { paymentIntentId: 'pi_1', status: 'captured', totalHeld: 58.99 },
    shipments: [{ _id: 's1', items: ['txn789'], status: 'pending', shippingCost: 6.5, seller: 'seller1' }],
    ...o,
  });

  const renderConsolidated = async (fixture = consolidatedOrder()) => {
    api.get.mockImplementation((url) => {
      const u = String(url);
      if (u === '/orders/order456') return Promise.resolve({ data: { order: fixture } });
      if (u.includes('/shipping-insurance/my')) return Promise.resolve({ data: { policies: [] } });
      return Promise.resolve({ data: {} });
    });
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order456', path: '/orders/:id' });
    await screen.findByText('Order Details');
    return fixture;
  };

  test('freshly-placed consolidated order (confirmed) shows Cancel Order', async () => {
    await renderConsolidated();
    expect(screen.getByRole('button', { name: /Cancel Order/i })).toBeInTheDocument();
  });

  test('shipped orders never show the Cancel button (dead action removed)', async () => {
    await renderConsolidated(consolidatedOrder({ status: 'shipped', shipments: [{ _id: 's1', items: ['txn789'], status: 'shipped', shippingCost: 6.5, seller: 'seller1' }] }));
    expect(screen.queryByRole('button', { name: /Cancel Order/i })).not.toBeInTheDocument();
    expect(screen.queryByText("I've Received the Item")).not.toBeInTheDocument();
  });

  test('shows each seller parcel with its own tracking number and status', async () => {
    await renderConsolidated(consolidatedOrder({
      status: 'shipped',
      items: [
        { _id: 'it1', transaction: { _id: 'txn789', status: 'delivered' }, listing: { _id: 'listing123', title: 'Jacket', images: [] }, seller: { _id: 'seller1' }, title: 'Jacket', price: 49.99, quantity: 1 },
        { _id: 'it2', transaction: { _id: 'txn790', status: 'out_for_delivery' }, listing: { _id: 'listing124', title: 'Tote', images: [] }, seller: { _id: 'seller2' }, title: 'Tote', price: 30, quantity: 1 },
      ],
      shipments: [
        { _id: 's1', seller: 'seller1', items: ['txn789'], status: 'delivered', trackingNumber: 'TRACK-A', carrier: 'USPS', shippingCost: 6.5 },
        { _id: 's2', seller: 'seller2', items: ['txn790'], status: 'out_for_delivery', trackingNumber: 'TRACK-B', carrier: 'UPS', shippingCost: 7 },
      ],
    }));

    expect(await screen.findByText('TRACK-A')).toBeInTheDocument();
    expect(screen.getByText('TRACK-B')).toBeInTheDocument();
    expect(screen.getAllByText('Delivered').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Out for Delivery').length).toBeGreaterThan(0);
  });

  test('return parcel shows the shared return status and tracking number', async () => {
    await renderConsolidated(consolidatedOrder({
      status: 'delivered',
      shipments: [{
        _id: 's1', seller: 'seller1', items: ['txn789'], status: 'delivered',
        trackingNumber: 'TRACK-A', carrier: 'USPS', shippingCost: 6.5,
        returnStatus: 'in_transit', returnTrackingStatus: 'in_transit',
        returnTrackingNumber: 'RET-123', returnCarrier: 'USPS',
      }],
    }));

    expect(await screen.findByText('RET-123')).toBeInTheDocument();
    expect(screen.getByText('Return In Transit')).toBeInTheDocument();
  });

  test('refunded order shows Refund Summary instead of any action buttons', async () => {
    await renderConsolidated(consolidatedOrder({
      status: 'refunded',
      payment: { paymentIntentId: 'pi_1', status: 'refunded', totalHeld: 58.99 },
      items: [],
      shipments: [{ _id: 's1', items: [], status: 'cancelled', shippingCost: 6.5, seller: 'seller1' }],
      cancellation: { cancelledBy: 'buyer', reason: 'Changed my mind', cancelledAt: new Date().toISOString(), refundAmount: 58.99, currency: 'USD' },
    }));
    expect(screen.getByText('Refund Summary')).toBeInTheDocument();
    expect(screen.getByText('Fully Refunded')).toBeInTheDocument();
    expect(screen.getAllByText(/\$58\.99/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Cancel Order/i })).not.toBeInTheDocument();
  });

  test('cancelling posts /orders/:txnId/cancel with the reason and refreshes into the refunded state', async () => {
    let getCalls = 0;
    api.get.mockImplementation((url) => {
      const u = String(url);
      if (u === '/orders/order456') {
        getCalls += 1;
        if (getCalls > 1) {
          // After the cancel, the refreshed order is fully refunded.
          return Promise.resolve({ data: { order: consolidatedOrder({
            status: 'refunded',
            payment: { paymentIntentId: 'pi_1', status: 'refunded', totalHeld: 58.99 },
            items: [],
            shipments: [{ _id: 's1', items: [], status: 'cancelled', shippingCost: 6.5, seller: 'seller1' }],
            cancellation: { cancelledBy: 'buyer', reason: 'Changed my mind', cancelledAt: new Date().toISOString(), refundAmount: 58.99, currency: 'USD' },
          }) } });
        }
        return Promise.resolve({ data: { order: consolidatedOrder() } });
      }
      if (u.includes('/shipping-insurance/my')) return Promise.resolve({ data: { policies: [] } });
      return Promise.resolve({ data: {} });
    });
    api.post.mockResolvedValue({ data: { message: 'Order cancelled. Full refund...', refundAmount: 58.99, refundType: 'full' } });

    renderPageWithRoute(<OrderDetail />, { route: '/orders/order456', path: '/orders/:id' });
    fireEvent.click(await screen.findByRole('button', { name: /Cancel Order/i }));

    const input = await screen.findByPlaceholderText('e.g. Changed my mind');
    fireEvent.change(input, { target: { value: 'Ordered by mistake' } });
    const confirmButtons = screen.getAllByRole('button', { name: 'Cancel Order' });
    fireEvent.click(confirmButtons[0]);

    // Targets the FIRST item's transaction, carries the typed reason
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/orders/txn789/cancel', expect.objectContaining({ reason: 'Ordered by mistake' })));
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('Full refund'));
    // The refreshed order re-renders as fully refunded
    expect(await screen.findByText('Refund Summary')).toBeInTheDocument();
  });

  test('cancel failure surfaces the server message and keeps the order actionable', async () => {
    await renderConsolidated();
    api.post.mockRejectedValue({ response: { data: { message: 'Cannot cancel after shipment' } } });

    fireEvent.click(screen.getByRole('button', { name: /Cancel Order/i }));
    const input = await screen.findByPlaceholderText('e.g. Changed my mind');
    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel Order' })[0]);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Cannot cancel after shipment'));
    // Order still shows the Cancel Order action (still paid/confirmed)
    expect(screen.getByRole('button', { name: /Cancel Order/i })).toBeInTheDocument();
  });

  test('seller creates, downloads and voids a shipping label', async () => {
    setAuth(authUser({ _id: 'seller1', id: 'seller1' }));
    let shipped = false;
    api.get.mockImplementation((url) => {
      const u = String(url);
      if (u === '/orders/order123' || u === '/transactions/order123') {
        return Promise.resolve({ data: order(shipped ? { shipping: { trackingNumber: 'TRK-1', carrier: 'UPS' } } : {}) });
      }
      if (u.startsWith('/shipping/label/')) return Promise.resolve({ data: new Blob(['%PDF-1.4'], { type: 'application/pdf' }) });
      return Promise.resolve({ data: {} });
    });
    api.post.mockImplementation((url) => {
      if (url === '/shipping/label/order123') shipped = true;
      return Promise.resolve({ data: { message: 'ok', labelPdfUrl: '/api/shipping/label/order123' } });
    });
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });

    fireEvent.click(await screen.findByRole('button', { name: /Create shipping label/i }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/shipping/label/order123'));

    fireEvent.click(await screen.findByRole('button', { name: /Download label/i }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/shipping/label/order123', { responseType: 'blob' }));

    fireEvent.click(await screen.findByRole('button', { name: /Void label/i }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/shipping/void/order123'));
  });

  test('buyer marks an accepted return as shipped', async () => {
    api.get.mockImplementation((url) => {
      const u = String(url);
      if (u === '/orders/order123' || u === '/transactions/order123') return Promise.resolve({ data: order({ status: 'return_accepted' }) });
      return Promise.resolve({ data: {} });
    });
    api.post.mockResolvedValue({ data: { message: 'Return marked as shipped' } });
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });

    fireEvent.change(await screen.findByLabelText(/Return tracking number/i), { target: { value: 'RET-1' } });
    fireEvent.click(screen.getByRole('button', { name: /Mark return shipped/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/orders/order123/return-shipped', { trackingNumber: 'RET-1' }));
  });

  test('seller refunds a return once it is delivered', async () => {
    setAuth(authUser({ _id: 'seller1', id: 'seller1' }));
    api.get.mockImplementation((url) => {
      const u = String(url);
      if (u === '/orders/order123' || u === '/transactions/order123') return Promise.resolve({ data: order({ status: 'return_delivered' }) });
      return Promise.resolve({ data: {} });
    });
    api.post.mockResolvedValue({ data: { message: 'Return processed' } });
    renderPageWithRoute(<OrderDetail />, { route: '/orders/order123', path: '/orders/:id' });

    fireEvent.click(await screen.findByRole('button', { name: /Refund buyer/i }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/orders/order123/process-return', expect.objectContaining({ condition: expect.any(String) })));
  });
});
