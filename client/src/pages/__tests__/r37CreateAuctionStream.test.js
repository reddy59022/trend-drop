/**
 * R37.12 — CreateAuction's stopStreaming depended on [localStream], and the
 * unmount cleanup effect depended on stopStreaming. Setting the stream changed
 * the callback identity, so React immediately ran the PREVIOUS cleanup:
 * preview off, video cleared, interval gone — while the camera/mic tracks kept
 * running (privacy light on, nothing on screen, no stop button).
 */
import '@testing-library/jest-dom';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn() },
}));
// Stable identity: CreateAuction's effects depend on `user`, and a fresh
// object per render would refetch forever.
const mockTestUser = { _id: 'seller1', name: 'Seller' };
jest.mock('../../context/AuthContext', () => ({
  __esModule: true,
  useAuth: () => ({ user: mockTestUser }),
}));
jest.mock('../../context/ThemeContext', () => ({
  __esModule: true,
  useTheme: () => ({ currency: 'USD' }),
}));

import api from '../../services/api';
import CreateAuction from '../CreateAuction';

let track;
let stream;

beforeEach(() => {
  jest.clearAllMocks();
  api.get.mockImplementation(async (url) => {
    if (url === '/listings/my') return { data: { listings: [] } };
    if (url === '/auctions/access') return { data: { access: { canCreateAuction: true } } };
    return { data: {} };
  });

  track = { stop: jest.fn(), getSettings: () => ({ width: 640, height: 480, frameRate: 30 }) };
  stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  Object.defineProperty(global.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: jest.fn(async () => stream) },
  });
  // jsdom has no media pipeline.
  window.HTMLMediaElement.prototype.play = jest.fn(async () => {});
});

const renderPage = () => render(
  <MemoryRouter>
    <CreateAuction />
  </MemoryRouter>,
);

test('R37.12 starting the preview keeps the stream and its tracks alive', async () => {
  renderPage();

  // The preview controls only exist once live streaming is enabled.
  const toggle = await screen.findByRole('checkbox', { name: /enable live video streaming/i });
  await act(async () => { fireEvent.click(toggle); });

  const start = await screen.findByRole('button', { name: /start preview/i });
  await act(async () => { fireEvent.click(start); });

  // The preview must still be running: the stop button, not the start button.
  await waitFor(() => expect(screen.getByRole('button', { name: /stop preview/i })).toBeInTheDocument());
  expect(screen.queryByRole('button', { name: /start preview/i })).not.toBeInTheDocument();
  expect(track.stop).not.toHaveBeenCalled();
});

test('R37.13 leaving the page stops the camera and microphone', async () => {
  const { unmount } = renderPage();

  const toggle = await screen.findByRole('checkbox', { name: /enable live video streaming/i });
  await act(async () => { fireEvent.click(toggle); });

  const start = await screen.findByRole('button', { name: /start preview/i });
  await act(async () => { fireEvent.click(start); });
  await waitFor(() => expect(screen.getByRole('button', { name: /stop preview/i })).toBeInTheDocument());

  unmount();
  expect(track.stop).toHaveBeenCalled();
});
