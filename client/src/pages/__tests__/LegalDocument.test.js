import '@testing-library/jest-dom';
import React from 'react';
import { screen } from '@testing-library/react';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { get: jest.fn() },
  getLegalDocument: jest.fn(),
}));
jest.mock('../../context/ThemeContext', () => ({
  __esModule: true,
  useTheme: () => globalThis.__tdTheme,
  ThemeProvider: ({ children }) => <>{children}</>,
}));

import { getLegalDocument } from '../../services/api';
import { setThemeStore, resetTestState, renderPageWithRoute } from '../../test-utils';
import LegalDocument from '../LegalDocument';

const publishEd = (overrides = {}) => ({
  document: {
    type: 'terms',
    version: 'DE-2026.1',
    title: 'Terms of Service',
    language: 'de',
    localized: true,
    content: {
      summary: 'Deutsche Fassung der Nutzungsbedingungen.',
      sections: [['Vertragsschluss', 'Diese Bedingungen gelten fuer die Nutzung des Marktplatzes.']],
    },
  },
  countryPolicy: {
    status: 'approved',
    version: 'DE-2026.1',
    language: 'de',
    requiredLanguages: ['de'],
    governingLaw: 'Bundesrepublik Deutschland',
    arbitration: 'Verbraucherschlichtung',
    mandatoryRightsSummary: 'Gesetzliche Verbraucherrechte bleiben unberuehrt.',
  },
  ...overrides,
});

const baseline = (overrides = {}) => ({
  document: {
    type: 'terms',
    version: '2026-09-18.1',
    title: 'Terms of Service',
    summary: 'Rules for using the marketplace.',
    sections: [['Acceptance and eligibility', 'You enter an agreement when you create an account.']],
  },
  countryPolicy: { status: 'review_required', governingLaw: null, arbitration: 'pending_counsel' },
  ...overrides,
});

beforeEach(() => {
  resetTestState();
  jest.clearAllMocks();
  setThemeStore({ country: 'US' });
});

const renderDocument = (route = '/legal/terms') =>
  renderPageWithRoute(<LegalDocument />, { route, path: '/legal/:type' });

describe('LegalDocument page', () => {
  test("asks the server for the reader's country, not just the global baseline", async () => {
    getLegalDocument.mockResolvedValue({ data: publishEd() });
    setThemeStore({ country: 'DE' });
    renderDocument();

    await screen.findByRole('heading', { name: 'Terms of Service' });
    // The server resolves the published country pack and its language from
    // ?country=; without it every reader silently gets the baseline text.
    expect(getLegalDocument).toHaveBeenCalledWith('terms', 'DE');
  });

  test('renders the country governing law, mandatory rights and language', async () => {
    getLegalDocument.mockResolvedValue({ data: publishEd() });
    setThemeStore({ country: 'DE' });
    renderDocument();

    expect(await screen.findByText(/governing law/i)).toBeInTheDocument();
    expect(screen.getByText('Bundesrepublik Deutschland')).toBeInTheDocument();
    expect(screen.getByText(/gesetzliche verbraucherrechte bleiben unberuehrt/i)).toBeInTheDocument();
    expect(screen.getByText(/diese bedingungen gelten/i)).toBeInTheDocument();
  });

  test('tells the reader when their country still only has the reviewed baseline', async () => {
    getLegalDocument.mockResolvedValue({ data: baseline() });
    renderDocument();

    expect(await screen.findByText(/local legal review for US is still pending/i)).toBeInTheDocument();
    expect(screen.queryByText(/governing law/i)).not.toBeInTheDocument();
  });

  test('marks a country pack that has no translation for the requested language', async () => {
    getLegalDocument.mockResolvedValue({
      data: publishEd({
        document: {
          type: 'terms',
          version: 'DE-2026.1',
          title: 'Terms of Service',
          language: 'de',
          localized: false,
          content: { summary: '', sections: [['Acceptance', 'Baseline text.']] },
        },
      }),
    });
    setThemeStore({ country: 'DE' });
    renderDocument();

    expect(await screen.findByText(/no localized translation is available/i)).toBeInTheDocument();
  });

  test('shows the not-found message when the server has no such document', async () => {
    getLegalDocument.mockRejectedValue(new Error('Request failed with status code 404'));
    renderDocument('/legal/nonsense');

    expect(await screen.findByText(/this legal document is unavailable/i)).toBeInTheDocument();
    expect(getLegalDocument).toHaveBeenCalledWith('nonsense', 'US');
  });

  test('does not let a slow response for the previous document overwrite the current one', async () => {
    let releaseTerms;
    getLegalDocument.mockImplementation((type) => {
      if (type === 'terms') {
        return new Promise((resolve) => { releaseTerms = () => resolve({ data: baseline() }); });
      }
      return Promise.resolve({
        data: {
          document: { type: 'privacy', version: '2', title: 'Privacy Notice', sections: [['Data we process', 'Privacy text.']] },
          countryPolicy: { status: 'review_required' },
        },
      });
    });

    const { unmount } = renderDocument('/legal/terms');
    unmount();
    renderDocument('/legal/privacy');
    expect(await screen.findByText('Privacy text.')).toBeInTheDocument();

    releaseTerms();
    await Promise.resolve();
    expect(screen.queryByText('Terms of Service')).not.toBeInTheDocument();
    expect(screen.getByText('Privacy text.')).toBeInTheDocument();
  });
});
