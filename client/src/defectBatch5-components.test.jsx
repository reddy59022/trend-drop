/**
 * Batch 5 — client components / hooks / services / contexts.
 *
 * Each test names the defect it locks down. They were written before the fix
 * and failed for the stated reason; none of them weakens an existing test.
 */
import '@testing-library/jest-dom';
import React, { useState } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

jest.mock('./services/api');
jest.mock('./context/AuthContext', () => ({
  __esModule: true,
  useAuth: () => globalThis.__tdAuth,
}));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));

const mockHandlers = {};
const mockSocket = {
  on: jest.fn((event, handler) => { mockHandlers[event] = handler; }),
  emit: jest.fn(),
  disconnect: jest.fn(),
};
jest.mock('socket.io-client', () => {
  const factory = () => mockSocket;
  return { __esModule: true, io: factory, default: factory, connect: factory };
});

import api from './services/api';
import { ConfirmProvider, useConfirm } from './context/ConfirmContext';
import useDialogA11y from './hooks/useDialogA11y';
import CounterOfferModal from './components/CounterOfferModal';
import ChatModal from './components/ChatModal';
import ReportModal from './components/ReportModal';
import ShopBoostCard from './components/ShopBoostCard';
import StarRating from './components/StarRating';
import ReturnCaptureProof from './components/ReturnCaptureProof';
import { truncate } from './utils/helpers';
import { isValidVideoUrl, parseVideoUrl } from './utils/videoEmbed';
import { SocketProvider } from './context/SocketContext';

const noop = () => {};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  jest.clearAllMocks();
  Object.keys(mockHandlers).forEach((key) => delete mockHandlers[key]);
  // Re-arm the handler registry: clearAllMocks also drops mock implementations.
  mockSocket.on.mockImplementation((event, handler) => { mockHandlers[event] = handler; });
  globalThis.__tdAuth = { user: { _id: 'user123', id: 'user123', name: 'Buyer' }, token: 't' };
  api.get.mockResolvedValue({ data: {} });
  api.post.mockResolvedValue({ data: {} });
  api.patch.mockResolvedValue({ data: {} });
});

// ---------------------------------------------------------------------------
// 1. ConfirmContext: a second confirmDialog() while one is open orphaned the
//    first promise, so the caller's `await` never settled (a leaked handler).
// ---------------------------------------------------------------------------
function ConcurrentConfirms() {
  const confirm = useConfirm();
  const [outcome, setOutcome] = useState('pending');
  const run = () => {
    const first = confirm({ title: 'Delete this item?' });
    confirm({ title: 'Delete that item?' });
    first.then((value) => setOutcome(`first:${value}`));
  };
  return (
    <div>
      <button onClick={run}>run</button>
      <span data-testid="outcome">{outcome}</span>
    </div>
  );
}

test('a superseded confirm resolves instead of leaving the first caller hanging', async () => {
  render(<ConfirmProvider><ConcurrentConfirms /></ConfirmProvider>);
  fireEvent.click(screen.getByText('run'));
  await waitFor(
    () => expect(screen.getByTestId('outcome')).toHaveTextContent('first:false'),
    { timeout: 1500 },
  );
  expect(screen.getByRole('alertdialog')).toBeInTheDocument();
});

// ---------------------------------------------------------------------------
// 2. Nested dialogs: Escape reached every document listener, so dismissing a
//    confirm dialog also closed the modal underneath it.
// ---------------------------------------------------------------------------
function NestedDialogs() {
  const confirm = useConfirm();
  const [modalOpen, setModalOpen] = useState(true);
  const { dialogProps } = useDialogA11y({
    isOpen: modalOpen,
    onClose: () => setModalOpen(false),
    titleId: 'outer-modal-title',
  });
  return (
    <div>
      {modalOpen && (
        <div {...dialogProps}>
          <h2 id="outer-modal-title">Outer modal</h2>
          <button onClick={() => { confirm({ title: 'Close the outer modal?' }); }}>ask</button>
          <button onClick={() => setModalOpen(false)}>close</button>
        </div>
      )}
      <span data-testid="outer-open">{modalOpen ? 'yes' : 'no'}</span>
    </div>
  );
}

