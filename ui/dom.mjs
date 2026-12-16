// Minimal DOM builder. Text is only ever set through textContent / text nodes
// (never innerHTML), so values from tool results cannot inject markup.
// Visible text must come from the dictionary (i18n/en.mjs) or from validated
// tool data.

/**
 * h(doc, 'li', { class, text, dataset, ...attributes }, ...children)
 * Attributes with null, undefined or false are skipped; true sets "".
 */
export function h(doc, tag, props = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') { for (const [k, v] of Object.entries(value)) if (v !== null && v !== undefined) node.dataset[k] = String(v); }
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

/** Null-safe replaceChildren: skipped entries never become "null" text. */
export function fill(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false));
}

/** Sets text only when it changes, so live regions do not re-announce. */
export function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

const filled = new WeakMap();

/**
 * Fills a <select> with [value, label] pairs (or { group, options }) and keeps
 * a still-valid selection. Unchanged entries leave the element untouched, so
 * an open list is not disturbed by an automatic refresh.
 */
export function fillSelect(doc, select, entries, fallback = 'all') {
  const signature = JSON.stringify(entries);
  if (filled.get(select) === signature) return select.value;
  filled.set(select, signature);
  const previous = select.value;
  const values = new Set();
  const option = ([value, label]) => { values.add(value); return h(doc, 'option', { value, text: label }); };
  select.replaceChildren(...entries.map(e => (Array.isArray(e) ? option(e) : h(doc, 'optgroup', { label: e.group }, e.options.map(option)))));
  select.value = values.has(previous) ? previous : fallback;
  return select.value;
}

/** Card with a title, a body and optional extra nodes (an action button). */
export function emptyCard(doc, title, body, ...extra) {
  return h(doc, 'div', { class: 'card empty' }, h(doc, 'strong', { text: title }), body ? h(doc, 'p', { text: body }) : null, ...extra);
}

export const formatDateTime = iso => new Date(iso).toLocaleString();
export const formatShort = iso => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

const SVG_NS = 'http://www.w3.org/2000/svg';

/** SVG counterpart of h(): s(doc, 'circle', { r: 4, class, dataset }, ...children). */
export function s(doc, tag, props = {}, ...children) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'text') node.textContent = value;
    else if (key === 'dataset') { for (const [k, v] of Object.entries(value)) if (v !== null && v !== undefined) node.dataset[k] = String(v); }
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

/**
 * Stable comparison key of validated data. The observation time changes on
 * every read and is ignored, so an identical refresh leaves the DOM alone.
 */
export const signature = value => JSON.stringify(value, (key, v) => (key === 'observedAt' ? undefined : v));

/** Runs `render` only when `key` differs from the previous call. */
export function memo() {
  let last;
  const run = (key, render) => {
    if (key === last) return false;
    last = key;
    render();
    return true;
  };
  run.reset = () => { last = undefined; };
  return run;
}

/** A small chip; `dataset` keys become data-* attributes. */
export const chip = (doc, text, dataset = {}, extraClass = '') => h(doc, 'span', { class: `chip ${extraClass}`.trim(), dataset, text });

/** Definition list from [term, value] pairs; null values are skipped. */
export const fields = (doc, rows) => h(doc, 'dl', { class: 'fields' },
  rows.filter(r => r && r[1] !== null && r[1] !== undefined).map(([k, v]) => [h(doc, 'dt', { text: k }), h(doc, 'dd', {}, typeof v === 'string' ? h(doc, 'span', { text: v }) : v)]));
