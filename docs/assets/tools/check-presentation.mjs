// Checks the presentation layer of the repository: README, showcase, docs
// index and assets. Read-only; exits 1 on any problem.
//
//   node docs/assets/tools/check-presentation.mjs
//   PRESENTATION_DENYLIST=~/private-terms.txt node docs/assets/tools/check-presentation.mjs
//
// - SVGs are well-formed XML with a root <svg>, a viewBox, a <title> and a <desc>.
// - Every relative link and image in the presentation files points at a file.
// - Every <img> and Markdown image has alternative text.
// - Mermaid blocks are closed and start with a known diagram type.
// - Asset sizes stay within the budgets below.
// - No home paths, raw session ids or e-mail addresses appear in the
//   presentation files or in the text of the SVGs, nor any term of the
//   optional deny-list: a file outside the repository, named by
//   PRESENTATION_DENYLIST, with one term per line (for example the names of
//   private projects that must not reach a screenshot caption). The terms are
//   never committed and are not printed.
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const problems = [];
const note = (file, msg) => problems.push(`${file}: ${msg}`);

const PRESENTATION = ['README.md', 'docs/SHOWCASE.md', 'docs/README.md', 'docs/assets/README.md'];
const BUDGET = { '.svg': 64 * 1024, '.png': 900 * 1024 };
// Strings that must never appear in presentation files (machine paths,
// identifiers, the deny-list terms).
const escape = term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Word boundaries only at the ends that are word characters: "Acme-" also
// matches before a space, while "Lab" still does not match "Label".
const termPattern = term => new RegExp(`${/^\w/.test(term) ? '\\b' : ''}${escape(term)}${/\w$/.test(term) ? '\\b' : ''}`, 'i');
const denied = process.env.PRESENTATION_DENYLIST
  ? readFileSync(process.env.PRESENTATION_DENYLIST, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  : [];
const PRIVATE = [
  [/\/Users\/[a-z0-9._-]+/i, 'home path'],
  [/\/var\/folders\//, 'temporary path'],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, 'UUID'],
  [/\b[\w.+-]+@[\w-]+\.[\w.]+\b/, 'e-mail address'],
  ...denied.map((term, i) => [termPattern(term), `deny-list term #${i + 1}`]),
  [/\bs_[0-9a-f]{12}\b/, 'session pseudonym']
];

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

// Assets.
const assets = walk(join(root, 'docs/assets')).filter(f => /\.(svg|png)$/.test(f));
for (const file of assets) {
  const rel = file.slice(root.length + 1);
  const size = statSync(file).size;
  const ext = file.slice(file.lastIndexOf('.'));
  if (size > BUDGET[ext]) note(rel, `${(size / 1024).toFixed(0)} KiB exceeds the ${BUDGET[ext] / 1024} KiB budget`);
  if (ext === '.svg') {
    const text = readFileSync(file, 'utf8');
    const doc = new JSDOM(text, { contentType: 'image/svg+xml' }).window.document;
    if (doc.querySelector('parsererror')) note(rel, 'not well-formed XML');
    const svg = doc.documentElement;
    if (!svg || svg.tagName !== 'svg') note(rel, 'root element is not <svg>');
    else {
      if (!svg.getAttribute('viewBox')) note(rel, 'no viewBox');
      if (!svg.querySelector(':scope > title')) note(rel, 'no <title>');
      if (!svg.querySelector(':scope > desc')) note(rel, 'no <desc>');
      if (/<script|<foreignObject|xlink:href="http|href="http/.test(text)) note(rel, 'scripts, foreign objects or external references');
    }
    for (const [re, what] of PRIVATE) if (re.test(text)) note(rel, `contains a ${what}`);
  }
}

// Presentation Markdown.
for (const relFile of PRESENTATION) {
  const file = join(root, relFile);
  if (!existsSync(file)) { note(relFile, 'missing'); continue; }
  const text = readFileSync(file, 'utf8');
  const base = dirname(file);
  for (const [re, what] of PRIVATE) if (re.test(text)) note(relFile, `contains a ${what}`);
  // Links and images: Markdown and HTML.
  const refs = [];
  for (const m of text.matchAll(/!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) refs.push({ target: m[2], alt: m[1], image: m[0].startsWith('!') });
  for (const m of text.matchAll(/<img\b([^>]*)>/g)) {
    if (!m[1].trim()) continue; // the literal "<img>" in prose
    const src = /src="([^"]+)"/.exec(m[1])?.[1];
    const alt = /alt="([^"]*)"/.exec(m[1])?.[1];
    refs.push({ target: src, alt, image: true, html: true });
  }
  for (const m of text.matchAll(/<source\b[^>]*srcset="([^"]+)"/g)) refs.push({ target: m[1], alt: 'source', image: true });
  for (const m of text.matchAll(/<a\b[^>]*href="([^"]+)"/g)) refs.push({ target: m[1], alt: 'a', image: false });
  for (const r of refs) {
    if (!r.target) { note(relFile, 'an <img> without src'); continue; }
    if (r.image && !r.alt) note(relFile, `image without alternative text: ${r.target}`);
    if (/^(https?:|mailto:)/.test(r.target)) continue;
    const [path, anchor] = r.target.split('#');
    if (path) {
      const abs = resolve(base, path);
      if (!existsSync(abs)) note(relFile, `broken link: ${r.target}`);
      else if (anchor && abs.endsWith('.md') && !hasAnchor(readFileSync(abs, 'utf8'), anchor)) note(relFile, `missing anchor: ${r.target}`);
    } else if (anchor && !hasAnchor(text, anchor)) note(relFile, `missing anchor: #${anchor}`);
  }
  // Mermaid blocks.
  const fences = text.split('```');
  if (fences.length % 2 === 0) note(relFile, 'an unclosed code fence');
  for (let i = 1; i < fences.length; i += 2) {
    const [lang, ...body] = fences[i].split('\n');
    if (lang.trim() !== 'mermaid') continue;
    const first = body.find(l => l.trim())?.trim() ?? '';
    if (!/^(flowchart|graph|sequenceDiagram|stateDiagram|classDiagram)\b/.test(first)) note(relFile, `mermaid block starts with "${first}"`);
    const src = body.join('\n');
    if (/subgraph\s+\w+\s*$/.test(src)) note(relFile, 'mermaid subgraph without a label');
    const opened = (src.match(/\bsubgraph\b/g) ?? []).length;
    const closed = (src.match(/^\s*end\s*$/gm) ?? []).length;
    if (opened !== closed) note(relFile, `mermaid: ${opened} subgraph(s), ${closed} end(s)`);
    for (const line of body) if (/<|>(?!>)/.test(line.replace(/-->|-->|->>|-->>|\.->/g, '')) && !/^\s*%%/.test(line) && /[<>]/.test(line.replace(/--?>>?|\.->|<--/g, ''))) {
      // angle brackets inside labels break the GitHub renderer
      if (/["']/.test(line) && /<[a-z]/i.test(line)) note(relFile, `mermaid line with an HTML tag: ${line.trim()}`);
    }
  }
}

function hasAnchor(markdown, anchor) {
  const slugs = new Set();
  for (const m of markdown.matchAll(/^#{1,6}\s+(.+?)\s*$/gm)) {
    const slug = m[1].toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
    slugs.add(slug);
  }
  for (const m of markdown.matchAll(/<a\b[^>]*name="([^"]+)"/g)) slugs.add(m[1]);
  return slugs.has(anchor.toLowerCase());
}

if (problems.length) {
  console.error(problems.map(p => `✗ ${p}`).join('\n'));
  process.exit(1);
}
console.log(`ok · ${assets.length} assets · ${PRESENTATION.length} presentation files · ${denied.length} deny-list terms`);
