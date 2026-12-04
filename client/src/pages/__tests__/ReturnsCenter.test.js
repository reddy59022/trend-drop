import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));

import api from '../../services/api';
import { setAuth, resetTestState, resetApiMock, renderPage, authUser } from '../../test-utils';
import { formatDateTime } from '../../utils/helpers';

import ReturnsCenter from '../ReturnsCenter';

beforeEach(() => {
  resetTestState();
  setAuth(authUser());
  resetApiMock(api);
  api.get.mockImplementation((url) => {
    if (url === '/returns') return Promise.resolve({ data: [] });
    if (url === '/returns/eligible') {
      return Promise.resolve({ data: { eligible: [], ineligible: [], returnWindowDays: 3 } });
    }
    return Promise.resolve({ data: {} });
  });
});

describe('ReturnsCenter', () => {
  test('renders the returns center heading', async () => {
    renderPage(<ReturnsCenter />);
    expect(screen.getByText(/Returns Center/i)).toBeInTheDocument();
  });

  test('shows empty state when no eligible returns', async () => {
    renderPage(<ReturnsCenter />);
    const button = await screen.findByRole('button', { name: /New Return Request/i });
    fireEvent.click(button);
    expect(screen.getByText(/eligible for return/i)).toBeInTheDocument();
  });

  test('shows eligible transactions in the select dropdown', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/returns') return Promise.resolve({ data: [] });
      if (url === '/returns/eligible') {
        return Promise.resolve({
          data: {
            eligible: [{ transactionId: 'txn1', title: 'Cool Shirt', price: 50, currency: 'USD', daysRemaining: 2 }],
            ineligible: [],
            returnWindowDays: 3,
          },
        });
      }
      return Promise.resolve({ data: {} });
    });
    renderPage(<ReturnsCenter />);
    const button = await screen.findByRole('button', { name: /New Return Request/i });
    fireEvent.click(button);
    const selects = screen.getAllByRole('combobox');
    expect(selects[0].querySelector('option[value="txn1"]')).toBeTruthy();
  });

  test('opens the create return form when button clicked', async () => {
    renderPage(<ReturnsCenter />);
    const button = await screen.findByRole('button', { name: /New Return Request/i });
    fireEvent.click(button);
    expect(screen.getByText(/Select Purchase/i)).toBeInTheDocument();
  });

  test('offers live camera capture and never a saved-image attach input', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/returns') return Promise.resolve({ data: [] });
      if (url === '/returns/eligible') {
        return Promise.resolve({
          data: {
            eligible: [{ transactionId: 'txn1', title: 'Cool Shirt', price: 50, currency: 'USD', daysRemaining: 2 }],
            ineligible: [], returnWindowDays: 3,
          },
        });
      }
      return Promise.resolve({ data: {} });
    });
    renderPage(<ReturnsCenter />);
    fireEvent.click(await screen.findByRole('button', { name: /New Return Request/i }));
    expect(await screen.findByTestId('return-evidence-capture')).toBeInTheDocument();
    // The only file input left is the phone camera one, which opens the camera.
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    inputs.forEach((input) => expect(input.getAttribute('capture')).toBe('environment'));
    expect(document.querySelector('input[type="file"][multiple]')).toBeNull();
  });

  test('requires a live photo before submitting', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/returns') return Promise.resolve({ data: [] });
      if (url === '/returns/eligible') {
        return Promise.resolve({
          data: {
            eligible: [{ transactionId: 'txn1', title: 'Cool Shirt', price: 50, currency: 'USD', daysRemaining: 2 }],
            ineligible: [],
            returnWindowDays: 3,
          },
        });
      }
      return Promise.resolve({ data: {} });
    });
    renderPage(<ReturnsCenter />);
    const button = await screen.findByRole('button', { name: /New Return Request/i });
    fireEvent.click(button);

    const comboboxes = screen.getAllByRole('combobox');
    fireEvent.change(comboboxes[0], { target: { value: 'txn1' } });
    fireEvent.change(comboboxes[1], { target: { value: 'Item not as described' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit Return Request/i }));
    await waitFor(() => expect(api.post).not.toHaveBeenCalledWith('/returns', expect.anything(), expect.anything()));
    expect(screen.getByTestId('return-evidence-capture')).toHaveTextContent('0/3 captured');
    expect(screen.getByText(/photo\(s\) recommended/i)).toBeInTheDocument();
  });
});

