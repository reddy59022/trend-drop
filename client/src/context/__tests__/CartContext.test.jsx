import '@testing-library/jest-dom';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../AuthContext', () => ({ __esModule: true, useAuth: () => ({ user: { _id: 'buyer1' } }) }));

import api from '../../services/api';
import { CartProvider, useCart } from '../CartContext';

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
});

const OfferProbe = () => {
  const { cart, addToCart } = useCart();
  const item = cart[0];
  return (
    <>
      <button onClick={() => addToCart({
        listingId: 'listing1',
        title: 'Offer item',
        price: 40,
        negotiatedPrice: 40,
        offerId: 'offer1',
        currency: 'USD',
        quantity: 1,
        available: 1,
      })}>buy at offer</button>
      <output data-testid="price">{item?.price ?? ''}</output>
      <output data-testid="negotiated">{item?.negotiatedPrice ?? ''}</output>
      <output data-testid="offer">{item?.offerId ?? ''}</output>
    </>
  );
};

test('sends the canonical resulting quantity when adding to an existing server cart item', async () => {
  localStorage.setItem('cart', JSON.stringify([{
    listingId: 'listing1', title: 'Existing item', price: 40, quantity: 1, available: 10,
  }]));
  let cartReads = 0;
  api.get.mockImplementation(async () => {
    cartReads += 1;
    // Read 1 is the mount sync; read 2 is the re-pull after addToCart's single
    // POST (a double-invoked updater used to add a third read) and is the one
    // that must already show the canonical server quantity.
    if (cartReads <= 1) return { data: { cart: { items: [] } } };
    return { data: { cart: { items: [{
      listing: { _id: 'listing1', title: 'Existing item', price: 40, images: [], available: true, quantity: 10, seller: 'seller1' },
      quantity: 3,
    }] } } };
  });
  api.post.mockResolvedValue({ data: {} });

  const ExistingProbe = () => {
    const { cart, addToCart } = useCart();
    return <>
      <button onClick={() => addToCart({ listingId: 'listing1', title: 'Existing item', price: 40, quantity: 2, available: 10 })}>add two</button>
      <output data-testid="resulting-quantity">{cart[0]?.quantity ?? ''}</output>
    </>;
  };

  render(<CartProvider><ExistingProbe /></CartProvider>);
  await waitFor(() => expect(screen.getByTestId('resulting-quantity')).toHaveTextContent('1'));
  fireEvent.click(screen.getByRole('button', { name: 'add two' }));

  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/cart/items', {
    listingId: 'listing1', quantity: 3,
  }));
  await waitFor(() => expect(screen.getByTestId('resulting-quantity')).toHaveTextContent('3'));
});

test('preserves accepted offer price when the server cart syncs after add', async () => {
  let cartReads = 0;
  api.get.mockImplementation(async () => {
    cartReads += 1;
    return cartReads <= 2
      ? { data: { cart: { items: [] } } }
      : { data: { cart: { items: [{
        listing: {
          _id: 'listing1',
          title: 'Offer item',
          price: 100,
          images: [],
          available: true,
          quantity: 1,
          seller: 'seller1',
        },
        quantity: 1,
      }] } } };
  });
  api.post.mockResolvedValue({ data: {} });

  render(<CartProvider><OfferProbe /></CartProvider>);
  await waitFor(() => expect(api.get).toHaveBeenCalledWith('/cart'));
  fireEvent.click(screen.getByRole('button', { name: /buy at offer/i }));

  await waitFor(() => {
    expect(screen.getByTestId('price')).toHaveTextContent('40');
    expect(screen.getByTestId('negotiated')).toHaveTextContent('40');
    expect(screen.getByTestId('offer')).toHaveTextContent('offer1');
  });
});

