import '@testing-library/jest-dom';
import React from 'react';
import { screen, waitFor } from '@testing-library/react';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { get: jest.fn() },
  getLegalDocuments: jest.fn(),
}));

jest.mock('../../context/ThemeContext', () => ({
  __esModule: true,
  useTheme: () => globalThis.__tdTheme,
  ThemeProvider: ({ children }) => <>{children}</>,
}));

import { getLegalDocuments } from '../../services/api';
import { renderPage, resetTestState, setThemeStore } from '../../test-utils';
import { CONTACT_EMAIL } from '../../utils/contact';
import LegalCenter from '../LegalCenter';

beforeEach(() => {
  jest.clearAllMocks();
  resetTestState();
  setThemeStore({ country: 'US' });
});

describe('LegalCenter page', () => {
  test('lists the documents the server publishes, including its titles', async () => {
    getLegalDocuments.mockResolvedValue({
      data: {
        documents: [
          { type: 'terms', title: 'Terms of Service', version: '2026-09-18.1' },
          { type: 'privacy', title: 'Privacy Notice', version: '2027-01-01.1' },
          // The server owns the registry: a title it changes must not be
          // shadowed by a copy hard-coded in the client.
          { type: 'buyer', title: 'Consumer Rights and Returns', version: '2027-02-02.1' },
        ],
        versions: { terms: '2026-09-18.1', privacy: '2027-01-01.1', buyer: '2027-02-02.1' },
      },
    });

    renderPage(<LegalCenter />);

    const buyerLink = await screen.findByRole('link', { name: /consumer rights and returns/i });
    expect(buyerLink).toHaveAttribute('href', '/legal/buyer');
    expect(screen.getByText('2027-02-02.1')).toBeInTheDocument();
    expect(screen.queryByText('Buyer Rules and Returns')).not.toBeInTheDocument();
  });

  test("asks for the reader's country so a published pack is listed in their language", async () => {
    setThemeStore({ country: 'DE' });
    getLegalDocuments.mockResolvedValue({
      data: {
        documents: [
          { type: 'terms', title: 'Nutzungsbedingungen', version: 'DE-2026.1' },
          { type: 'privacy', title: 'Datenschutzhinweis', version: 'DE-2026.1' },
        ],
      },
    });

    renderPage(<LegalCenter />);

    expect(await screen.findByRole('link', { name: /nutzungsbedingungen/i })).toHaveAttribute('href', '/legal/terms');
    expect(getLegalDocuments).toHaveBeenCalledWith('DE');
  });

  test('keeps a usable list when the documents request fails', async () => {
    getLegalDocuments.mockRejectedValue(new Error('offline'));

    renderPage(<LegalCenter />);

    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/legal/terms');
    expect(screen.getByRole('link', { name: 'Privacy Notice' })).toHaveAttribute('href', '/legal/privacy');
    await waitFor(() => expect(getLegalDocuments).toHaveBeenCalled());
  });

  test('offers the support address for legal and privacy requests', () => {
    getLegalDocuments.mockResolvedValue({ data: { documents: [] } });

    renderPage(<LegalCenter />);

    expect(screen.getByRole('link', { name: CONTACT_EMAIL })).toHaveAttribute(
      'href',
      expect.stringContaining(`mailto:${CONTACT_EMAIL}`),
    );
  });
});
