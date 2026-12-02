import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({
  useAuth: () => globalThis.__tdAuth,
}));
jest.mock('../../context/ThemeContext', () => ({
  useTheme: () => ({ currency: 'USD' }),
}));
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useParams: () => ({ id: globalThis.__tdListingId }),
  // Stable identity: a fresh navigate() each render makes fetchListing (and
  // the effect that calls it) re-run forever.
  useNavigate: () => globalThis.__tdNavigate,
}));

import api from '../../services/api';
import { setAuth } from '../../test-utils';
import EditListing from '../EditListing';

const listingPayload = (id, title) => ({
  data: {
    listing: {
      _id: id,
      title,
      description: `${title} description`,
      price: 42,
      category: 'Men',
      size: 'M',
      condition: 'Good',
      images: ['https://example.com/a.jpg'],
      seller: { _id: 'owner-1' },
      status: 'active',
    },
  },
});

const titleInput = () => document.getElementById('edit-listing-title');

describe('EditListing page when the listing changes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setAuth(null);
    globalThis.__tdNavigate = jest.fn();
  });

  test("a slow load of the previous listing cannot overwrite the next listing's form", async () => {
    let resolveFirst;
    const firstLoad = new Promise((resolve) => { resolveFirst = resolve; });

    globalThis.__tdListingId = 'listing-a';
    api.get.mockImplementation((url) => {
      if (url === '/config/features') return Promise.resolve({ data: {} });
      if (url === '/listings/listing-a') return firstLoad;
      return Promise.resolve(listingPayload('listing-b', 'Second jacket'));
    });

    const { rerender } = render(<MemoryRouter><EditListing /></MemoryRouter>);

    // The seller opens the second listing before the first finished loading.
    globalThis.__tdListingId = 'listing-b';
    await act(async () => { rerender(<MemoryRouter><EditListing /></MemoryRouter>); });

    expect(await screen.findByDisplayValue('Second jacket')).toBeInTheDocument();

    // The first (stale) response finally lands.
    await act(async () => {
      resolveFirst(listingPayload('listing-a', 'First jacket'));
      await Promise.resolve();
    });

    expect(titleInput()).toHaveValue('Second jacket');
  });
});
