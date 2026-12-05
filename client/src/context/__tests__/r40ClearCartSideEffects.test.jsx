/**
 * R40.7 — clearCart fired its DELETEs INSIDE the setCart updater, so
 * React.StrictMode's double-invoked updater ran every removal request twice
 * (and a discarded concurrent render could re-fire them in production).
 */
import '@testing-library/jest-dom';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../AuthContext', () => ({
  __esModule: true,
  useAuth: () => ({ user: { _id: 'buyer1', name: 'Buyer' } }),
}));

import api from '../../services/api';
import { CartProvider, useCart } from '../CartContext';

function Probe() {
  const { cart, clearCart } = useCart();
  return (
    <div>
      <button onClick={clearCart}>clear</button>
      <output data-testid="cart-size">{cart.length}</output>
    </div>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
});

test('R40.7 clearing the cart deletes each server line exactly once', async () => {
  localStorage.setItem('cart', JSON.stringify([{
    listingId: 'listing-clear',
    title: 'Clear me',
    price: 20,
    currency: 'USD',
    quantity: 1,
    available: 5,
  }]));
  api.get.mockResolvedValue({ data: { cart: { items: [] } } });
  api.post.mockResolvedValue({ data: {} });
  api.delete.mockResolvedValue({ data: {} });

  render(
    <React.StrictMode>
      <CartProvider>
        <Probe />
      </CartProvider>
    </React.StrictMode>,
  );
  await waitFor(() => expect(screen.getByTestId('cart-size')).toHaveTextContent('1'));

  fireEvent.click(screen.getByRole('button', { name: 'clear' }));

  await waitFor(() => expect(api.delete).toHaveBeenCalled());
  await waitFor(() => expect(api.delete).toHaveBeenCalledTimes(1));
  expect(api.delete).toHaveBeenCalledWith('/cart/items/listing-clear');
  expect(screen.getByTestId('cart-size')).toHaveTextContent('0');
});
