import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import useDialogA11y from '../useDialogA11y';

// Minimal consumer of the hook: a trigger, a sibling page region, and the dialog.
const Harness = ({ closeOnEscape = true }) => {
  const [open, setOpen] = React.useState(false);
  const { dialogProps } = useDialogA11y({
    isOpen: open,
    onClose: () => setOpen(false),
    titleId: 'harness-title',
    closeOnEscape,
  });
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open dialog</button>
      <p data-testid="page-copy">Page copy</p>
      {open && (
        <div {...dialogProps} data-testid="dialog">
          <h2 id="harness-title">Harness dialog</h2>
          <button type="button">First</button>
          <button type="button">Last</button>
        </div>
      )}
    </>
  );
};

const open = () => {
  const trigger = screen.getByRole('button', { name: /open dialog/i });
  trigger.focus();
  fireEvent.click(trigger);
  return { trigger, dialog: screen.getByRole('dialog', { name: /harness dialog/i }) };
};

describe('useDialogA11y', () => {
  test('returns dialog semantics and takes focus, restoring it to the opener on close', async () => {
    render(<Harness />);
    const { trigger, dialog } = open();
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  test('wraps Tab and Shift+Tab inside the dialog', () => {
    render(<Harness />);
    const { dialog } = open();
    const first = within(dialog).getByRole('button', { name: 'First' });
    const last = within(dialog).getByRole('button', { name: 'Last' });

    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(first).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
  });

  test('inerts the page behind the dialog, leaves live regions alone, and restores on close', async () => {
    const liveRegion = document.createElement('div');
    liveRegion.setAttribute('role', 'status');
    liveRegion.setAttribute('aria-live', 'polite');
    document.body.appendChild(liveRegion);

    render(<Harness />);
    const { trigger } = open();
    const pageCopy = screen.getByTestId('page-copy');
    await waitFor(() => expect(pageCopy).toHaveAttribute('inert'));
    expect(trigger).toHaveAttribute('inert');
    expect(liveRegion).not.toHaveAttribute('inert');

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(pageCopy).not.toHaveAttribute('inert');
    expect(trigger).not.toHaveAttribute('inert');
    liveRegion.remove();
  });

  test('honours closeOnEscape=false', () => {
    render(<Harness closeOnEscape={false} />);
    open();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
