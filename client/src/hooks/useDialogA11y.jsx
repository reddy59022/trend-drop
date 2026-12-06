import { useEffect, useRef } from 'react';

// Shared modal/dialog behaviour: focus moves into the dialog on open and back to
// the opener on close, Escape dismisses, Tab and Shift+Tab wrap inside, and the
// page behind the dialog is marked inert while it is open.
//
// Usage:
//   const { dialogRef, dialogProps } = useDialogA11y({ isOpen, onClose, titleId: 'my-title' });
//   <div {...dialogProps} className="modal"> ... <h2 id="my-title">Title</h2> ... </div>

// Controls the dialog can hand focus to. Disabled controls are excluded so the
// Tab cycle always lands on something usable.
export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

// Layout-based visibility (offsetParent, getClientRects) is unavailable under
// jsdom and unreliable mid-animation, so this filters on what the DOM declares:
// the selector already drops disabled controls, and hidden ones are skipped here.
export const focusableIn = (root) => Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR))
  .filter((el) => !el.hasAttribute('hidden') && !el.closest('[hidden]'));

// Live regions must stay announced while a dialog is open — inert alone would
// silence them, and a toast telling the user why their submit failed is exactly
// what they need to hear. They are never interactive, so they are never inert.
const LIVE_REGION_SELECTOR = [
  '.Toastify',
  '.Toastify__toast-container',
  '[aria-live]',
  '[role="status"]',
  '[role="alert"]',
  '[role="log"]',
].join(',');

const isLiveRegion = (el) => typeof el.matches === 'function' && el.matches(LIVE_REGION_SELECTOR);

// The dialogs currently open, innermost last. Every dialog listens for keys on
// document, so one Escape press reached them all and dismissed a confirm dialog
// AND the modal underneath it. Only the topmost dialog may act on a key.
const dialogStack = [];

export const pushDialog = (id) => { dialogStack.push(id); };
export const popDialog = (id) => {
  const index = dialogStack.lastIndexOf(id);
  if (index !== -1) dialogStack.splice(index, 1);
};
export const isTopDialog = (id) => dialogStack[dialogStack.length - 1] === id;

// The dialog renders inside the page tree rather than in a portal, so making the
// background inert means walking up from the dialog and marking every sibling
// along the way. Each ancestor stays reachable, everything beside the chain does
// not. Returns a restore function; attributes that were already inert are left
// alone so nesting another dialog does not clear the outer one's markers.
export const inertBackground = (node) => {
  const marked = [];
  let current = node;
  // A plain loop rather than forEach: the callback would close over `current`,
  // which changes each iteration (and CRA's lint gate rejects functions declared
  // in a loop that reference a mutable outer binding).
  while (current && current.parentElement && current !== document.body) {
    for (const sibling of Array.from(current.parentElement.children)) {
      if (sibling === current) continue;
      if (sibling.hasAttribute('inert')) continue;
      if (sibling.tagName === 'SCRIPT' || sibling.tagName === 'STYLE' || sibling.tagName === 'LINK') continue;
      if (isLiveRegion(sibling)) continue;
      sibling.setAttribute('inert', '');
      sibling.setAttribute('aria-hidden', 'true');
      marked.push(sibling);
    }
    current = current.parentElement;
  }
  return () => marked.forEach((el) => {
    el.removeAttribute('inert');
    el.removeAttribute('aria-hidden');
  });
};

const useDialogA11y = ({ isOpen, onClose, titleId, closeOnEscape = true }) => {
  const dialogRef = useRef(null);
  // Stable identity for this dialog instance in the open-dialog stack.
  const dialogIdRef = useRef(null);
  if (!dialogIdRef.current) dialogIdRef.current = {};
  // Callers pass inline arrow handlers, whose identity changes on every parent
  // render. Keeping them in refs lets the open effect depend on isOpen alone, so
  // focus is not re-captured (or restored early) by unrelated renders.
  const onCloseRef = useRef(onClose);
  const closeOnEscapeRef = useRef(closeOnEscape);
  const restoreFocusRef = useRef(null);

  useEffect(() => {
    onCloseRef.current = onClose;
    closeOnEscapeRef.current = closeOnEscape;
  }, [onClose, closeOnEscape]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const dialogId = dialogIdRef.current;
    pushDialog(dialogId);

    const dialog = dialogRef.current;
    // Remember what opened the dialog so focus can go back there on close.
    restoreFocusRef.current = document.activeElement;
    // An element inside the dialog may already have taken focus (autoFocus on a
    // primary input); leave that choice alone.
    if (dialog && !dialog.contains(document.activeElement)) dialog.focus();
    const restoreBackground = dialog ? inertBackground(dialog) : () => {};

    const handleKeyDown = (event) => {
      if (!isTopDialog(dialogId)) return;
      if (event.key === 'Escape') {
        if (!closeOnEscapeRef.current || !onCloseRef.current) return;
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;

      // aria-modal promises that everything outside this dialog is unavailable,
      // so Tab and Shift+Tab wrap instead of walking into the page behind it.
      const node = dialogRef.current;
      if (!node) return;
      const focusable = focusableIn(node);
      if (focusable.length === 0) {
        event.preventDefault();
        node.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (active === node || !node.contains(active)) {
        // Focus is on the frame itself or has escaped behind the dialog.
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      popDialog(dialogId);
      document.removeEventListener('keydown', handleKeyDown);
      restoreBackground();
      const target = restoreFocusRef.current;
      restoreFocusRef.current = null;
      // The opener can be gone (route change, listing removed) — only restore
      // focus to an element that is still in the document.
      if (target && typeof target.focus === 'function' && document.contains(target)) {
        target.focus();
      }
    };
  }, [isOpen]);

  return {
    dialogRef,
    // Spread onto the dialog element; callers add their className and their own
    // style (including `outline: 'none'`, since the frame is focused
    // programmatically and should not draw a focus ring).
    dialogProps: {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': titleId,
      tabIndex: -1,
      ref: dialogRef,
    },
  };
};

export default useDialogA11y;