describe('ReturnsCenter - return card interaction', () => {
  test('return card expands when clicked and shows tracking', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/returns') {
        return Promise.resolve({
          data: [{
            _id: 'ret1', status: 'approved', reason: 'Defective',
            listing: { title: 'Cool Shirt', images: [] },
            buyer: { _id: authUser()._id, name: 'Buyer' },
            seller: { name: 'Seller' },
            returnLabel: 'https://example.com/label.pdf',
            returnTrackingNumber: '1ZRETURN',
            images: ['https://example.com/photo.jpg'],
          }],
        });
      }
      if (url === '/returns/eligible') {
        return Promise.resolve({ data: { eligible: [], ineligible: [], returnWindowDays: 3 } });
      }
      return Promise.resolve({ data: {} });
    });
    renderPage(<ReturnsCenter />);
    await waitFor(() => expect(screen.getByText(/Cool Shirt/i)).toBeInTheDocument());
    fireEvent.click(screen.getByText(/Cool Shirt/i));
    await waitFor(() => expect(screen.getByText(/1ZRETURN/i)).toBeInTheDocument());
  });
});

describe('ReturnsCenter - seller sees the capture proof', () => {
  const capturedAt = '2026-12-01T09:15:00.000Z';
  const later = '2026-12-01T09:15:48.000Z';

  beforeEach(() => {
    api.get.mockImplementation((url) => {
      if (url === '/returns') {
        return Promise.resolve({
          data: [{
            _id: 'ret-proof', status: 'pending', reason: 'Item not as described',
            listing: { title: 'Wool Coat', images: [] },
            buyer: { _id: 'buyer-1', name: 'Buyer' },
            seller: { _id: authUser()._id, name: 'Seller' },
            returnLabel: 'https://example.com/label.pdf',
            description: 'Coat arrived stained',
            images: ['https://cdn.test/one.jpg', 'https://cdn.test/two.jpg'],
            evidence: [
              { url: 'https://cdn.test/one.jpg', sha256: 'a'.repeat(64), capturedAt, receivedAt: capturedAt, source: 'camera' },
              { url: 'https://cdn.test/two.jpg', sha256: 'b'.repeat(64), capturedAt: later, receivedAt: later, source: 'camera' },
            ],
            evidenceIntegrity: { photos: 2, liveWindowSeconds: 120, firstCapturedAt: capturedAt, lastCapturedAt: later },
          }],
        });
      }
      if (url === '/returns/eligible') {
        return Promise.resolve({ data: { eligible: [], ineligible: [], returnWindowDays: 3 } });
      }
      return Promise.resolve({ data: {} });
    });
  });

  test('shows each photo with its capture time and a live-session badge', async () => {
    renderPage(<ReturnsCenter />);
    await waitFor(() => expect(screen.getByText(/Wool Coat/i)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Show details for the return of Wool Coat/i }));

    const proof = await screen.findByTestId('return-capture-proof');
    expect(proof).toHaveTextContent(/Live capture proof \(2\)/i);
    expect(proof).toHaveTextContent(/return session/i);
    expect(proof).toHaveTextContent(`Captured ${formatDateTime(capturedAt)}`);
    expect(proof).toHaveTextContent(`Captured ${formatDateTime(later)}`);
    expect(within(proof).getAllByText('Live')).toHaveLength(2);
    expect(proof).toHaveTextContent(/All 2 photos fall inside one 2-minute window/i);
  });

  test('does not leak the buyer label to the seller while showing the proof', async () => {
    renderPage(<ReturnsCenter />);
    await waitFor(() => expect(screen.getByText(/Wool Coat/i)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Show details for the return of Wool Coat/i }));

    expect(await screen.findByTestId('return-capture-proof')).toBeInTheDocument();
    expect(screen.queryByText(/Prepaid Return Label/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/View \/ Print Return Label/i)).not.toBeInTheDocument();
  });

  test('labels photos without a capture record as unverified', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/returns') {
        return Promise.resolve({
          data: [{
            _id: 'ret-legacy', status: 'pending', reason: 'Defective',
            listing: { title: 'Old Boots', images: [] },
            buyer: { _id: 'buyer-2', name: 'Buyer' },
            seller: { _id: authUser()._id, name: 'Seller' },
            images: ['https://cdn.test/legacy.jpg'],
          }],
        });
      }
      if (url === '/returns/eligible') {
        return Promise.resolve({ data: { eligible: [], ineligible: [], returnWindowDays: 3 } });
      }
      return Promise.resolve({ data: {} });
    });
    renderPage(<ReturnsCenter />);
    await waitFor(() => expect(screen.getByText(/Old Boots/i)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Show details for the return of Old Boots/i }));

    const proof = await screen.findByTestId('return-capture-proof');
    expect(proof).toHaveTextContent(/Attached photos \(1\)/i);
    expect(proof).toHaveTextContent(/Not verified/);
    expect(proof).not.toHaveTextContent(/Live capture proof/i);
  });
});