test('rehydrates a server cart line with numeric stock so its quantity can grow', async () => {
  // The API returns `available` as a boolean flag and `quantity` as the stock.
  // Storing the flag as the stock made the cart page compare `1 < true`, so the
  // plus button refused to increment and announced "Only true available".
  api.get.mockResolvedValue({ data: { cart: { items: [{
    listing: { _id: 'listing1', title: 'Clog', price: 40, images: [], available: true, sold: false, quantity: 7, seller: 'seller1' },
    quantity: 1,
  }] } } });
  api.post.mockResolvedValue({ data: {} });

  const Probe = () => {
    const { cart, addToCart } = useCart();
    return <>
      <button onClick={() => addToCart({ listingId: 'listing1', title: 'Clog', price: 40, quantity: 1, available: 7 })}>add one</button>
      <output data-testid="stock">{String(cart[0]?.available)}</output>
    </>;
  };

  render(<CartProvider><Probe /></CartProvider>);
  await waitFor(() => expect(screen.getByTestId('stock')).toHaveTextContent('7'));

  fireEvent.click(screen.getByRole('button', { name: 'add one' }));
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/cart/items', {
    listingId: 'listing1', quantity: 2,
  }));
});

test('carries the seller shop name so the bag groups packages by shop', async () => {
  api.get.mockResolvedValue({ data: { cart: { items: [{
    listing: {
      _id: 'listing1',
      title: 'Clog',
      price: 40,
      images: [],
      available: true,
      sold: false,
      quantity: 3,
      seller: { _id: 'seller1', name: 'Maya Chen', closetName: "Maya's Closet" },
    },
    quantity: 1,
  }] } } });

  const Probe = () => {
    const { cart } = useCart();
    return <>
      <output data-testid="seller">{cart[0]?.sellerName || ''}</output>
      <output data-testid="seller-id">{cart[0]?.sellerId || ''}</output>
    </>;
  };

  render(<CartProvider><Probe /></CartProvider>);

  await waitFor(() => expect(screen.getByTestId('seller')).toHaveTextContent("Maya's Closet"));
  expect(screen.getByTestId('seller-id')).toHaveTextContent('seller1');
});

test('drops a stored cart item the server rejects as unavailable (400)', async () => {
  localStorage.setItem('cart', JSON.stringify([{
    listingId: 'stale-listing', title: 'Sold Out Dress', price: 80, quantity: 1, available: 1,
  }]));
  api.get.mockImplementation(async () => ({ data: { cart: { items: [] } } }));
  api.post.mockRejectedValue({
    response: { status: 400, data: { message: 'Item is no longer available' } },
  });

  const Probe = () => {
    const { cart } = useCart();
    return <output data-testid="count">{cart.length}</output>;
  };

  render(<CartProvider><Probe /></CartProvider>);

  await waitFor(() => expect(api.post).toHaveBeenCalled());
  await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('0'));
});

test('drops a stored cart item whose listing was deleted instead of re-posting it forever', async () => {
  localStorage.setItem('cart', JSON.stringify([{
    listingId: 'deleted-listing', title: 'Leather Tote Bag', price: 110, quantity: 1, available: true,
  }]));
  api.get.mockImplementation(async () => ({ data: { cart: { items: [] } } }));
  api.post.mockRejectedValue({
    response: { status: 404, data: { message: 'Listing not found' } },
  });

  const Probe = () => {
    const { cart } = useCart();
    return <output data-testid="count">{cart.length}</output>;
  };

  render(<CartProvider><Probe /></CartProvider>);

  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/cart/items', {
    listingId: 'deleted-listing', quantity: 1,
  }));
  await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('0'));
  await waitFor(() => expect(JSON.parse(localStorage.getItem('cart'))).toEqual([]));
});

test('keeps a stored cart item when the sync fails for a transient reason', async () => {
  localStorage.setItem('cart', JSON.stringify([{
    listingId: 'listing1', title: 'Still for sale', price: 40, quantity: 1, available: true,
  }]));
  api.get.mockImplementation(async () => ({ data: { cart: { items: [] } } }));
  api.post.mockRejectedValue({ response: { status: 503, data: { message: 'Service unavailable' } } });

  const Probe = () => {
    const { cart } = useCart();
    return <output data-testid="count">{cart.length}</output>;
  };

  render(<CartProvider><Probe /></CartProvider>);

  await waitFor(() => expect(api.post).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.getByTestId('count')).toHaveTextContent('1');
});
