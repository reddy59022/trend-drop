import '@testing-library/jest-dom';
import React from 'react';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { toast } from 'react-toastify';

jest.mock('../../services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn() },
  listLegalPolicyPacks: jest.fn(),
  createLegalPolicyPack: jest.fn(),
  submitLegalPolicyPack: jest.fn(),
  approveLegalPolicyPack: jest.fn(),
  rejectLegalPolicyPack: jest.fn(),
  publishLegalPolicyPack: jest.fn(),
  rollbackLegalPolicyPack: jest.fn(),
  bootstrapLegalPolicyTargets: jest.fn(),
  listLegalPolicyTargets: jest.fn(),
  updateLegalPolicyTranslations: jest.fn(),
  signOffLegalPolicyLanguage: jest.fn(),
  getLegalPolicyReadiness: jest.fn(),
}));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));

import {
  listLegalPolicyPacks, createLegalPolicyPack, submitLegalPolicyPack, approveLegalPolicyPack,
  publishLegalPolicyPack, rollbackLegalPolicyPack, bootstrapLegalPolicyTargets,
  listLegalPolicyTargets, getLegalPolicyReadiness,
} from '../../services/api';
import { renderPage } from '../../test-utils';
import LegalAdmin from '../LegalAdmin';

const pack = (overrides = {}) => ({
  _id: 'pack1',
  country: 'US',
  version: 'US-2026.1',
  status: 'draft',
  requiredLanguages: ['en'],
  signoffs: [],
  documents: [{ type: 'terms', content: { sections: [] } }],
  ...overrides,
});

const stubLoad = ({ packs = [pack()], targets = [], readiness = { allReady: false, entityReady: false } } = {}) => {
  listLegalPolicyPacks.mockResolvedValue({ data: { packs } });
  listLegalPolicyTargets.mockResolvedValue({
    data: {
      targets: targets.length
        ? targets
        : [
          { country: 'US', current: { _id: 'pack1', status: 'draft', version: 'US-2026.1' } },
          { country: 'DE', current: null },
        ],
    },
  });
  getLegalPolicyReadiness.mockResolvedValue({ data: readiness });
};

beforeEach(() => jest.clearAllMocks());

describe('LegalAdmin page', () => {
  test('renders the pack history and the published-target count from the server', async () => {
    stubLoad({ targets: [
      { country: 'US', current: { _id: 'a', status: 'published', version: 'US-2026.1' } },
      { country: 'DE', current: { _id: 'b', status: 'draft', version: 'DE-2026.1' } },
      { country: 'AU', current: null },
    ] });
    renderPage(<LegalAdmin />);

    expect(await screen.findByText('US-2026.1')).toBeInTheDocument();
    expect(screen.getByText('1 published / 3 target countries')).toBeInTheDocument();
    expect(screen.getByText(/structural readiness: not ready/i)).toBeInTheDocument();
  });

  test('creates a draft with the parsed document array and reports success', async () => {
    stubLoad();
    createLegalPolicyPack.mockResolvedValue({ data: { pack: pack() } });
    renderPage(<LegalAdmin />);

    fireEvent.change(await screen.findByLabelText(/country iso code/i), { target: { value: 'ca' } });
    fireEvent.change(screen.getByLabelText(/policy pack version/i), { target: { value: 'CA-2026.1' } });
    fireEvent.change(screen.getByLabelText(/change summary/i), { target: { value: 'Initial Canada pack' } });
    fireEvent.change(screen.getByLabelText(/mandatory rights summary/i), { target: { value: 'Provincial rights' } });
    fireEvent.click(screen.getByRole('button', { name: /create draft/i }));

    await waitFor(() => expect(createLegalPolicyPack).toHaveBeenCalled());
    const sent = createLegalPolicyPack.mock.calls[0][0];
    expect(sent).toEqual(expect.objectContaining({ country: 'ca', version: 'CA-2026.1', changeSummary: 'Initial Canada pack' }));
    expect(Array.isArray(sent.documents)).toBe(true);
    expect(sent.documents.map((doc) => doc.type)).toEqual(
      expect.arrayContaining(['terms', 'privacy', 'cookies', 'buyer', 'seller', 'prohibited']),
    );
    expect(toast.success).toHaveBeenCalledWith('Policy pack updated');
  });

  test('refuses malformed documents JSON without calling the API', async () => {
    stubLoad();
    renderPage(<LegalAdmin />);

    const editor = await screen.findByLabelText(/policy documents json/i);
    fireEvent.change(editor, { target: { value: '{ not json' } });
    fireEvent.click(screen.getByRole('button', { name: /create draft/i }));

    expect(toast.error).toHaveBeenCalledWith('Documents must be valid JSON');
    expect(createLegalPolicyPack).not.toHaveBeenCalled();
  });

  test('offers the lifecycle action the server allows for each status', async () => {
    stubLoad({ packs: [
      pack({ _id: 'draft1', status: 'draft' }),
      pack({ _id: 'submitted1', status: 'submitted', requiredLanguages: ['en', 'de'], signoffs: [{ language: 'en' }] }),
      pack({ _id: 'approved1', status: 'approved' }),
      pack({ _id: 'old1', status: 'superseded' }),
    ] });
    submitLegalPolicyPack.mockResolvedValue({ data: {} });
    approveLegalPolicyPack.mockResolvedValue({ data: {} });
    publishLegalPolicyPack.mockResolvedValue({ data: {} });
    rollbackLegalPolicyPack.mockResolvedValue({ data: {} });
    renderPage(<LegalAdmin />);

    fireEvent.click(await screen.findByRole('button', { name: /submit review/i }));
    await waitFor(() => expect(submitLegalPolicyPack).toHaveBeenCalledWith('draft1'));

    fireEvent.click(screen.getByRole('button', { name: /^approve$/i }));
    await waitFor(() => expect(approveLegalPolicyPack).toHaveBeenCalledWith('submitted1'));

    fireEvent.click(screen.getByRole('button', { name: /^publish$/i }));
    await waitFor(() => expect(publishLegalPolicyPack).toHaveBeenCalledWith('approved1'));

    fireEvent.click(screen.getByRole('button', { name: /^rollback$/i }));
    await waitFor(() =>
      expect(rollbackLegalPolicyPack).toHaveBeenCalledWith('old1', expect.objectContaining({ reason: 'Counsel rollback' })),
    );

    // Only the language without a sign-off is offered, because the server
    // rejects a second sign-off by the same reviewer.
    expect(screen.getByRole('button', { name: /sign off de/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sign off en/i })).not.toBeInTheDocument();
  });

  test('bootstraps the rollout drafts and surfaces a server refusal', async () => {
    stubLoad();
    bootstrapLegalPolicyTargets.mockRejectedValue({ response: { data: { message: 'Only counsel can bootstrap targets' } } });
    renderPage(<LegalAdmin />);

    fireEvent.click(await screen.findByRole('button', { name: /create baseline drafts for all rollout countries/i }));

    await waitFor(() => expect(bootstrapLegalPolicyTargets).toHaveBeenCalledWith('baseline-2026.1'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Only counsel can bootstrap targets'));
  });
});
