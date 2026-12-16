// Confirmation dialog (WAI-ARIA alertdialog pattern). Every action that
// changes state goes through `confirm()`: the tool is called only after the
// owner presses the confirm button. Escape, Cancel and teardown resolve to
// false. While open, the rest of the panel is inert and the Tab key cycles
// inside the dialog; on close the focus returns to the element that opened it.
import { strings } from '../i18n/en.mjs';
import { fill, h } from './dom.mjs';

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function createDialog({ doc, on }) {
  const el = id => doc.getElementById(id);
  let pending = null;

  function close(result) {
    if (!pending) return;
    const { resolve, returnFocus } = pending;
    pending = null;
    el('dialog-layer').hidden = true;
    el('shell').removeAttribute('inert');
    fill(el('dialog-body'));
    resolve(result);
    if (returnFocus && typeof returnFocus.focus === 'function' && doc.contains(returnFocus)) returnFocus.focus();
  }

  /**
   * Opens the dialog and resolves to true only when the owner confirms.
   * body: a string or DOM nodes (already built from dictionary text and data).
   * tone: 'danger' styles the confirm button for destructive actions.
   */
  function confirm({ title, body = [], confirmLabel = strings.shell.dialog.confirm, cancelLabel, tone = 'normal' }) {
    close(false);
    const returnFocus = doc.activeElement;
    return new Promise(resolve => {
      pending = { resolve, returnFocus };
      el('dialog-title').textContent = title;
      fill(el('dialog-body'), typeof body === 'string' ? h(doc, 'p', { text: body }) : body);
      el('dialog-confirm').textContent = confirmLabel;
      el('dialog-cancel').textContent = cancelLabel ?? strings.shell.dialog.cancel;
      el('dialog-confirm').dataset.tone = tone;
      el('shell').setAttribute('inert', '');
      el('dialog-layer').hidden = false;
      // The safe choice has the initial focus.
      el('dialog-cancel').focus();
    });
  }

  on(el('dialog-cancel'), 'click', () => close(false));
  on(el('dialog-confirm'), 'click', () => close(true));
  on(el('dialog'), 'keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); close(false); return; }
    if (event.key !== 'Tab') return;
    const items = [...el('dialog').querySelectorAll(FOCUSABLE)];
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first.focus(); }
  });

  return {
    confirm,
    get open() { return pending !== null; },
    /** Teardown: an open dialog is cancelled. */
    dispose() { close(false); }
  };
}