test('Escape only dismisses the topmost dialog, not the modal behind it', async () => {
  render(<ConfirmProvider><NestedDialogs /></ConfirmProvider>);
  fireEvent.click(screen.getByText('ask'));
  expect(screen.getByRole('alertdialog')).toBeInTheDocument();

  act(() => { fireEvent.keyDown(document, { key: 'Escape' }); });

  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(screen.getByTestId('outer-open')).toHaveTextContent('yes');
});

// ---------------------------------------------------------------------------
// 3. CounterOfferModal: the "below minimum" effect ran on every keystroke, so
//    the first digit (below the floor) wiped the field — the number could
//    never be typed. The floor still has to be enforced on submit.
// ---------------------------------------------------------------------------
test('typing a counter offer below the floor does not clear what was typed', () => {
  const offer = { _id: '507f1f77bcf86cd799439011', amount: 100, currency: 'USD', status: 'pending' };
  render(<CounterOfferModal isOpen offer={offer} type="received" onClose={noop} />);
  const input = screen.getByLabelText(/Your Counter Offer/i);

  fireEvent.change(input, { target: { value: '1' } });
  expect(input).toHaveValue(1);
  fireEvent.change(input, { target: { value: '15' } });
  expect(input).toHaveValue(15);
  fireEvent.change(input, { target: { value: '150' } });
  expect(input).toHaveValue(150);
});

// ---------------------------------------------------------------------------
// 4. ChatModal dereferenced `seller._id` for the seller-only controls, so a
//    chat opened without a resolved seller crashed the whole render.
// ---------------------------------------------------------------------------
test('the chat modal renders without a seller object instead of crashing', async () => {
  api.get.mockResolvedValue({ data: { messages: [] } });
  const listing = { _id: '507f1f77bcf86cd799439011', title: 'Jacket', price: 10, currency: 'USD' };
  render(<ChatModal isOpen onClose={noop} listing={listing} seller={null} />);
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  await flush();
});

// ---------------------------------------------------------------------------
// 5. ReportModal posted `listing._id` only. Listings handed in from a route
//    param carry `id`, so the report was filed with `listingId: undefined` and
//    the server rejected it.
// ---------------------------------------------------------------------------
test('a report uses the listing id when the record exposes `id` rather than `_id`', async () => {
  const listing = { id: '507f1f77bcf86cd799439011', title: 'Silk scarf' };
  render(<ReportModal listing={listing} isOpen onClose={noop} />);

  fireEvent.click(screen.getByRole('button', { name: /Spam/i }));
  fireEvent.click(screen.getByRole('button', { name: /Submit Report/i }));

  await waitFor(() => expect(api.post).toHaveBeenCalledWith(
    '/reports',
    expect.objectContaining({ listingId: '507f1f77bcf86cd799439011' }),
  ));
});

