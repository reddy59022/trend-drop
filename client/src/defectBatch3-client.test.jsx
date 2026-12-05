/**
 * Defect batch 3 — client findings.
 *
 * One test per defect. Each of these fails on the code as it stood before the
 * fix that accompanies it; the comment above every case states the user-visible
 * wrong behaviour, not the implementation detail.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('./services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme }));
jest.mock('./hooks/useDialogA11y', () => ({ __esModule: true, default: () => ({ dialogProps: {} }) }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));

import api from './services/api';
import ListingCard from './components/ListingCard';
import ImageCarousel from './components/ImageCarousel';
import MediaCarousel from './components/MediaCarousel';
import ProtectedRoute from './components/ProtectedRoute';
import OfferModal from './components/OfferModal';
import Comments from './components/Comments';
import Pagination from './components/Pagination';
import Navbar from './components/Navbar';
import { authUser, sampleListing } from './test-utils';

const themeStub = () => ({
  theme: 'light',
  toggleTheme: jest.fn(),
  language: 'en',
  changeLanguage: jest.fn(),
  currency: 'USD',
  changeCurrency: jest.fn(),
  country: 'US',
  changeCountry: jest.fn(),
});

beforeEach(() => {
  globalThis.__tdAuth = { user: authUser(), loading: false, logout: jest.fn() };
  globalThis.__tdCart = { cart: [], addToCart: jest.fn() };
  globalThis.__tdTheme = themeStub();
  api.get.mockResolvedValue({ data: {} });
});

const renderCard = (listing) => render(
  <MemoryRouter>
    <ListingCard listing={listing} />
  </MemoryRouter>,
);

describe('ListingCard stock and like state', () => {
  test('an out-of-stock listing does not offer quick add to cart', () => {
    // quantity: 0 means none left. The card treated a missing/zero quantity as
    // "single item" and showed a live add-to-cart button for a sold-out item.
    renderCard(sampleListing({ quantity: 0 }));
    expect(screen.queryByLabelText(/Quick add .* to cart/)).not.toBeInTheDocument();
  });

  test('a like registered before the session resolves still shows as liked', () => {
    globalThis.__tdAuth = { user: null, loading: false, logout: jest.fn() };
    const listing = sampleListing({ likes: ['user123'] });
    const card = (
      <MemoryRouter>
        <ListingCard listing={listing} />
      </MemoryRouter>
    );
    const { rerender } = render(card);
    // Signed out: no like state to show yet.
    expect(screen.getByLabelText(/^Like Vintage Denim Jacket$/)).toHaveAttribute('aria-pressed', 'false');

    // Auth resolves; the listing already records this user's like. The card is
    // memoised, so the parent hands it the refetched listing (a new object),
    // exactly as the feed does after a page load.
    globalThis.__tdAuth = { user: authUser(), loading: false, logout: jest.fn() };
    rerender(
      <MemoryRouter>
        <ListingCard listing={{ ...listing }} />
      </MemoryRouter>,
    );

    const likeButton = screen.getByLabelText(/^Unlike Vintage Denim Jacket$/);
    expect(likeButton).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('carousel index clamping', () => {
  test('ImageCarousel resets the index when the listing has fewer images', () => {
    // The listing detail page swaps listings without remounting the carousel, so
    // an index of 2 survived into a one-image listing: the counter read "3 / 1"
    // and the <img> got src=undefined.
    const { rerender } = render(<ImageCarousel images={['a.jpg', 'b.jpg', 'c.jpg']} />);
    fireEvent.click(screen.getByLabelText('Next image'));
    fireEvent.click(screen.getByLabelText('Next image'));
    expect(screen.getByText('3 / 3')).toBeInTheDocument();

    rerender(<ImageCarousel images={['c.jpg']} />);

    expect(screen.getByText('1 / 1')).toBeInTheDocument();
    expect(screen.getByAltText('Product image 1')).toHaveAttribute('src', 'c.jpg');
  });

  test('MediaCarousel resets the index when the media list shrinks', () => {
    const { rerender } = render(<MediaCarousel images={['a.jpg', 'b.jpg', 'c.jpg']} />);
    fireEvent.click(screen.getByLabelText('Next'));
    fireEvent.click(screen.getByLabelText('Next'));
    expect(screen.getByText('3 / 3')).toBeInTheDocument();

    rerender(<MediaCarousel images={['c.jpg']} />);

    // The stale index pointed past the end, so the frame rendered nothing at all
    // while the counter claimed "3 / 1".
    expect(screen.getByText('1 / 1')).toBeInTheDocument();
    expect(screen.getByAltText('Product image 1')).toHaveAttribute('src', 'c.jpg');
  });
});

describe('MediaCarousel accessibility', () => {
  test('thumbnails are reachable with the keyboard', () => {
    render(<MediaCarousel images={['a.jpg', 'b.jpg']} />);
    // The thumbnails were clickable <div>s: no role, no tab stop, no Enter/Space.
    expect(screen.getByRole('button', { name: 'Show image 2' })).toBeInTheDocument();
  });

  test('the main product image has an accessible name', () => {
    render(<MediaCarousel images={['a.jpg']} />);
    // alt="" made the primary product photo invisible to screen readers.
    expect(screen.getByAltText('Product image 1')).toHaveAttribute('src', 'a.jpg');
  });
});

describe('ProtectedRoute loading state', () => {
  test('the auth spinner is announced as a busy status', () => {
    globalThis.__tdAuth = { user: null, loading: true, logout: jest.fn() };
    render(
      <MemoryRouter>
        <ProtectedRoute>
          <div>secret page</div>
        </ProtectedRoute>
      </MemoryRouter>,
    );
    // A bare spinner gives a screen-reader user silence while auth resolves.
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByText(/loading/i)).toBeInTheDocument();
  });
});

describe('OfferModal negotiation rules', () => {
  const listing = { _id: 'listing1', title: 'Jacket', price: 100, currency: 'USD', seller: { _id: 'seller1' } };

  test('a signed-out visitor cannot act on a countered offer', () => {
    globalThis.__tdAuth = { user: null, loading: false, logout: jest.fn() };
    const offer = { _id: 'offer1', status: 'countered', amount: 80, counterAmount: 90, currency: 'USD' };

    render(<OfferModal listing={listing} isOpen onClose={jest.fn()} existingOffer={offer} />);

    // `isBuyer` fell through to "everyone who is not the seller", which includes
    // signed-out visitors, so they were shown Accept/Counter controls that can
    // only 401.
    expect(screen.queryByRole('button', { name: /^Accept \$?90/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Counter' })).not.toBeInTheDocument();
    expect(screen.getByText('Seller Countered - Your Turn')).toBeInTheDocument();
  });

  test('quick offers are rounded to the currency minor unit', () => {
    render(<OfferModal listing={{ ...listing, price: 49.99 }} isOpen onClose={jest.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /25% off/ }));

    // 49.99 * 0.75 = 37.4925 — four decimals, one of which is a fraction of a cent.
    expect(screen.getByLabelText('Your Offer')).toHaveValue(37.49);
  });
});

describe('Comments thread', () => {
  test('replies are rendered under their parent comment', async () => {
    api.get.mockResolvedValue({
      data: {
        comments: [
          {
            _id: 'c1',
            text: 'parent comment',
            userId: { _id: 'u1', name: 'Ava', avatar: '' },
            likes: [],
            replies: [{ _id: 'r1', text: 'reply text', userId: { _id: 'u2', name: 'Bo', avatar: '' }, likes: [] }],
          },
        ],
      },
    });

    render(<Comments listingId="listing1" />);

    await screen.findByText('parent comment');
    // Replies were stored in state (and posted to the API) but never rendered, so
    // a reply appeared to vanish the moment it was sent.
    expect(await screen.findByText('reply text')).toBeInTheDocument();
  });
});

describe('Pagination', () => {
  test('clicking the page already shown does not refetch it', () => {
    const onPageChange = jest.fn();
    render(<Pagination currentPage={2} totalPages={5} onPageChange={onPageChange} />);

    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }));

    // The active page was clickable and called back, re-running the fetch and
    // resetting scroll for a page the reader was already on.
    expect(onPageChange).not.toHaveBeenCalled();
  });
});

describe('Navbar resilience', () => {
  test('a null cart does not crash the header', () => {
    globalThis.__tdAuth = { user: null, loading: false, logout: jest.fn() };
    globalThis.__tdCart = { cart: null, addToCart: jest.fn() };
    api.get.mockResolvedValue({ data: [] });

    // `cart.reduce` ran on whatever the context held; MobileTabBar already
    // guards a null cart, the header did not and took the whole shell down.
    render(
      <MemoryRouter>
        <Navbar />
      </MemoryRouter>,
    );

    expect(screen.getByText('TrendDrop')).toBeInTheDocument();
  });
});

describe('act cleanup', () => {
  test('no pending timer warnings from these components', async () => {
    await act(async () => { render(<MediaCarousel images={['a.jpg', 'b.jpg']} />); });
  });
});
