/**
 * R40.4 — addToCart performed its network side effect INSIDE a
 * setCart(prev => ...) updater. index.js renders under React.StrictMode, which
 * double-invokes updaters in development, so every add posted the same
 * quantity twice (and a discarded concurrent render could re-fire it in
 * production).
 */
import '@testing-library/jest-dom';
import React from 'react';
import { act, render, waitFor } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../AuthContext', () => ({
  __esModule: true,
  useAuth: () => ({ user: { _id: 'buyer1', name: 'Buyer' } }),
}));

import api from '../../services/api';
import { CartProvider, useCart } from '../CartContext';

let cartApi;
function Probe() {
  cartApi = useCart();
  return <div data-testid="cart-host" />;
}

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
});

test('R40.4 adding an item posts the server quantity exactly once', async () => {
  api.get.mockResolvedValue({ data: { cart: { items: [] } } });
  api.post.mockResolvedValue({ data: {} });

  render(
    <React.StrictMode>
      <CartProvider>
        <Probe />
      </CartProvider>
    </React.StrictMode>,
  );
  await waitFor(() => expect(cartApi).toBeTruthy());

  act(() => {
    cartApi.addToCart({
      listingId: 'listing-r40',
      title: 'R40 item',
      price: 10,
      currency: 'USD',
      quantity: 1,
      available: 5,
    });
  });

  await waitFor(() => expect(api.post).toHaveBeenCalled());
  await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
  expect(api.post).toHaveBeenCalledWith('/cart/items', { listingId: 'listing-r40', quantity: 1 });
});