describe('ReturnsCenter - multi-seller picker', () => {
  const payload = {
    eligible: [
      {
        transactionId: 'txnA', orderId: 'o1', orderNumber: 'TD-1001', title: 'Leather Jacket',
        seller: 'Seller A', price: 40, totalPaid: 48.04, currency: 'USD', daysRemaining: 2,
        deliveredAt: '2026-12-01T10:00:00.000Z', returnWindowEnds: '2026-12-04T10:00:00.000Z', code: 'eligible',
      },
      {
        transactionId: 'txnB', orderId: 'o1', orderNumber: 'TD-1001', title: 'Silk Scarf',
        seller: 'Seller B', price: 60, totalPaid: 69.44, currency: 'USD', daysRemaining: 1,
        deliveredAt: '2026-11-30T10:00:00.000Z', returnWindowEnds: '2026-12-03T10:00:00.000Z', code: 'eligible',
      },
    ],
    ineligible: [{
      transactionId: 'txnD', title: 'Linen Shirt', seller: 'Seller D',
      reason: 'Delivery has not been confirmed yet', code: 'not_delivered',
    }],
    returnWindowDays: 3,
    reasons: [
      { reason: 'Item not as described', responsibility: 'seller' },
      { reason: 'Changed mind', responsibility: 'buyer' },
    ],
  };

  const mockEligible = (data = payload) => {
    api.get.mockImplementation((url) => {
      if (url === '/returns') return Promise.resolve({ data: [] });
      if (url === '/returns/eligible') return Promise.resolve({ data });
      return Promise.resolve({ data: {} });
    });
  };

  const openForm = async () => {
    renderPage(<ReturnsCenter />);
    fireEvent.click(await screen.findByRole('button', { name: /New Return Request/i }));
    return screen.getAllByRole('combobox');
  };

  test('lists every item of one order separately, grouped by that order', async () => {
    mockEligible();
    const comboboxes = await openForm();
    await waitFor(() => expect(comboboxes[0].querySelector('option[value="txnA"]')).toBeTruthy());
    expect(comboboxes[0].querySelector('option[value="txnB"]')).toBeTruthy();
    const groups = Array.from(comboboxes[0].querySelectorAll('optgroup')).map((g) => g.getAttribute('label'));
    expect(groups).toContain('Order TD-1001');
    expect(screen.getAllByText(/Seller A/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Seller B/).length).toBeGreaterThan(0);
  });

  test('shows delivery, window and seller for the chosen item', async () => {
    mockEligible();
    const comboboxes = await openForm();
    fireEvent.change(comboboxes[0], { target: { value: 'txnB' } });
    const detail = await screen.findByTestId('return-item-detail');
    expect(detail).toHaveTextContent('Silk Scarf');
    expect(detail).toHaveTextContent('Seller: Seller B');
    expect(detail).toHaveTextContent(/Delivered/);
    expect(detail).toHaveTextContent(/Return by/);
    expect(detail).toHaveTextContent(/1 day left/);
  });

  test('seller-fault and change-of-mind reasons state who pays and what is refunded', async () => {
    mockEligible();
    const comboboxes = await openForm();
    fireEvent.change(comboboxes[0], { target: { value: 'txnA' } });
    fireEvent.change(comboboxes[1], { target: { value: 'Item not as described' } });
    expect(await screen.findByTestId('return-responsibility')).toHaveTextContent(/seller's responsibility/i);
    expect(screen.getByTestId('return-responsibility')).toHaveTextContent(/full refund/i);

    fireEvent.change(comboboxes[1], { target: { value: 'Changed mind' } });
    expect(await screen.findByTestId('return-responsibility')).toHaveTextContent(/change of mind/i);
    expect(screen.getByTestId('return-responsibility')).toHaveTextContent(/deducted/i);
  });

  test('explains why an item cannot be returned instead of hiding it', async () => {
    mockEligible();
    await openForm();
    expect(await screen.findByText(/Delivery has not been confirmed yet/)).toBeInTheDocument();
    expect(screen.getAllByText(/Linen Shirt/).length).toBeGreaterThan(0);
  });

  test('a failed eligibility request is reported with a retry, not an empty picker', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/returns') return Promise.resolve({ data: [] });
      if (url === '/returns/eligible') return Promise.reject({ response: { data: { message: 'Returns are temporarily unavailable' } } });
      return Promise.resolve({ data: {} });
    });
    await openForm();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Returns are temporarily unavailable');
    expect(screen.getByRole('button', { name: /Retry/i })).toBeInTheDocument();
    expect(screen.queryByText(/None of your items are eligible/i)).toBeNull();
  });

  test('a transactionId deep link opens the form on that item', async () => {
    window.history.pushState({}, '', '/returns?transactionId=txnB');
    try {
      mockEligible();
      renderPage(<ReturnsCenter />);
      const detail = await screen.findByTestId('return-item-detail');
      expect(detail).toHaveTextContent('Silk Scarf');
      expect(screen.getByText(/Select Purchase/i)).toBeInTheDocument();
    } finally {
      window.history.pushState({}, '', '/');
    }
  });
});

