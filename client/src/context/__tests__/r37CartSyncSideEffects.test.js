/**
 * R37.15 — syncCartFromServer performed side effects (setSynced and one
 * POST /cart/items per local-only line) INSIDE a setCart(prev => ...) updater.
 * index.js renders under React.StrictMode, which double-invokes updaters in
 * development, so every local line was posted twice (and a discarded
 * concurrent render could re-fire them in production).
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, waitFor } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../AuthContext', () => ({
  __esModule: true,
  useAuth: () => ({ user: { _id: 'buyer1', name: 'Buyer' } }),
}));

import api from '../../services/api';
import { CartProvider } from '../CartContext';

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
});

test('R37.15 a local-only cart line is pushed to the server exactly once under StrictMode', async () => {
  localStorage.setItem('cart', JSON.stringify([{
    listingId: 'listing-local-1',
    title: 'Local item',
    price: 25,
    currency: 'USD',
    quantity: 1,
    available: 5,
  }]));
  api.get.mockResolvedValue({ data: { cart: { items: [] } } });
  api.post.mockResolvedValue({ data: {} });

  render(
    <React.StrictMode>
      <CartProvider>
        <div data-testid="cart-host" />
      </CartProvider>
    </React.StrictMode>,
  );

  await waitFor(() => expect(api.post).toHaveBeenCalled());
  // Give any duplicate updater invocation a chance to land.
  await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
  expect(api.post).toHaveBeenCalledWith('/cart/items', {
    listingId: 'listing-local-1',
    quantity: 1,
  });
});
