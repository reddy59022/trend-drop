import '@testing-library/jest-dom';
import React from 'react';
import { fireEvent, screen, waitFor } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));
jest.mock('../../context/ConfirmContext', () => ({ __esModule: true, useConfirm: () => globalThis.__tdConfirm }));

import api from '../../services/api';
import { renderPage, resetApiMock, resetTestState, setAuth, setConfirm, authUser } from '../../test-utils';
import VideoShopping from '../VideoShopping';

beforeEach(() => {
  resetTestState();
  resetApiMock(api);
  setAuth(authUser());
  setConfirm();
  api.get.mockImplementation((url) => {
    if (url === '/video-shopping') return Promise.resolve({ data: [] });
    if (url === '/users/me/listings') {
      return Promise.resolve({ data: { listings: [{ _id: 'listing123', title: 'Vintage Denim Jacket' }] } });
    }
    return Promise.resolve({ data: {} });
  });
});

test('Video Shopping renders its page after loading data', async () => {
  renderPage(<VideoShopping />);
  expect(await screen.findByRole('heading', { name: /Video Shopping/i })).toBeInTheDocument();
});

test('Video Shopping recovers from an API failure without crashing', async () => {
  api.get.mockRejectedValue(new Error('boom'));
  renderPage(<VideoShopping />);
  await waitFor(() => expect(screen.getByText('No videos yet')).toBeInTheDocument());
});

test('Video Shopping accepts the server listings response when opening upload', async () => {
  renderPage(<VideoShopping />);

  expect(await screen.findByText('No videos yet')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Upload New Video/i }));

  expect(await screen.findByRole('option', { name: 'Vintage Denim Jacket' })).toBeInTheDocument();
});

test('Video Shopping submits the seller-entered video URL, never a placeholder', async () => {
  api.post.mockResolvedValue({ data: { _id: 'video1' } });
  renderPage(<VideoShopping />);

  fireEvent.click(await screen.findByRole('button', { name: /Upload New Video/i }));
  fireEvent.change(screen.getByLabelText(/Listing this video is for/i), { target: { value: 'listing123' } });
  fireEvent.change(screen.getByLabelText(/Video URL/i), { target: { value: 'https://youtube.com/watch?v=abcdefghijk' } });
  fireEvent.click(screen.getByRole('button', { name: /Add video/i }));

  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/video-shopping/upload', expect.objectContaining({
    listingId: 'listing123',
    videoUrl: 'https://youtube.com/watch?v=abcdefghijk',
  })));
});