describe('ReturnsCenter - live capture session', () => {
  const eligiblePayload = {
    eligible: [{
      transactionId: 'a1b2c3d4e5f6a7b8c9d0e1f2', title: 'Leather Jacket', seller: 'Seller A',
      price: 40, totalPaid: 48.04, currency: 'USD', daysRemaining: 2,
      returnWindowEnds: '2026-12-04T10:00:00.000Z', code: 'eligible',
    }],
    ineligible: [], returnWindowDays: 3,
  };

  beforeEach(() => {
    api.get.mockImplementation((url) => {
      if (url === '/returns') return Promise.resolve({ data: [] });
      if (url === '/returns/eligible') return Promise.resolve({ data: eligiblePayload });
      return Promise.resolve({ data: {} });
    });
    api.post.mockImplementation((url) => {
      if (url === '/returns/capture-ticket') {
        return Promise.resolve({
          data: {
            ticketId: 'ticket-1', nonce: 'abcdef0123456789abcdef0123456789',
            expiresAt: new Date(Date.now() + 90_000).toISOString(), windowSeconds: 120,
          },
        });
      }
      return Promise.resolve({ data: { _id: 'ret-new' } });
    });
  });

  test('opens a capture session when an item is chosen', async () => {
    renderPage(<ReturnsCenter />);
    fireEvent.click(await screen.findByRole('button', { name: /New Return Request/i }));
    const combobox = screen.getAllByRole('combobox')[0];
    fireEvent.change(combobox, { target: { value: 'a1b2c3d4e5f6a7b8c9d0e1f2' } });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/returns/capture-ticket',
      { transactionId: 'a1b2c3d4e5f6a7b8c9d0e1f2' },
    ));
    expect(await screen.findByRole('button', { name: /Open camera/i })).toBeEnabled();
  });

  test('the submit button cannot send a return without captured photos', async () => {
    renderPage(<ReturnsCenter />);
    fireEvent.click(await screen.findByRole('button', { name: /New Return Request/i }));
    const comboboxes = screen.getAllByRole('combobox');
    fireEvent.change(comboboxes[0], { target: { value: 'a1b2c3d4e5f6a7b8c9d0e1f2' } });
    fireEvent.change(comboboxes[1], { target: { value: 'Defective' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit Return Request/i }));
    await waitFor(() => expect(api.post).not.toHaveBeenCalledWith('/returns', expect.anything(), expect.anything()));
  });
});
