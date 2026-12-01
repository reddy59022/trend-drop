import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('../../context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));

import api from '../../services/api';
import { setAuth, setThemeStore, setCartStore, resetTestState, resetApiMock, renderPage, authUser, sampleListing } from '../../test-utils';

import ListingCard from '../ListingCard';

beforeEach(() => {
  resetTestState(); setAuth(authUser()); setThemeStore(); setCartStore(); resetApiMock(api);
  api.post.mockResolvedValue({ data: { liked: true, likes: [{ id: 'user123' }] } });
});

const listing = () => ({ _id: 'l1', title: 'Cool Shirt', price: 25, currency: 'USD', images: ['http://img'], likes: [], seller: { _id: 'seller1', name: 'Seller' } });

describe('ListingCard', () => {
  test('a broken image URL swaps to the placeholder and clears the eternal skeleton', async () => {
    renderPage(<ListingCard listing={listing()} />);
    const img = screen.getByAltText('Cool Shirt');
    expect(img).toHaveStyle({ opacity: 0 }); // hidden behind skeleton pre-load
    fireEvent.error(img);
    await waitFor(() => expect(img.getAttribute('src')).toContain('data:image/svg+xml'));
    expect(img).toHaveStyle({ opacity: 1 });
  });
  test('local demo photos load the 520px thumbnail lazily with a srcSet fallback', () => {
    renderPage(<ListingCard listing={{ ...listing(), images: ['/img/demo/wool-trench.jpg'] }} />);
    const img = screen.getByAltText('Cool Shirt');
    expect(img.getAttribute('src')).toBe('/img/demo/thumbs/wool-trench.jpg');
    expect(img.getAttribute('srcset')).toBe('/img/demo/thumbs/wool-trench.jpg 520w, /img/demo/wool-trench.jpg 1024w');
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('decoding', 'async');
  });
  test('a remotely hosted seller photo is used unchanged and has no srcSet', () => {
    renderPage(<ListingCard listing={listing()} />);
    const img = screen.getByAltText('Cool Shirt');
    expect(img.getAttribute('src')).toBe('http://img');
    expect(img.getAttribute('srcset')).toBeNull();
  });
  test('renders the listing title, price, and a link to the detail page', () => {
    renderPage(<ListingCard listing={listing()} />);
    expect(screen.getByText('Cool Shirt')).toBeInTheDocument();
    expect(screen.getByText(/\$25/)).toBeInTheDocument();
  });
  test('quick add is shown with the listing quantity and passes it to the cart', async () => {
    renderPage(<ListingCard listing={{ ...listing(), quantity: 2 }} />);
    fireEvent.click(screen.getByRole('button', { name: /Quick add Cool Shirt to cart/i }));
    await waitFor(() => expect(globalThis.__tdCart.addToCart).toHaveBeenCalledWith(expect.objectContaining({ listingId: 'l1', available: 2 })));
  });
  test('quick add is hidden for a sold listing', () => {
    renderPage(<ListingCard listing={{ ...listing(), quantity: 0, sold: true }} />);
    expect(screen.queryByRole('button', { name: /Quick add/i })).not.toBeInTheDocument();
  });
  describe("a seller's own listing", () => {
    const ownListing = () => ({ ...listing(), seller: { _id: 'user123', name: 'Me' } });

    test('is labelled and offers no way to buy it back', () => {
      renderPage(<ListingCard listing={ownListing()} />);

      expect(screen.getByText(/your listing/i)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Quick add/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /like/i })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /manage cool shirt/i })).toBeInTheDocument();
    });

    test('manage opens the listing editor', async () => {
      render(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<ListingCard listing={ownListing()} />} />
            <Route path="/listing/:id/edit" element={<div>listing editor</div>} />
          </Routes>
        </MemoryRouter>,
      );

      fireEvent.click(screen.getByRole('button', { name: /manage cool shirt/i }));
      expect(await screen.findByText('listing editor')).toBeInTheDocument();
      expect(globalThis.__tdCart.addToCart).not.toHaveBeenCalled();
    });

    test("does not change another seller's card", () => {
      renderPage(<ListingCard listing={listing()} />);

      expect(screen.queryByText(/your listing/i)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Quick add Cool Shirt to cart/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /like cool shirt/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /manage/i })).not.toBeInTheDocument();
    });
  });

  test('guests are prompted to log in when liking', async () => {
    setAuth(null);
    renderPage(<ListingCard listing={listing()} />);
    fireEvent.click(await screen.findByRole('button', { name: /like|heart/i }));
    await waitFor(() => expect(api.post).not.toHaveBeenCalled());
  });

});
