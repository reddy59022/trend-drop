/**
 * Defect batch 11 — shopping surfaces (pages + their components).
 *
 * Every test below was written first and failed against the code as it stood;
 * the fix that makes each one pass is in the file named in its comment.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('./services/api');
jest.mock('./context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('./context/ThemeContext', () => ({ __esModule: true, useTheme: () => globalThis.__tdTheme, ThemeProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/CartContext', () => ({ __esModule: true, useCart: () => globalThis.__tdCart, CartProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm, ConfirmProvider: ({ children }) => <>{children}</> }));
jest.mock('./context/SocketContext', () => ({ __esModule: true, useSocket: () => globalThis.__tdSocket || { socket: null, connected: false }, SocketProvider: ({ children }) => <>{children}</> }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));
jest.mock('@stripe/stripe-js', () => ({ __esModule: true, loadStripe: jest.fn(() => Promise.resolve({})) }));
jest.mock('@stripe/react-stripe-js', () => ({ __esModule: true, Elements: ({ children }) => <div>{children}</div> }));
jest.mock('socket.io-client', () => {
  const mkSocket = () => ({ on: jest.fn(), emit: jest.fn(), off: jest.fn(), disconnect: jest.fn() });
  const ioMock = (...args) => mkSocket();
  return { __esModule: true, io: ioMock, default: ioMock, connect: ioMock };
});
jest.mock('./services/native', () => ({
  __esModule: true,
  shareItem: jest.fn(async () => true),
  copyText: jest.fn(async () => true),
  hapticTap: jest.fn(),
  isNative: () => false,
  getSocketBaseURL: () => 'http://localhost:5000',
}));

import api, {
  getWishlist,
  removeFromWishlist,
  getSearchBrands,
  getSearchColors,
  getSearchSizes,
} from './services/api';
import {
  setAuth,
  setThemeStore,
  setCartStore,
  setConfirm,
  resetTestState,
  resetApiMock,
  renderPage,
  renderPageWithRoute,
  authUser,
  sampleListing,
} from './test-utils';

import Search from './pages/Search';
import Wishlist from './pages/Wishlist';
import Offers from './pages/Offers';
import RecentlyViewed from './pages/RecentlyViewed';
import ListingDetail from './pages/ListingDetail';
import ListingCard from './components/ListingCard';
import OfferModal from './components/OfferModal';
import CounterOfferModal from './components/CounterOfferModal';

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

const detailListing = (overrides = {}) => ({
  _id: 'listing123',
  title: 'Vintage Denim Jacket',
  price: 49.99,
  currency: 'USD',
  condition: 'Good',
  brand: "Levi's",
  size: 'M',
  category: 'Women',
  images: ['https://example.com/img.jpg'],
  likes: [],
  seller: { _id: 'seller1', name: 'Seller One', avatar: '', verified: true },
  quantity: 5,
  available: true,
  sold: false,
  ...overrides,
});

const offerFixture = (overrides = {}) => ({
  _id: 'offer1',
  status: 'pending',
  amount: 40,
  currency: 'USD',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  listing: { _id: 'listing123', title: 'Linen Coat', images: [] },
  buyer: { _id: 'buyer1', name: 'Buyer' },
  seller: { _id: 'seller1', name: 'Seller' },
  ...overrides,
});

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
  api.get.mockResolvedValue({ data: [] });
  api.post.mockResolvedValue({ data: {} });
  api.patch.mockResolvedValue({ data: {} });
  api.delete.mockResolvedValue({ data: {} });
});

describe('B11S1 a seller counter sends the message that was typed', () => {
  test('the seller note reaches PATCH /offers/:id/counter', async () => {
    // Defect (CounterOfferModal): the seller branch built
    // `{ counterAmount }` only, so the textarea the seller filled in was
    // dropped on the floor while the buyer branch sent its message.
    render(
      <CounterOfferModal
        isOpen
        type="received"
        offer={{ _id: 'o1', amount: 60, status: 'countered', currency: 'USD', listing: 'listing123' }}
        onClose={jest.fn()}
      />,
    );

    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '75' } });
    fireEvent.change(screen.getByLabelText('Message (Optional)'), { target: { value: 'Can you meet at 75?' } });
    fireEvent.click(screen.getByRole('button', { name: /^Send Counter$/i }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch).toHaveBeenCalledWith(
      '/offers/o1/counter',
      expect.objectContaining({ counterAmount: 75, message: 'Can you meet at 75?' }),
    );
  });
});

describe('B11S2 opening the offer dialog for a new listing drops the old offer', () => {
  test('a listing with no offer of its own shows the make-offer form', async () => {
    // Defect (OfferModal): fetchBuyerOffer only called setOffer when the API
    // returned data, so listing A's pending negotiation stayed in state when
    // the buyer opened the dialog on listing B — complete with live
    // Accept/Counter buttons that PATCHed the wrong offer.
    const listingA = detailListing({ _id: 'listingA', title: 'Coat' });
    const listingB = detailListing({ _id: 'listingB', title: 'Boots' });

    api.get.mockImplementation((url) => {
      if (String(url) === '/offers/listing/listingA/buyer') {
        return Promise.resolve({ data: offerFixture({ _id: 'offerA', listing: { _id: 'listingA' } }) });
      }
      if (String(url) === '/offers/listing/listingB/buyer') return Promise.resolve({ data: null });
      return Promise.resolve({ data: null });
    });

    const { rerender } = render(<OfferModal listing={listingA} isOpen onClose={jest.fn()} />);
    expect(await screen.findByText('Offer Details')).toBeInTheDocument();

    rerender(<OfferModal listing={listingB} isOpen onClose={jest.fn()} />);

    expect(await screen.findByText('Make an Offer')).toBeInTheDocument();
    expect(screen.queryByText('Offer Details')).not.toBeInTheDocument();
  });
});

describe('B11S3 a malformed offers payload does not blank the page', () => {
  test('an object instead of a list shows the empty inbox', async () => {
    // Defect (Offers): both payloads were stored raw and then `.map`-ped, so a
    // legacy/error body `{}` threw during render.
    api.get.mockImplementation((url) => Promise.resolve({ data: url === '/offers/received' ? {} : {} }));

    renderPage(<Offers />);

    expect(await screen.findByText('No offers received')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Received \(0\)/i })).toBeInTheDocument();
  });
});

describe('B11S4 an offer with an unparsable expiry is not actionable forever', () => {
  test('a bad date reads as expired and offers no Accept action', async () => {
    // Defect (Offers): `new Date(offer.updatedAt)` produced NaN, so
    // `at > NaN` was always false. The card said "NaNm left" and kept Accept,
    // Counter and Decline live on an offer the server would reject.
    api.get.mockImplementation((url) => (
      url === '/offers/received'
        ? Promise.resolve({ data: [offerFixture({ updatedAt: 'not-a-date', createdAt: undefined, expiresAt: undefined })] })
        : Promise.resolve({ data: [] })
    ));

    renderPage(<Offers />);

    expect(await screen.findByText('Linen Coat')).toBeInTheDocument();
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Accept$/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Expired - send a new offer/i)).toBeInTheDocument();
  });
});

describe('B11S5 a colour filter in a deep link is applied', () => {
  test('/search?color=Red sends color=Red to the API', async () => {
    // Defect (Search): the initial filter state listed category, brand, size,
    // condition and prices but not `color`, so a shared colour link silently
    // showed every colour (and the chip never appeared).
    getSearchBrands.mockResolvedValue({ data: [] });
    getSearchColors.mockResolvedValue({ data: [] });
    getSearchSizes.mockResolvedValue({ data: [] });
    api.get.mockImplementation((url) => {
      if (String(url).includes('marketplace-stats')) return Promise.resolve({ data: { categories: [] } });
      if (String(url).includes('/listings?')) {
        return Promise.resolve({ data: { listings: [], pagination: { total: 0, totalPages: 0, currentPage: 1 } } });
      }
      return Promise.resolve({ data: [] });
    });

    renderPage(<Search />, { route: '/search?color=Red' });

    await waitFor(() => {
      const calls = api.get.mock.calls.map((c) => String(c[0]));
      expect(calls.some((u) => u.includes('/listings?') && /[?&]color=Red(&|$)/.test(u))).toBe(true);
    });
  });
});

describe('B11S6 a search page past the last one recovers', () => {
  test('page 9 of a two-page result set loads page 2', async () => {
    // Defect (Search): an out-of-range page rendered "No items found" with no
    // pager (the pager only renders alongside results), stranding the shopper
    // with no way back except editing the URL.
    getSearchBrands.mockResolvedValue({ data: [] });
    getSearchColors.mockResolvedValue({ data: [] });
    getSearchSizes.mockResolvedValue({ data: [] });
    api.get.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('marketplace-stats')) return Promise.resolve({ data: { categories: [] } });
      if (target.includes('/listings?')) {
        if (/[?&]page=9(&|$)/.test(target)) {
          return Promise.resolve({ data: { listings: [], pagination: { total: 40, totalPages: 2, currentPage: 9 } } });
        }
        if (/[?&]page=2(&|$)/.test(target)) {
          return Promise.resolve({
            data: { listings: [sampleListing({ _id: 'l2', title: 'Second Page Coat' })], pagination: { total: 40, totalPages: 2, currentPage: 2 } },
          });
        }
        return Promise.resolve({ data: { listings: [sampleListing()], pagination: { total: 40, totalPages: 2, currentPage: 1 } } });
      }
      return Promise.resolve({ data: [] });
    });

    renderPage(<Search />, { route: '/search?page=9' });

    expect(await screen.findByText('Second Page Coat')).toBeInTheDocument();
    expect(screen.queryByText('No items found')).not.toBeInTheDocument();
  });
});

describe('B11S14 a malformed search payload does not crash the results grid', () => {
  test('a listings field that is an object renders the empty state', async () => {
    // Defect (Search): `res.data.listings || res.data.docs || []` kept a
    // truthy object, so `listings.map` threw during render instead of showing
    // "No items found".
    getSearchBrands.mockResolvedValue({ data: [] });
    getSearchColors.mockResolvedValue({ data: [] });
    getSearchSizes.mockResolvedValue({ data: [] });
    api.get.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('marketplace-stats')) return Promise.resolve({ data: { totalListings: 10, categories: [] } });
      if (target.includes('/listings?')) {
        return Promise.resolve({ data: { listings: {}, pagination: { total: 0, totalPages: 0, currentPage: 1 } } });
      }
      return Promise.resolve({ data: [] });
    });

    renderPage(<Search />);

    expect(await screen.findByText('No items found')).toBeInTheDocument();
  });
});

describe('B11S7 a malformed recently-viewed payload does not crash the page', () => {
  test('items as an object renders the empty state', async () => {
    // Defect (RecentlyViewed): `res.data.items || []` kept a truthy object,
    // then `items.map` threw during render.
    api.get.mockResolvedValue({ data: { items: {} } });

    renderPage(<RecentlyViewed />);

    expect(await screen.findByText('No recently viewed items')).toBeInTheDocument();
  });
});

describe('B11S8 a legacy listing without a stock count can still be added to the bag', () => {
  test('an undefined quantity is one available item, not out of stock', async () => {
    // Defect (ListingDetail): `if (!listing.quantity || listing.quantity <= 0)`
    // treated a legacy listing (no `quantity` field, still for sale) as sold
    // out, while the listing card happily offered the same item.
    const legacy = detailListing({ quantity: undefined, available_quantity: 1, available: undefined });
    api.checkInWishlist.mockResolvedValue({ data: { inWishlist: false } });
    api.get.mockImplementation((url) => {
      if (String(url).startsWith('/listings/')) return Promise.resolve({ data: { listing: legacy, similar: [] } });
      if (String(url).startsWith('/comments/')) return Promise.resolve({ data: [] });
      if (String(url).startsWith('/pricehistory/')) return Promise.resolve({ data: [] });
      if (String(url).startsWith('/offers/sent')) return Promise.resolve({ data: [] });
      return Promise.resolve({ data: [] });
    });

    renderPageWithRoute(<ListingDetail />, { route: '/listing/listing123', path: '/listing/:id' });

    fireEvent.click(await screen.findByRole('button', { name: /Add to Bag/i }));

    await waitFor(() => expect(globalThis.__tdCart.addToCart).toHaveBeenCalledTimes(1));
    expect(globalThis.__tdCart.addToCart.mock.calls[0][0]).toEqual(
      expect.objectContaining({ listingId: 'listing123', quantity: 1 }),
    );
  });
});

describe('B11S9 a listing priced above its "original" price shows no negative discount', () => {
  test('no --25% badge is rendered', async () => {
    // Defect (ListingDetail): the badge was rendered whenever originalPrice was
    // truthy, so a re-priced item (original 40, now 50) printed "--25%".
    const repriced = detailListing({ price: 50, originalPrice: 40 });
    api.checkInWishlist.mockResolvedValue({ data: { inWishlist: false } });
    api.get.mockImplementation((url) => {
      if (String(url).startsWith('/listings/')) return Promise.resolve({ data: { listing: repriced, similar: [] } });
      if (String(url).startsWith('/comments/')) return Promise.resolve({ data: [] });
      if (String(url).startsWith('/pricehistory/')) return Promise.resolve({ data: [] });
      if (String(url).startsWith('/offers/sent')) return Promise.resolve({ data: [] });
      return Promise.resolve({ data: [] });
    });
    renderPageWithRoute(<ListingDetail />, { route: '/listing/listing123', path: '/listing/:id' });

    expect(await screen.findByText('Vintage Denim Jacket')).toBeInTheDocument();
    expect(screen.queryByText('--25%')).not.toBeInTheDocument();
    expect(screen.queryByText('-25%')).not.toBeInTheDocument();
  });
});

describe('B11S10 the similar-items "View All" link encodes the category', () => {
  test('a category containing & and a space is safely encoded', async () => {
    // Defect (ListingDetail): the link was built with raw interpolation, so
    // "Women's & Co" produced `?category=Women's & Co`: the & split the query
    // and the category filter arrived truncated.
    const category = "Women's & Co";
    const l = detailListing({ category });
    api.checkInWishlist.mockResolvedValue({ data: { inWishlist: false } });
    api.get.mockImplementation((url) => {
      if (String(url).startsWith('/listings/')) {
        return Promise.resolve({ data: { listing: l, similar: [sampleListing({ _id: 'sim1' })] } });
      }
      if (String(url).startsWith('/comments/')) return Promise.resolve({ data: [] });
      if (String(url).startsWith('/pricehistory/')) return Promise.resolve({ data: [] });
      if (String(url).startsWith('/offers/sent')) return Promise.resolve({ data: [] });
      return Promise.resolve({ data: [] });
    });
    renderPageWithRoute(<ListingDetail />, { route: '/listing/listing123', path: '/listing/:id' });

    const link = await screen.findByRole('link', { name: /View All/i });
    expect(link.getAttribute('href')).toBe(`/search?category=${encodeURIComponent(category)}`);
    expect(link.getAttribute('href')).not.toContain(' & ');
  });
});

describe('B11S11 double-tapping the wishlist heart removes the item once', () => {
  test('the second tap is ignored while the first remove is in flight', async () => {
    // Defect (Wishlist): handleRemove had no in-flight guard and no optimistic
    // change, so two taps sent two DELETEs; the second failed with a toast even
    // though the item was already gone.
    getWishlist.mockResolvedValue({ data: [{ listing: sampleListing() }] });
    const pending = deferred();
    removeFromWishlist.mockReturnValue(pending.promise);

    renderPage(<Wishlist />);

    const heart = await screen.findByRole('button', { name: /Remove .* from wishlist/i });
    fireEvent.click(heart);
    fireEvent.click(heart);

    expect(removeFromWishlist).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve({ data: {} }); });
  });
});

describe('B11S12 double-tapping Like on the detail page sends one like', () => {
  test('the second tap is ignored while the first like is in flight', async () => {
    // Defect (ListingDetail): handleLike had no guard, so a double tap POSTed
    // twice and the server's toggle undid the first like.
    const l = detailListing();
    api.checkInWishlist.mockResolvedValue({ data: { inWishlist: false } });
    const pending = deferred();
    api.get.mockImplementation((url) => {
      if (String(url).startsWith('/listings/')) return Promise.resolve({ data: { listing: l, similar: [] } });
      if (String(url).startsWith('/comments/')) return Promise.resolve({ data: [] });
      if (String(url).startsWith('/pricehistory/')) return Promise.resolve({ data: [] });
      if (String(url).startsWith('/offers/sent')) return Promise.resolve({ data: [] });
      return Promise.resolve({ data: [] });
    });
    api.post.mockImplementation((url) => {
      if (String(url).endsWith('/like')) return pending.promise;
      return Promise.resolve({ data: {} });
    });

    renderPageWithRoute(<ListingDetail />, { route: '/listing/listing123', path: '/listing/:id' });

    const like = await screen.findByRole('button', { name: /^Like \(0\)$/i });
    fireEvent.click(like);
    fireEvent.click(like);

    const likeCalls = api.post.mock.calls.filter((c) => String(c[0]).endsWith('/like'));
    expect(likeCalls).toHaveLength(1);
    await act(async () => { pending.resolve({ data: { liked: true, likes: ['user123'] } }); });
  });
});

describe('B11S13 double-tapping Like on a listing card sends one like', () => {
  test('the second tap is ignored while the first like is in flight', async () => {
    // Defect (ListingCard): same missing guard as the detail page.
    const pending = deferred();
    api.post.mockReturnValue(pending.promise);

    render(
      <MemoryRouter>
        <ListingCard listing={sampleListing()} />
      </MemoryRouter>,
    );

    const like = screen.getByRole('button', { name: /Like Vintage Denim Jacket/i });
    fireEvent.click(like);
    fireEvent.click(like);

    expect(api.post).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve({ data: { liked: true, likes: ['user123'] } }); });
  });
});
