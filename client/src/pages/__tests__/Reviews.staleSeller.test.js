import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({
  useAuth: () => globalThis.__tdAuth,
}));
jest.mock('../../context/ConfirmContext', () => ({
  useConfirm: () => jest.fn(),
}));
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useParams: () => ({ sellerId: globalThis.__tdSellerId }),
}));

import { getRatingsBySeller } from '../../services/api';
import { setAuth } from '../../test-utils';
import Reviews from '../Reviews';

const reviewFor = (sellerNumber) => ({
  data: {
    averageRating: 4,
    count: 1,
    ratings: [{
      _id: `r${sellerNumber}`,
      rating: 4,
      review: `Review for seller ${sellerNumber}`,
      createdAt: new Date().toISOString(),
      reviewer: { _id: 'u1', name: 'Ann' },
    }],
  },
});

describe('Reviews page when the seller changes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setAuth(null);
  });

  test("never shows one seller's reviews under another seller's URL", async () => {
    globalThis.__tdSellerId = 'seller-1';
    getRatingsBySeller.mockResolvedValue(reviewFor(1));

    const { rerender } = render(<Reviews />);
    expect(await screen.findByText('Review for seller 1')).toBeInTheDocument();

    // Navigate to a second seller whose ratings request is still in flight.
    globalThis.__tdSellerId = 'seller-2';
    getRatingsBySeller.mockReturnValue(new Promise(() => {}));
    await act(async () => { rerender(<Reviews />); });

    await waitFor(() => {
      expect(screen.queryByText('Review for seller 1')).not.toBeInTheDocument();
    });
    expect(getRatingsBySeller).toHaveBeenLastCalledWith('seller-2');
  });
});
