// Safe Markdown rendering for untrusted text (vault notes, graph reports,
// memory bodies, report and handoff packages).
//
// The renderer builds DOM nodes and sets text only through textContent, so
// raw HTML in a note (<script>, <img onerror>, <iframe>…) is shown as literal
// text and never interpreted. Images are never loaded (their alternative text
// is shown), external links are never followed (label and address are shown
// as text) and only links that resolve to a note inside the same vault become
// buttons, handled by the caller. Output is bounded in blocks and nesting.
import { h } from './dom.mjs';

const MAX_BLOCKS = 1500;
const MAX_DEPTH = 3;

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+.-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const FRONTMATTER = /^---\s*$/;

/**
 * Renders `source` into an array of nodes.
 * resolveLink(target) returns a vault-relative note path or null; onOpen is
 * implied by the returned buttons (data-action="open-note", data-note=path).
 */
export function renderMarkdown(doc, source, { resolveLink = () => null, depth = 0 } = {}) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  // A leading YAML front matter block is metadata, not content.
  if (depth === 0 && FRONTMATTER.test(lines[0] ?? '')) {
    const end = lines.findIndex((l, j) => j > 0 && FRONTMATTER.test(l));
    if (end > 0) i = end + 1;
  }
  const inl = text => inline(doc, text, resolveLink, 0);
  const startsBlock = l => FENCE.test(l) || HEADING.test(l) || RULE.test(l) || QUOTE.test(l) || ITEM.test(l);

  while (i < lines.length && out.length < MAX_BLOCKS) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const body = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i += 1;
      out.push(h(doc, 'pre', { class: 'md-code' }, h(doc, 'code', { text: body.join('\n'), dataset: { lang: fence[2] || null } })));
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      // Note headings are nested below the panel's own headings (h4 to h6).
      out.push(h(doc, `h${Math.min(6, heading[1].length + 3)}`, { class: 'md-heading' }, inl(heading[2])));
      i += 1;
      continue;
    }

    if (RULE.test(line)) { out.push(h(doc, 'hr')); i += 1; continue; }

    if (QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(lines[i++].replace(QUOTE, ''));
      out.push(depth < MAX_DEPTH
        ? h(doc, 'blockquote', {}, renderMarkdown(doc, body.join('\n'), { resolveLink, depth: depth + 1 }))
        : h(doc, 'blockquote', {}, h(doc, 'p', { text: body.join(' ') })));
      continue;
    }

    if (ITEM.test(line)) {
      const ordered = /\d/.test(ITEM.exec(line)[2]);
      const items = [];
      while (i < lines.length) {
        const m = ITEM.exec(lines[i]);
        if (m && /\d/.test(m[2]) === ordered) { items.push(m[3]); i += 1; continue; }
        // Indented continuation lines belong to the previous item.
        if (items.length && /^\s{2,}\S/.test(lines[i]) && !ITEM.test(lines[i])) { items[items.length - 1] += ` ${lines[i].trim()}`; i += 1; continue; }
        break;
      }
      out.push(h(doc, ordered ? 'ol' : 'ul', { class: 'md-list' }, items.map(text => h(doc, 'li', {}, inl(text)))));
      continue;
    }

    if (line.includes('|') && TABLE_RULE.test(lines[i + 1] ?? '')) {
      const cells = l => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      out.push(h(doc, 'div', { class: 'md-table' }, h(doc, 'table', {},
        h(doc, 'thead', {}, h(doc, 'tr', {}, head.map(c => h(doc, 'th', {}, inl(c))))),
        h(doc, 'tbody', {}, rows.slice(0, 500).map(r => h(doc, 'tr', {}, r.map(c => h(doc, 'td', {}, inl(c)))))))));
      continue;
    }

    const para = [];
    while (i < lines.length && lines[i].trim() && !(para.length && startsBlock(lines[i]))) para.push(lines[i++].trim());
    out.push(h(doc, 'p', { class: 'md-p' }, inl(para.join(' '))));
  }
  return out;
}

// Inline syntax, in priority order: code, image, wikilink, link, autolink,
// strong, emphasis. Everything else is literal text.
// Link targets may contain one level of balanced parentheses, as in Markdown.
const TARGET = '((?:[^()\\s]|\\([^()\\s]*\\))+)';
const INLINE = new RegExp([
  '(`+)([\\s\\S]*?[^`])\\1(?!`)',                                   // 1-2 inline code
  '!\\[([^\\]]*)\\]\\(' + TARGET + '?(?:\\s+"[^"]*")?\\)',          // 3-4 image (never loaded)
  '\\[\\[([^\\]|#]+)(?:#[^\\]|]*)?(?:\\|([^\\]]+))?\\]\\]',         // 5-6 wikilink and alias
  '\\[([^\\]]+)\\]\\(' + TARGET + '(?:\\s+"[^"]*")?\\)',            // 7-8 link
  '(https?:\\/\\/[^\\s<>()]+[^\\s<>().,;:!?])',                     // 9 bare URL
  '\\*\\*([^*]+)\\*\\*', '__([^_]+)__',                             // 10-11 strong
  '\\*([^*\\s][^*]*)\\*', '(?<![\\w])_([^_\\s][^_]*)_(?![\\w])'      // 12-13 emphasis
].join('|'), 'g');

function inline(doc, text, resolveLink, depth) {
  const nodes = [];
  let last = 0;
  const matches = [...text.matchAll(INLINE)];
  for (const m of matches) {
    if (m.index > last) nodes.push(doc.createTextNode(text.slice(last, m.index)));
    last = m.index + m[0].length;
    const nested = value => (depth < MAX_DEPTH ? inline(doc, value, resolveLink, depth + 1) : [doc.createTextNode(value)]);
    if (m[1]) nodes.push(h(doc, 'code', { text: m[2] }));
    else if (m[3] !== undefined) nodes.push(h(doc, 'span', { class: 'md-image', text: m[3] || m[4] || '' }));
    else if (m[5]) nodes.push(link(doc, m[5].trim(), m[6] ?? m[5].trim(), resolveLink));
    else if (m[7]) nodes.push(link(doc, m[8], m[7], resolveLink));
    else if (m[9]) nodes.push(h(doc, 'span', { class: 'md-url', text: m[9] }));
    else if (m[10] || m[11]) nodes.push(h(doc, 'strong', {}, nested(m[10] ?? m[11])));
    else if (m[12] || m[13]) nodes.push(h(doc, 'em', {}, nested(m[12] ?? m[13])));
  }
  if (last < text.length) nodes.push(doc.createTextNode(text.slice(last)));
  return nodes;
}

function link(doc, target, label, resolveLink) {
  const note = /^[a-z][a-z0-9+.-]*:/i.test(target) ? null : resolveLink(target);
  if (note) return h(doc, 'button', { type: 'button', class: 'link-inline', dataset: { action: 'open-note', note }, text: label });
  // Not followed: the label and, when different, the address are shown as text.
  return h(doc, 'span', { class: 'md-link' }, h(doc, 'span', { text: label }), label !== target ? h(doc, 'code', { class: 'md-href', text: target }) : null);
}
