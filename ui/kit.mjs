// Shared building blocks of the v1.0 panels: single-flight request resources,
// a small event bus, the state cards every panel uses (capability unavailable,
// checking, loading, error, disconnected) and the listbox keyboard pattern.
//
// Nothing here parses tool results or starts requests on its own: the
// controller (ui/view.mjs) owns the host connection, validation and errors.
import { strings, t } from '../i18n/en.mjs';
import { emptyCard, fill, h } from './dom.mjs';

export class ViewError extends Error {}

/**
 * One single-flight read. `load(key, fetch)` aborts the previous request of
 * this resource; a result is applied only when it belongs to the latest
 * generation, so late results of superseded requests are discarded. A refresh
 * of the same key keeps the shown data until the new data replaces it (no
 * flicker); a new key (project, filters) shows the loading state. A failed
 * read clears the data: stale data is never presented as current.
 */
export function createResource({ describe, onChange = () => {} }) {
  let gen = 0;
  let controller = null;
  const r = {
    state: { status: 'idle', data: null, error: null, key: null },
    get busy() { return controller !== null; },
    async load(key, fetch) {
      controller?.abort();
      const mine = ++gen;
      const c = new AbortController();
      controller = c;
      const same = r.state.key === key && r.state.status === 'ok';
      if (!same) {
        r.state = { status: 'loading', data: null, error: null, key };
        onChange(r.state);
      }
      let next;
      try {
        const data = await fetch(c.signal);
        if (mine !== gen) return null;
        next = { status: 'ok', data, error: null, key };
      } catch (e) {
        if (mine !== gen) return null;
        next = { status: 'error', data: null, error: describe(e), key };
      } finally {
        if (controller === c) controller = null;
      }
      r.state = next;
      onChange(next);
      return next;
    },
    /** Replaces the data with an already-validated value (for example an action result). */
    put(key, data) {
      controller?.abort();
      controller = null;
      gen += 1;
      r.state = { status: 'ok', data, error: null, key };
      onChange(r.state);
    },
    reset(status = 'idle') {
      controller?.abort();
      controller = null;
      gen += 1;
      r.state = { status, data: null, error: null, key: null };
      onChange(r.state);
    },
    /** Aborts without notifying (teardown). */
    abort() {
      controller?.abort();
      controller = null;
      gen += 1;
    }
  };
  return r;
}

/** Synchronous publish/subscribe between the controller and the panels. */
export function createBus() {
  const handlers = new Map();
  return {
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
    emit(name, payload) {
      for (const fn of handlers.get(name) ?? []) fn(payload);
    }
  };
}

const C = strings.shell.capability;

/**
 * Why a panel cannot show data, as [reason, title, body], or null.
 * `tools` must all be provided by the server for the feature to be usable.
 */
export function blocker(ctx, tools, feature) {
  if (!ctx.connected()) return ['disconnected', C.disconnectedTitle, C.disconnectedBody];
  const caps = ctx.capsStatus();
  if (caps === 'error') return ['caps-error', C.errorTitle, C.errorBody];
  if (caps !== 'ok') return ['checking', C.checkingTitle, C.checkingBody];
  if (!tools.every(tool => ctx.has(tool))) return ['unavailable', t('shell.capability.unavailableTitle', { feature }), C.unavailableBody];
  return null;
}

/** [reason, title, body] for a resource that has no data to show, or null. */
export function resourceBlocker(state) {
  const S = strings.shell.state;
  if (state.status === 'loading') return ['loading', S.loadingTitle, S.loadingBody];
  if (state.status === 'error') return ['error', S.errorTitle, state.error];
  if (state.status !== 'ok') return ['idle', S.idleTitle, S.idleBody];
  return null;
}

/** A state card carrying `data-empty` with its reason. */
export function stateCard(doc, [reason, title, body], ...extra) {
  const box = emptyCard(doc, title, body, ...extra);
  box.dataset.empty = reason;
  return box;
}

export function formatBytes(n) {
  if (n < 1024) return t('shell.units.bytes', { n });
  if (n < 1024 * 1024) return t('shell.units.kib', { n: (n / 1024).toFixed(1) });
  return t('shell.units.mib', { n: (n / 1024 / 1024).toFixed(1) });
}

/** Label lookup for machine-readable tokens; unknown tokens are shown verbatim (they are data). */
export const labelOf = (table, key) => (table && Object.hasOwn(table, key) ? table[key] : key);

/**
 * Listbox keyboard pattern (WAI-ARIA, single selection, roving tabindex).
 * Options are elements with role="option" and data-key inside `container`.
 * Up/Down, Home/End move the focus; Enter, Space and click activate.
 */
export function wireListbox(on, container, onActivate) {
  const options = () => [...container.querySelectorAll('[role=option]')];
  const rove = opt => { for (const o of options()) o.tabIndex = o === opt ? 0 : -1; };
  const focus = opt => { if (!opt) return; rove(opt); opt.focus(); };
  on(container, 'keydown', event => {
    const opt = event.target.closest?.('[role=option]');
    if (!opt || !container.contains(opt)) return;
    const list = options();
    const i = list.indexOf(opt);
    switch (event.key) {
      case 'ArrowDown': focus(list[i + 1]); break;
      case 'ArrowUp': focus(list[i - 1]); break;
      case 'Home': focus(list[0]); break;
      case 'End': focus(list[list.length - 1]); break;
      case 'Enter':
      case ' ': onActivate(opt.dataset.key, { focus: true }); break;
      default: return;
    }
    event.preventDefault();
  });
  on(container, 'click', event => {
    const opt = event.target.closest?.('[role=option]');
    if (!opt || !container.contains(opt)) return;
    rove(opt);
    onActivate(opt.dataset.key, { focus: false });
  });
}

/**
 * Renders a listbox into `container`, keeping the focused option focused and
 * the roving tabindex on the same key across re-renders.
 * items: [{ key, children, dataset }]
 */
export function renderListbox(doc, container, { label, items, selected = null, before = [], after = [] }) {
  const active = doc.activeElement;
  const hadFocus = Boolean(active && container.contains(active) && active.getAttribute('role') === 'option');
  const focusKey = hadFocus ? active.dataset.key : container.querySelector('[role=option][tabindex="0"]')?.dataset.key ?? null;
  const ul = h(doc, 'ul', { role: 'listbox', class: 'list', 'aria-label': label },
    items.map(({ key, children, dataset = {} }) => h(doc, 'li', {
      role: 'option', tabindex: '-1', 'aria-selected': key === selected ? 'true' : 'false', dataset: { ...dataset, key }
    }, children)));
  fill(container, before, ul, after);
  const options = [...ul.children];
  const target = options.find(o => o.dataset.key === focusKey) ?? options.find(o => o.dataset.key === selected) ?? options[0];
  if (target) {
    target.tabIndex = 0;
    if (hadFocus) target.focus();
  }
  return ul;
}

/** "Show N more" paging state for long lists. */
export function pager(page) {
  let visible = page;
  return {
    get visible() { return visible; },
    more() { visible += page; },
    reset() { visible = page; }
  };
}

/** Parser for a strict output schema: the parsed copy, or null. */
export const parserOf = schema => value => schema.safeParse(value).data ?? null;