// ---------------------------------------------------------------------------
// 6. StarRating's 400 ms pop animation timer outlived the component, so a
//    rating submitted from a dialog that then closed left a timer updating
//    unmounted state.
// ---------------------------------------------------------------------------
test('the star rating clears its animation timer when it unmounts', () => {
  jest.useFakeTimers();
  try {
    const { unmount } = render(<StarRating rating={0} onRate={jest.fn()} />);
    fireEvent.click(screen.getAllByRole('button')[2]);
    expect(jest.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

// ---------------------------------------------------------------------------
// 7. ShopBoostCard subtracted an invalid endDate from Date.now() and printed
//    "NaNd" as the days remaining on an active paid boost.
// ---------------------------------------------------------------------------
test('an invalid shop-boost end date shows 0 days, never "NaN"', async () => {
  api.get.mockResolvedValue({
    data: { shopBoost: { active: true, endDate: 'not-a-date' }, boostedListings: 3 },
  });
  const { container } = render(<ShopBoostCard />);
  await waitFor(() => expect(screen.getByText('Boost Whole Shop')).toBeInTheDocument());
  expect(container.textContent).not.toMatch(/NaN/);
  expect(screen.getByText('0d')).toBeInTheDocument();
});

// ---------------------------------------------------------------------------
// 8. ReturnCaptureProof mapped a SHA-256-only evidence record to url '', which
//    rendered an empty <a href=""> around an <img src="">.
// ---------------------------------------------------------------------------
test('an evidence record with no resolvable image renders no empty link', () => {
  const { container } = render(
    <ReturnCaptureProof evidence={[{ sha256: 'abc123', capturedAt: '2026-01-01T00:00:00.000Z' }]} />,
  );
  expect(container.querySelector('img[src=""]')).toBeNull();
  expect(container.querySelector('a[href=""]')).toBeNull();
});

// ---------------------------------------------------------------------------
// 9. truncate() assumed a string and threw on any other value (a numeric
//    listing id or a price passed through it crashed the render).
// ---------------------------------------------------------------------------
test('truncate handles a non-string value instead of throwing', () => {
  expect(truncate(123456, 3)).toBe('123...');
  expect(truncate(null)).toBe('');
});

// ---------------------------------------------------------------------------
// 10. videoEmbed matched provider names anywhere in the URL (notx.com was an X
//     video, fakeinstagram.com an Instagram reel) and accepted non-HTTP
//     "direct" videos such as ftp://.
// ---------------------------------------------------------------------------
test('video parsing requires the real provider host and an http(s) video file', () => {
  // Unrecognised input is rejected outright (it used to return an 'unknown'
  // object whose embedUrl was the raw string).
  expect(parseVideoUrl('https://notx.com/user/status/123')).toBeNull();
  expect(parseVideoUrl('https://fakeinstagram.com/p/abc123')).toBeNull();
  expect(isValidVideoUrl('ftp://example.com/clip.mp4')).toBe(false);
  expect(isValidVideoUrl('javascript:alert(1)//clip.mp4')).toBe(false);
  expect(isValidVideoUrl('https://cdn.example.com/clip.mp4')).toBe(true);
  expect(parseVideoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ').platform).toBe('youtube');
});

// ---------------------------------------------------------------------------
// 11. SocketContext reconnected forever on an authentication refusal, hammering
//     the API with a token the server will never accept.
// ---------------------------------------------------------------------------
test('an authentication socket error stops reconnecting', async () => {
  render(<SocketProvider><div /></SocketProvider>);
  await waitFor(() => expect(mockHandlers.connect_error).toBeDefined());

  act(() => { mockHandlers.connect_error({ message: 'Invalid token' }); });

  expect(mockSocket.disconnect).toHaveBeenCalled();
});

// ---------------------------------------------------------------------------
// 12. api.js interpolated optional query parameters unguarded: the request
//     interceptor rejects any URL containing "undefined", so calling
//     getSearchColors()/getPlatformFee() without an argument was impossible.
// ---------------------------------------------------------------------------
test('optional query parameters are omitted instead of being sent as "undefined"', async () => {
  const realApi = jest.requireActual('./services/api');
  const client = realApi.default;
  const calls = [];
  client.defaults.adapter = async (config) => {
    calls.push(config.url);
    return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
  };

  await expect(realApi.getSearchColors()).resolves.toBeTruthy();
  await expect(realApi.getSearchSizes()).resolves.toBeTruthy();
  await expect(realApi.getPlatformFee()).resolves.toBeTruthy();
  expect(calls).toEqual(['/search/colors', '/search/sizes', '/payments/platform-fee']);
  expect(calls.join(' ')).not.toMatch(/undefined/);
});
