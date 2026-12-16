// Unit tests of the view's safe Markdown renderer (ui/markdown.mjs) and the
// graph layout and bounds (ui/graph.mjs). DOM from jsdom; no host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { renderMarkdown } from '../ui/markdown.mjs';
import { GRAPH_MAX_EDGES, GRAPH_MAX_NODES, VIEW_H, VIEW_W, boundGraph, layoutGraph } from '../ui/graph.mjs';

const doc = new JSDOM('<!doctype html><body></body>').window.document;
const render = (text, opts) => {
  const box = doc.createElement('div');
  box.append(...renderMarkdown(doc, text, opts));
  return box;
};

test('markdown: headings, paragraphs, lists, quotes, code, tables and inline styles become DOM nodes', () => {
  const box = render([
    '---', 'title: hidden', '---',
    '# Title', '', 'Some *emphasis*, **strong** and `code`.', 'Same paragraph.', '',
    '- one', '- two', '  continued', '', '1. first', '2. second', '', '> quoted **text**', '', '```js', 'const a = "<b>";', '```', '',
    '| A | B |', '| --- | --- |', '| 1 | 2 |', '', '---', '![diagram](img.png)'
  ].join('\n'));
  assert.equal(box.querySelector('h4').textContent, 'Title', 'note headings are nested below panel headings');
  assert.doesNotMatch(box.textContent, /hidden/, 'front matter is not content');
  const p = box.querySelector('p');
  assert.equal(p.querySelector('em').textContent, 'emphasis');
  assert.equal(p.querySelector('strong').textContent, 'strong');
  assert.equal(p.querySelector('code').textContent, 'code');
  assert.match(p.textContent, /code\. Same paragraph\./);
  assert.deepEqual([...box.querySelectorAll('ul li')].map(li => li.textContent), ['one', 'two continued']);
  assert.deepEqual([...box.querySelectorAll('ol li')].map(li => li.textContent), ['first', 'second']);
  assert.equal(box.querySelector('blockquote strong').textContent, 'text');
  assert.equal(box.querySelector('pre code').textContent, 'const a = "<b>";');
  assert.equal(box.querySelector('pre code').dataset.lang, 'js');
  assert.deepEqual([...box.querySelectorAll('th')].map(c => c.textContent), ['A', 'B']);
  assert.equal(box.querySelectorAll('hr').length, 1);
  assert.equal(box.querySelector('img'), null, 'images are never loaded');
  assert.equal(box.querySelector('.md-image').textContent, 'diagram');
});

test('markdown: raw HTML, scripts, event handlers and javascript: links stay inert text', () => {
  const box = render('<script>alert(1)</script>\n\n<img src=x onerror=alert(2)> <a href="javascript:alert(3)">x</a>\n\n[go](javascript:alert(4)) <iframe src="//evil"></iframe>');
  for (const tag of ['script', 'img', 'a', 'iframe']) assert.equal(box.querySelector(tag), null, `no <${tag}>`);
  assert.match(box.textContent, /<script>alert\(1\)<\/script>/);
  assert.match(box.textContent, /<img src=x onerror=alert\(2\)>/);
  assert.equal(box.querySelector('.md-href').textContent, 'javascript:alert(4)');
  for (const el of box.querySelectorAll('*')) assert.deepEqual(el.getAttributeNames().filter(a => /^on|^href$|^src$/.test(a)), []);
});

test('markdown: only links that resolve inside the vault become navigation buttons', () => {
  const resolveLink = target => ({ Decisions: 'Decisions.md', 'notes/a.md': 'notes/a.md' })[target] ?? null;
  const box = render('See [[Decisions|the log]], [A](notes/a.md), [[Missing]] and https://example.com/page.', { resolveLink });
  const buttons = [...box.querySelectorAll('[data-action=open-note]')];
  assert.deepEqual(buttons.map(b => [b.dataset.note, b.textContent]), [['Decisions.md', 'the log'], ['notes/a.md', 'A']]);
  assert.match(box.textContent, /Missing/);
  assert.equal(box.querySelector('.md-url').textContent, 'https://example.com/page');
  // Schemes are never resolved as notes.
  const external = render('[x](https://example.com)', { resolveLink: () => 'should-not-be-used.md' });
  assert.equal(external.querySelector('[data-action=open-note]'), null);
});

test('markdown: output is bounded for very large or deeply nested input', () => {
  const box = render(Array.from({ length: 5000 }, (_, i) => `line ${i}\n`).join('\n'));
  assert.ok(box.children.length <= 1500);
  const nested = render('>'.repeat(50) + ' deep');
  assert.ok(nested.querySelectorAll('blockquote').length <= 5);
  const started = Date.now();
  const pathological = render(['*a'.repeat(5000), '`'.repeat(4000) + 'x', '[a]('.repeat(3000), '_b'.repeat(5000)].join('\n\n'));
  assert.ok(Date.now() - started < 2000, 'no catastrophic backtracking');
  assert.ok(pathological.textContent.length > 20000, 'text is kept');
});

test('graph: bounds keep at most 200 nodes and 400 edges, only between kept nodes, without duplicates or loops', () => {
  const nodes = Array.from({ length: 260 }, (_, i) => ({ id: `n${i % 250}`, label: `n${i}` }));
  const edges = Array.from({ length: 600 }, (_, i) => ({ source: `n${i % 250}`, target: `n${(i * 3) % 250}`, relation: 'r' }));
  const g = boundGraph(nodes, edges);
  assert.equal(g.nodes.length, GRAPH_MAX_NODES);
  assert.equal(new Set(g.nodes.map(n => n.id)).size, GRAPH_MAX_NODES);
  assert.ok(g.edges.length <= GRAPH_MAX_EDGES);
  const ids = new Set(g.nodes.map(n => n.id));
  for (const e of g.edges) assert.ok(ids.has(e.source) && ids.has(e.target) && e.source !== e.target);
});

test('graph: the force layout is deterministic, inside the view box, separates nodes and pins the focus at the center', () => {
  const nodes = Array.from({ length: 120 }, (_, i) => ({ id: `node-${i}` }));
  const edges = nodes.slice(1).map((n, i) => ({ source: n.id, target: nodes[Math.floor(i / 3)].id }));
  const started = Date.now();
  const a = layoutGraph(nodes, edges);
  const elapsed = Date.now() - started;
  const b = layoutGraph(nodes, edges);
  assert.deepEqual([...a], [...b], 'same input, same picture');
  assert.ok(elapsed < 2000, `layout is fast (${elapsed} ms)`);
  for (const { x, y } of a.values()) assert.ok(x >= 0 && x <= VIEW_W && y >= 0 && y <= VIEW_H);
  let close = 0;
  const pts = [...a.values()];
  for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) if (Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y) < 2) close += 1;
  assert.ok(close < 5, 'nodes do not collapse onto each other');
  const pinned = layoutGraph(nodes, edges, { pinned: 'node-7' });
  assert.deepEqual(pinned.get('node-7'), { x: VIEW_W / 2, y: VIEW_H / 2 });
  assert.deepEqual([...layoutGraph([], [])], []);
  assert.deepEqual(layoutGraph([{ id: 'solo' }], []).get('solo'), { x: VIEW_W / 2, y: VIEW_H / 2 });
});
