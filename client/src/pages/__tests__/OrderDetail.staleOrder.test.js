import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, act, waitFor } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({
  useAuth: () => globalThis.__tdAuth,
}));
jest.mock('../../context/ConfirmContext', () => ({
  useConfirm: () => jest.fn(),
}));
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useParams: () => ({ id: globalThis.__tdOrderId }),
  useNavigate: () => globalThis.__tdNavigate,
  Link: ({ children }) => children,
}));

import api from '../../services/api';
import { setAuth } from '../../test-utils';
import OrderDetail from '../OrderDetail';

const orderPayload = (id, title) => ({
  data: {
    _id: id,
    status: 'shipped',
    buyer: 'buyer-1',
    seller: 'seller-1',
    itemPrice: 50,
    currency: 'USD',
    listing: { _id: `listing-${id}`, title, images: ['https://example.com/a.jpg'] },
    paymentBreakdown: {
      subtotal: 50, shippingCost: 0, buyerProtectionFee: 0, discounts: 0, totalPaid: 50,
    },
    shippingAddress: { fullName: 'Buyer', street1: '1 St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' },
    shipping: {},
    createdAt: new Date().toISOString(),
  },
});

describe('OrderDetail page when the order changes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setAuth({ _id: 'buyer-1', id: 'buyer-1', name: 'Buyer' });
    globalThis.__tdNavigate = jest.fn();
  });

  test("a slow load of the previous order cannot become the order on screen", async () => {
    let resolveFirst;
    const firstLoad = new Promise((resolve) => { resolveFirst = resolve; });

    globalThis.__tdOrderId = 'order-a';
    api.get.mockImplementation((url) => {
      if (url === '/shipping-insurance/my') return Promise.resolve({ data: { policies: [] } });
      if (url === '/orders/order-a') return firstLoad;
      if (url === '/orders/order-b') return Promise.resolve(orderPayload('order-b', 'Order B jacket'));
      return Promise.resolve({ data: {} });
    });

    const { rerender } = render(<OrderDetail />);

    globalThis.__tdOrderId = 'order-b';
    await act(async () => { rerender(<OrderDetail />); });

    expect(await screen.findByText('Order B jacket')).toBeInTheDocument();

    await act(async () => {
      resolveFirst(orderPayload('order-a', 'Order A jacket'));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByText('Order A jacket')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Order B jacket')).toBeInTheDocument();
  });
});
