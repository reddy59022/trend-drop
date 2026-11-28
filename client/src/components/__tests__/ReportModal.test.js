import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../services/api');
jest.mock('../../context/AuthContext', () => ({ __esModule: true, useAuth: () => globalThis.__tdAuth }));

import api from '../../services/api';
import { setAuth, resetTestState, resetApiMock, authUser } from '../../test-utils';

import ReportModal from '../ReportModal';

beforeEach(() => { resetTestState(); setAuth(authUser()); resetApiMock(api); api.post.mockResolvedValue({ data: {} }); });

// Minimal opener so the focus restore target (the Report button) is real.
const Harness = ({ onReportSubmitted }) => {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open report</button>
      <ReportModal
        listing={{ _id: 'l1', title: 'Cool Shirt' }}
        isOpen={open}
        onClose={() => setOpen(false)}
        onReportSubmitted={onReportSubmitted}
      />
    </>
  );
};

describe('ReportModal', () => {
  test('exposes dialog semantics with an accessible name', () => {
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={jest.fn()} />);
    const dialog = screen.getByRole('dialog', { name: /report listing/i });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('aria-labelledby', 'report-modal-title');
  });
  test('moves focus into the dialog on open and returns it to the trigger on close', async () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: /open report/i });
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: /report listing/i })).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });
  test('Tab wraps from the last control to the first, and Shift+Tab wraps back', () => {
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={jest.fn()} />);
    const dialog = screen.getByRole('dialog');
    const firstControl = within(dialog).getByRole('button', { name: /close report dialog/i });
    // Submit is disabled until a reason is picked, so Cancel is the last stop.
    const lastControl = within(dialog).getByRole('button', { name: /^cancel$/i });

    lastControl.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(firstControl).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(lastControl).toHaveFocus();
  });
  test('pulls focus back inside when Tab starts outside the dialog', () => {
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={jest.fn()} />);
    const dialog = screen.getByRole('dialog');
    const firstControl = within(dialog).getByRole('button', { name: /close report dialog/i });
    // The background is inert while open, so focus can only be parked on the
    // document itself — the case a browser hits after a programmatic blur.
    dialog.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(firstControl).toHaveFocus();
  });
  test('marks the background inert while open and clears it on close', async () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: /open report/i });
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('inert');
    expect(trigger).toHaveAttribute('aria-hidden', 'true');

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(trigger).not.toHaveAttribute('inert');
    expect(trigger).not.toHaveAttribute('aria-hidden');
  });
  test('Escape closes the dialog', async () => {
    const onClose = jest.fn();
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={onClose} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  test('renders reason buttons and a submit button', () => {
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={jest.fn()} />);
    expect(screen.getAllByRole('button').length).toBeGreaterThan(2);
  });
  test('submitting without a reason is blocked', () => {
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Submit Report/i }));
    expect(api.post).not.toHaveBeenCalled();
  });
  test('clicking a reason does not close the dialog through the overlay', () => {
    const onClose = jest.fn();
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: /^spam$/i }));
    expect(onClose).not.toHaveBeenCalled();
  });
  test('announces a failure in a live region inside the dialog', async () => {
    setAuth(null); // a signed-out submit is rejected before the request
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^spam$/i }));
    fireEvent.click(screen.getByRole('button', { name: /submit report/i }));
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    await waitFor(() => expect(status).toHaveTextContent('Please login to report'));
  });
  test('announces the server error message inside the dialog', async () => {
    api.post.mockRejectedValueOnce({ response: { data: { message: 'Report limit reached' } } });
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^spam$/i }));
    fireEvent.click(screen.getByRole('button', { name: /submit report/i }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Report limit reached'));
  });
  test('submits the reason as the moderation category the API accepts', async () => {
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Misleading Description/i }));
    fireEvent.click(screen.getByRole('button', { name: /Submit Report/i }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/reports', expect.objectContaining({ reason: 'Misleading' })));
  });
  test('the details field stops at the 500 character limit the API enforces', () => {
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={jest.fn()} />);
    expect(screen.getByLabelText(/Additional Details/i)).toHaveAttribute('maxlength', '500');
    expect(screen.getByText('0/500')).toBeInTheDocument();
  });
  test('selecting a reason and submitting posts a report', async () => {
    const onReportSubmitted = jest.fn();
    render(<ReportModal listing={{ _id: 'l1' }} isOpen onClose={jest.fn()} onReportSubmitted={onReportSubmitted} />);
    fireEvent.click(screen.getByRole('button', { name: /Fraud|Scam|Prohibited/i }));
    fireEvent.click(screen.getByRole('button', { name: /Submit Report/i }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/reports', expect.objectContaining({ listingId: 'l1' })));
    expect(onReportSubmitted).toHaveBeenCalled();
  });
});
