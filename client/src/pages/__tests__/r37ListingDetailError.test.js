/**
 * R37.10 — ListingDetail treated EVERY load failure as "Listing not found"
 * and navigated home. A timeout, offline start or 500 destroyed the deep link
 * and told the buyer the item was deleted. Only 404/410 may do that.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  checkInWishlist: jest.fn(),
}));
jest.mock('../../context/AuthContext', () => ({
  __esModule: true,
  useAuth: () => ({ user: null, loading: false }),
}));
jest.mock('../../context/SocketContext', () => ({
  __esModule: true,
  useSocket: () => ({ socket: null }),
}));
jest.mock('../../context/CartContext', () => ({
  __esModule: true,
  useCart: () => ({ addToCart: jest.fn() }),
}));
// The successful-retry test renders the real page; the comment section pulls in
// the confirm dialog provider, which is irrelevant to this failure path.
jest.mock('../../components/CommentSection', () => () => <div data-testid="comments" />);

import api from '../../services/api';
import ListingDetail from '../ListingDetail';

beforeEach(() => {
  jest.clearAllMocks();
  api.post.mockResolvedValue({ data: {} });
  api.put.mockResolvedValue({ data: {} });
  api.delete.mockResolvedValue({ data: {} });
});

const renderPage = () => render(
  <MemoryRouter initialEntries={['/listing/listing-500']}>
    <Routes>
      <Route path="/listing/:id" element={<ListingDetail />} />
      <Route path="/" element={<div data-testid="home">home</div>} />
    </Routes>
  </MemoryRouter>,
);

test('R37.10 a server error offers a retry instead of claiming the listing is gone', async () => {
  api.get.mockRejectedValue({ response: { status: 500, data: { message: 'Server exploded' } } });

  renderPage();

  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/could not load this listing/i));
  expect(screen.getByRole('alert')).toHaveTextContent('Server exploded');
  expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  // The deep link must survive a transient failure.
  expect(screen.queryByTestId('home')).not.toBeInTheDocument();
  expect(api.get).toHaveBeenCalledWith('/listings/listing-500');
});

test('R37.11 retrying refetches the listing', async () => {
  api.get.mockRejectedValueOnce({ response: { status: 503 } });
  api.get.mockResolvedValue({
    data: { listing: { _id: 'listing-500', title: 'Recovered item', price: 10, currency: 'USD', images: [] }, similar: [] },
  });

  renderPage();
  await waitFor(() => expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument());

  screen.getByRole('button', { name: /try again/i }).click();
  await waitFor(() => expect(api.get.mock.calls.filter(([url]) => url === '/listings/listing-500').length).toBeGreaterThan(1));
});
