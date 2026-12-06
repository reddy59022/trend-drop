/**
 * Defect batch 12 — client pages and components.
 *
 * Every test below was written first and failed against the code as it stood;
 * the fix that makes it pass is in the file named in its comment.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { screen, waitFor, fireEvent, act } from '@testing-library/react';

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
jest.mock('browser-image-compression', () => ({ __esModule: true, default: jest.fn(async (f) => f) }));
jest.mock('./services/native', () => ({
  __esModule: true,
  shareItem: jest.fn(async () => true),
  copyText: jest.fn(async () => true),
  hapticTap: jest.fn(),
  isNative: () => false,
  getSocketBaseURL: () => 'http://localhost:5000',
}));

import { toast } from 'react-toastify';
import api, {
  applyBundleDiscount,
  validatePromo,
  getAIRecommendations,
  getUserOutfits,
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

import Home from './pages/Home';
import AuctionPage from './pages/AuctionPage';
import AuctionDetail from './pages/AuctionDetail';
import Notifications from './pages/Notifications';
import AIStylist from './pages/AIStylist';
import Trends from './pages/Trends';
import InventoryManagement from './pages/InventoryManagement';
import SellerCommunities from './pages/SellerCommunities';
import VideoShopping from './pages/VideoShopping';
import Cart from './pages/Cart';
import Comments from './components/Comments';

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setThemeStore();
  setCartStore();
  setConfirm(async () => true);
  api.get.mockResolvedValue({ data: [] });
  api.post.mockResolvedValue({ data: {} });
  api.put.mockResolvedValue({ data: {} });
  api.delete.mockResolvedValue({ data: {} });
  applyBundleDiscount.mockResolvedValue({ data: {} });
  validatePromo.mockResolvedValue({ data: { valid: false } });
});

describe('B12C1 the home page survives a malformed listings payload', () => {
  test('a listings field that is an object renders the empty state for both rails', async () => {
    // Defect (Home): `trendingRes.data.listings || []` kept a truthy object, so
    // `renderListingGrid` reached `.map` during render and the ErrorBoundary
    // replaced the whole landing page.
    api.get.mockImplementation((url) => {
      if (String(url).includes('marketplace-stats')) return Promise.resolve({ data: {} });
      return Promise.resolve({ data: { listings: {} } });
    });

    renderPage(<Home />);

    expect(await screen.findAllByText('No listings yet')).toHaveLength(2);
  });
});

describe('B12C2 the auction list survives a malformed auctions payload', () => {
  test('an auctions field that is an object renders the empty state', async () => {
    // Defect (AuctionPage): `response.data.auctions || []` kept a truthy
    // object and `auctions.filter(...)` threw on the first render.
    api.get.mockResolvedValue({ data: { auctions: {} } });

    renderPage(<AuctionPage />);

    expect(await screen.findByText(/No other auctions available to bid on right now/i)).toBeInTheDocument();
  });
});

describe('B12C3 double-tapping Place Bid sends one binding bid', () => {
  test('the second tap is ignored while the first bid is in flight', async () => {
    // Defect (AuctionPage): handleBid had no in-flight guard, so two taps sent
    // two bids. Bids are binding, so the shopper bought the lot twice.
    const auction = {
      _id: 'a1',
      listing: sampleListing(),
      seller: { _id: 'seller9', name: 'Other Seller' },
      currentBid: 60,
      status: 'active',
      bids: [],
      endTime: new Date(Date.now() + 864e5).toISOString(),
    };
    api.get.mockResolvedValue({ data: { auctions: [auction] } });
    const pending = deferred();
    api.post.mockReturnValue(pending.promise);

    renderPage(<AuctionPage />);

    const input = await screen.findByLabelText(/Bid amount for/);
    fireEvent.change(input, { target: { value: '70' } });
    const place = screen.getByRole('button', { name: /Place Bid/i });
    fireEvent.click(place);
    fireEvent.click(place);

    const bidCalls = api.post.mock.calls.filter((call) => String(call[0]).endsWith('/bids'));
    expect(bidCalls).toHaveLength(1);
    await act(async () => { pending.resolve({ data: { auction: { ...auction, currentBid: 70 } } }); });
  });
});

describe('B12C4 a bid of zero is rejected before the network', () => {
  test('no bid request is sent and the shopper is told why', async () => {
    // Defect (AuctionPage): `if (!amount) return` only rejected an empty
    // string, so "0" (and "-5") were parseFloat-ed and POSTed as a bid the
    // server must reject — leaking a raw 400 to the shopper.
    const auction = {
      _id: 'a1',
      listing: sampleListing(),
      seller: { _id: 'seller9', name: 'Other Seller' },
      currentBid: 60,
      status: 'active',
      bids: [],
      endTime: new Date(Date.now() + 864e5).toISOString(),
    };
    api.get.mockResolvedValue({ data: { auctions: [auction] } });

    renderPage(<AuctionPage />);

    const input = await screen.findByLabelText(/Bid amount for/);
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /Place Bid/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe('B12C5 a numeric-string current bid is added, not concatenated', () => {
  test('a current bid of "50" with a 5 step asks for 55, not 505', async () => {
    // Defect (AuctionDetail): `auction.currentBid + bidIncrement` is string
    // concatenation when the API serialises the amount as a string ("50" + 5
    // = "505"), so the minimum bid — and the hint the shopper is told to
    // beat — was ten times the real step.
    const auction = {
      _id: 'a1',
      listing: sampleListing(),
      seller: { _id: 'seller9', name: 'Other Seller' },
      currentBid: '50',
      minBidIncrement: 5,
      reservePrice: 0,
      status: 'active',
      bids: [],
      currency: 'USD',
      endTime: new Date(Date.now() + 3600 * 1000).toISOString(),
    };
    api.get.mockImplementation((url) => {
      if (String(url).includes('/auctions/')) return Promise.resolve({ data: { auction } });
      if (String(url).includes('/comments/')) return Promise.resolve({ data: [] });
      return Promise.resolve({ data: {} });
    });

    renderPageWithRoute(<AuctionDetail />, { route: '/auctions/a1', path: '/auctions/:id' });

    const input = await screen.findByLabelText('Your bid amount');
    expect(input).toHaveAttribute('placeholder', 'Min: $55.00');
    expect(screen.queryByText(/505/)).not.toBeInTheDocument();
  });
});

describe('B12C6 an auction without a valid end time does not count down to NaN', () => {
  test('a missing endTime renders 0h 0m instead of NaNh NaNm', async () => {
    // Defect (AuctionDetail): an unparsable endTime made the subtraction NaN,
    // and Math.max(0, Math.floor(NaN)) is NaN, so the timer literally read
    // "NaNh NaNm" on a lot whose end date failed to parse.
    const auction = {
      _id: 'a1',
      listing: sampleListing(),
      seller: { _id: 'seller9', name: 'Other Seller' },
      currentBid: 10,
      minBidIncrement: 1,
      reservePrice: 0,
      status: 'active',
      bids: [],
      currency: 'USD',
      endTime: 'not-a-date',
    };
    api.get.mockImplementation((url) => {
      if (String(url).includes('/auctions/')) return Promise.resolve({ data: { auction } });
      if (String(url).includes('/comments/')) return Promise.resolve({ data: [] });
      return Promise.resolve({ data: {} });
    });

    renderPageWithRoute(<AuctionDetail />, { route: '/auctions/a1', path: '/auctions/:id' });

    await screen.findByLabelText('Your bid amount');
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
    expect(screen.getByText('0h 0m')).toBeInTheDocument();
  });
});

describe('B12C7 an order notification links to the orders page', () => {
  test('a purchase notification is not a dead "#" link', async () => {
    // Defect (Notifications): every type without its own case fell through to
    // '#' — purchase, shipping and review notifications marked themselves read
    // and then navigated nowhere.
    api.get.mockResolvedValue({ data: [{
      _id: 'n1',
      type: 'purchase',
      message: 'Your order has shipped',
      read: false,
      createdAt: new Date().toISOString(),
    }] });

    renderPage(<Notifications />);

    const link = await screen.findByRole('link', { name: /Your order has shipped/i });
    expect(link.getAttribute('href')).toBe('/transactions');
  });
});

describe('B12C8 the AI stylist survives a malformed outfits payload', () => {
  test('an outfits field that is an object renders the empty state', async () => {
    // Defect (AIStylist): `setOutfits(res.data || [])` kept a truthy object,
    // so the outfits tab threw on `.map` and blanked the whole page.
    api.get.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/ai-stylist/preferences')) return Promise.resolve({ data: {} });
      return Promise.resolve({ data: [] });
    });
    getAIRecommendations.mockResolvedValue({ data: [] });
    getUserOutfits.mockResolvedValue({ data: {} });

    renderPage(<AIStylist />);

    fireEvent.click(await screen.findByRole('button', { name: /My Outfits/i }));

    expect(await screen.findByText('No outfits created')).toBeInTheDocument();
  });
});

describe('B12C9 the trends page accepts its documented wrapper shape', () => {
  test('a { trends: [...] } envelope renders the trends', async () => {
    // Defect (Trends): the page only accepted a bare array, so the documented
    // envelope was stored as an object and `.map` threw.
    api.get.mockResolvedValue({ data: { trends: [{
      postId: 'p1',
      author: 'FashionFanatic',
      text: 'Silk scarves are back',
      likes: 1,
      reposts: 1,
      replies: 1,
      views: 1,
    }] } });

    renderPage(<Trends />);

    expect(await screen.findByText('Silk scarves are back')).toBeInTheDocument();
  });
});

describe('B12C10 the inventory page accepts its documented wrapper shape', () => {
  test('an { items: [...] } envelope renders the stock rows', async () => {
    // Defect (InventoryManagement): only a bare array was accepted; the
    // wrapped envelope was stored as an object and `.map`/`.filter` threw.
    api.get.mockResolvedValue({ data: { items: [{
      _id: 'i1',
      sku: 'COAT-1',
      quantity: 3,
      lowStockThreshold: 2,
      listing: { title: 'Wool Coat' },
    }] } });

    renderPage(<InventoryManagement />);

    expect(await screen.findByText('Wool Coat')).toBeInTheDocument();
  });
});

describe('B12C11 the seller communities page survives a malformed payload', () => {
  test('a communities field that is an object renders the empty state', async () => {
    // Defect (SellerCommunities): `setCommunities(res.data || [])` kept a
    // truthy object and `.map` threw, taking down the page instead of showing
    // "No communities yet".
    api.get.mockResolvedValue({ data: { communities: {} } });

    renderPage(<SellerCommunities />);

    expect(await screen.findByText(/No communities yet/i)).toBeInTheDocument();
  });
});

describe('B12C12 double-tapping Like on a video counts one like', () => {
  test('the second tap is ignored while the first like is in flight', async () => {
    // Defect (VideoShopping): handleLike had no guard, so a double tap fired
    // two likes and inflated the video's engagement analytics.
    api.get.mockImplementation((url) => {
      const target = String(url);
      if (target === '/video-shopping') {
        return Promise.resolve({ data: [{
          _id: 'v1',
          title: 'Lookbook',
          videoUrl: 'https://youtube.com/watch?v=abcdefghijk',
          analytics: { views: 5, likes: 0, shares: 0 },
        }] });
      }
      return Promise.resolve({ data: [] });
    });
    const pending = deferred();
    api.post.mockReturnValue(pending.promise);

    renderPage(<VideoShopping />);

    const like = await screen.findByRole('button', { name: /^Like$/i });
    fireEvent.click(like);
    fireEvent.click(like);

    const likeCalls = api.post.mock.calls.filter((call) => String(call[0]).endsWith('/like'));
    expect(likeCalls).toHaveLength(1);
    await act(async () => { pending.resolve({ data: {} }); });
  });
});

describe('B12C13 a malformed comments payload does not blank the thread', () => {
  test('a comments field that is an object renders the empty thread', async () => {
    // Defect (Comments): `res.data.comments || []` kept a truthy object, so
    // the comment list threw on `.map` and the whole section disappeared.
    api.get.mockResolvedValue({ data: { comments: {} } });

    renderPage(<Comments listingId="lid1" />);

    expect(await screen.findByText('Comments (0)')).toBeInTheDocument();
  });
});

describe('B12C14 a cart line without a stored quantity is one unit', () => {
  test('the line total is the item price, not $0.00 from NaN', async () => {
    // Defect (Cart): the row total was `item.price * item.quantity`; a legacy
    // stored line with no quantity multiplied by undefined, formatted NaN as
    // zero and told the shopper the item was free.
    setCartStore({
      cart: [{ listingId: 'l1', title: 'Wool Coat', price: 20, currency: 'USD', available: 5 }],
    });
    api.get.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('publishable-key')) return Promise.resolve({ data: { configured: false } });
      if (target.includes('breakdown')) {
        return Promise.resolve({ data: { buyer: { itemPrice: 20, shippingCost: 3.99, buyerProtectionFee: 1 } } });
      }
      return Promise.resolve({ data: {} });
    });
    api.post.mockResolvedValue({ data: { buyer: { itemPrice: 20, shippingCost: 3.99, buyerProtectionFee: 1 } } });

    renderPage(<Cart />);

    expect(await screen.findByText('Your Bag (1)')).toBeInTheDocument();
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
  });
});

describe('B12C15 a legacy listing without the available flag can still be bought', () => {
  test('checkout is not refused as "no longer available" for an in-stock row', async () => {
    // Defect (Cart): `if (!listing.available || listing.sold)` treated a
    // missing `available` (older listing documents) as unavailable, so the
    // checkout button refused an item the listing card happily sells.
    setCartStore({
      cart: [{ listingId: 'l1', title: 'Wool Coat', price: 20, quantity: 1, currency: 'USD' }],
    });
    api.get.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('publishable-key')) return Promise.resolve({ data: { configured: false } });
      if (target === '/listings/l1') {
        return Promise.resolve({ data: { listing: { _id: 'l1', title: 'Wool Coat', price: 20, quantity: 1, currency: 'USD' } } });
      }
      if (target.includes('breakdown')) {
        return Promise.resolve({ data: { buyer: { itemPrice: 20, shippingCost: 3.99, buyerProtectionFee: 1 } } });
      }
      return Promise.resolve({ data: {} });
    });

    renderPage(<Cart />);

    fireEvent.click(await screen.findByRole('button', { name: /Proceed to Checkout/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringMatching(/no longer available/i));
  });
});
