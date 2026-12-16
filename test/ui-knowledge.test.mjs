// Behavioral tests of the Knowledge panel (v1.0): Graphify status, refresh
// with confirmation, summary, search, node detail, dependencies, path finder,
// the bounded SVG graph with its keyboard alternative, and the vault browser
// with safe Markdown rendering of untrusted notes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { strings, t } from '../i18n/en.mjs';
import { VERSION } from './ui-host.mjs';
import { EVIL_NOTE, graphFixture } from './ui-fixtures/backend.mjs';
import { action, active, assertCleanText, callsOf, emptyReason, openPanel, optionKeys, optionsIn, tick, waitFor } from './ui-fixtures/helpers.mjs';

const V = strings.knowledge.view;
const knowledgeCalls = backend => backend.named('workspace_knowledge').map(c => c.args);

async function openGraph(options = {}) {
  const r = await openPanel({ tab: 'knowledge', ...options });
  await waitFor(() => r.h.$('kn-status').querySelector('[data-graph]'), { message: 'graph status' });
  return r;
}

test('knowledge: graph status with the stale badge and artifact presence; refresh only when available and only after confirmation', async () => {
  const { h, backend } = await openGraph();
  try {
    assert.deepEqual(knowledgeCalls(backend)[0], { project: 'woodland', view: 'summary', depth: 1, limit: 50 });
    const status = h.$('kn-status');
    assert.equal(status.querySelector('[data-graph]').textContent, V.status.state.available);
    assert.equal(status.querySelector('[data-stale]').textContent, V.status.stale);
    assert.match(status.textContent, new RegExp(t('knowledge.view.status.countsValue', { nodes: 9, edges: 7, communities: 3 })));
    assert.equal(h.$('knowledge').querySelectorAll('.knowledge-row').length, 3, 'artifact presence from the session monitor is kept');
    assert.equal(h.$('kn-tab-graph').getAttribute('aria-selected'), 'true');
    h.click(action(h, 'kn-status', 'refresh-graph'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.status.refreshTitle);
    h.dialog.cancel();
    await tick(20);
    assert.equal(backend.named('workspace_knowledge_refresh').length, 0, 'the app-only refresh needs a confirmation');
    h.click(action(h, 'kn-status', 'refresh-graph'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_knowledge_refresh');
    assert.deepEqual(backend.named('workspace_knowledge_refresh')[0].args, { project: 'woodland' });
    await waitFor(() => h.$('kn-status').querySelector('[data-stale]')?.dataset.stale === 'false', { message: 'fresh after refresh' });
    assert.equal(h.text('message'), V.status.refreshResult.completed);
  } finally { await h.close(); }
  // Without refreshAvailable there is no refresh button, only an explanation.
  const { h: h2 } = await openGraph({ backend: { refreshAvailable: false } });
  try {
    assert.equal(action(h2, 'kn-status', 'refresh-graph'), null);
    assert.ok(h2.$('kn-status').querySelector('[data-note=refresh-unavailable]'));
  } finally { await h2.close(); }
  // A missing graph explains itself.
  const { h: h3 } = await openGraph({ backend: { graphState: 'missing' } });
  try {
    assert.equal(h3.$('kn-status').querySelector('[data-note]').dataset.note, 'missing');
    assert.match(h3.text('kn-status'), new RegExp(V.status.notes.missing));
  } finally { await h3.close(); }
});

test('knowledge: summary with hubs, communities, kinds, relations and the report excerpt rendered as inert text', async () => {
  const { h } = await openGraph();
  try {
    await waitFor(() => h.$('kn-summary').querySelector('[data-md=graph-report]'), { message: 'summary' });
    const summary = h.$('kn-summary');
    assert.equal(summary.querySelectorAll('[data-action=focus-node]').length, 5, 'hubs');
    assert.ok([...summary.querySelectorAll('[data-action=community]')].some(b => b.textContent === t('knowledge.view.summary.community', { label: 'Parsing', size: 3 })));
    assert.match(summary.textContent, /imports: 5/);
    const report = summary.querySelector('[data-md=graph-report]');
    assert.equal(report.querySelector('script'), null, 'no script element from the report');
    assert.match(report.textContent, /<script>window\.__pwned = true<\/script>/);
    assert.equal(h.window.__pwned, undefined);
    assert.equal(report.querySelector('strong').textContent, 'parser.mjs');
  } finally { await h.close(); }
});

test('knowledge: search, node detail with neighbors, dependencies, dependents and the path finder', async () => {
  const { h, backend } = await openGraph();
  try {
    h.fillIn(h.$('kn-query'), 'parser');
    h.submit(h.$('kn-search-form'));
    await waitFor(() => optionsIn(h, 'kn-nodes').length === 1, { message: 'search results' });
    assert.deepEqual(knowledgeCalls(backend).at(-1), { project: 'woodland', view: 'search', query: 'parser', depth: 1, limit: 200 });
    assert.equal(h.text('kn-view-title'), t('knowledge.view.views.search', { query: 'parser', count: 1 }));
    // Keyboard alternative to the SVG: the node list is a listbox; Enter focuses the node.
    const option = optionsIn(h, 'kn-nodes')[0];
    option.focus();
    h.key(option, 'Enter');
    await waitFor(() => h.$('kn-detail').querySelector('[data-node=n-parser]'), { message: 'node detail' });
    assert.deepEqual(knowledgeCalls(backend).at(-1), { project: 'woodland', view: 'node', node: 'n-parser', depth: 1, limit: 200 });
    const detail = h.$('kn-detail');
    assert.match(detail.textContent, /src\/parser\.mjs:L1/);
    const neighbors = [...detail.querySelectorAll('.neighbors [data-action=focus-node]')].map(b => b.dataset.node).sort();
    assert.deepEqual(neighbors, ['n-ast', 'n-lexer', 'n-loader']);
    assert.equal(h.$('kn-canvas').querySelector('svg .node.focus').dataset.id, 'n-parser', 'the focused node is highlighted');
    h.click(action(h, 'kn-detail', 'dependencies'));
    await waitFor(() => knowledgeCalls(backend).at(-1).view === 'dependencies');
    assert.deepEqual(knowledgeCalls(backend).at(-1), { project: 'woodland', view: 'dependencies', node: 'n-parser', depth: 2, limit: 200 });
    await waitFor(() => optionKeys(h, 'kn-nodes').sort().join() === 'n-ast,n-lexer,n-parser', { message: 'dependencies' });
    h.click(optionsIn(h, 'kn-nodes').find(o => o.dataset.key === 'n-parser'));
    await waitFor(() => h.$('kn-detail').querySelector('[data-node=n-parser]'));
    h.click(action(h, 'kn-detail', 'dependents'));
    await waitFor(() => knowledgeCalls(backend).at(-1).view === 'dependents');
    await waitFor(() => optionKeys(h, 'kn-nodes').sort().join() === 'n-cli,n-loader,n-parser', { message: 'dependents (depth 2)' });
    // Path finder: the ends come from node details, then "Find path".
    h.click(optionsIn(h, 'kn-nodes').find(o => o.dataset.key === 'n-cli'));
    await waitFor(() => h.$('kn-detail').querySelector('[data-node=n-cli]'));
    h.click(h.$('kn-detail').querySelector('.neighbors [data-node=n-docs]'));
    await waitFor(() => h.$('kn-detail').querySelector('[data-node=n-docs]'));
    h.click(action(h, 'kn-detail', 'path-from'));
    assert.equal(h.$('kn-from').value, 'n-docs');
    assert.equal(active(h), h.$('kn-to'));
    h.fillIn(h.$('kn-to'), 'n-lexer');
    h.submit(h.$('kn-path-form'));
    await waitFor(() => knowledgeCalls(backend).at(-1).view === 'path');
    assert.deepEqual(knowledgeCalls(backend).at(-1), { project: 'woodland', view: 'path', node: 'n-docs', target: 'n-lexer', depth: 1, limit: 50 });
    await waitFor(() => optionsIn(h, 'kn-nodes').length === 5, { message: 'path nodes' });
    assert.deepEqual(optionKeys(h, 'kn-nodes'), ['n-docs', 'n-cli', 'n-loader', 'n-parser', 'n-lexer'], 'the path is listed in order');
    assert.deepEqual(optionsIn(h, 'kn-nodes').map(o => o.querySelector('.step').textContent), ['1', '2', '3', '4', '5']);
    assert.equal(h.text('kn-view-title'), t('knowledge.view.views.path', { steps: 5 }));
    assert.equal(h.$('kn-canvas').querySelectorAll('.edge.on-path').length, 4, 'path edges are highlighted');
    assertCleanText(h);
  } finally { await h.close(); }
});

test('knowledge: the SVG graph is bounded to the contract limits, stable, pannable, zoomable and clickable', async () => {
  const big = graphFixture({ big: true });
  const { h, backend } = await openGraph({
    backend: {
      bigGraph: true,
      overrides: {
        workspace_knowledge: args => ({
          project: 'woodland', projectLabel: 'Woodland', observedAt: new Date().toISOString(), app: { name: 'agent-workspace', version: VERSION },
          graph: { state: 'available', generator: 'graphify', version: null, builtAt: null, ageHours: null, stale: false, nodes: 200, edges: 400, communities: 9, refreshAvailable: false },
          view: args.view, summary: null, path: null, truncated: true,
          nodes: args.view === 'summary' ? [] : big.nodes, edges: args.view === 'summary' ? [] : big.edges
        })
      }
    }
  });
  try {
    h.click(h.$('kn-summary-btn'));
    await waitFor(() => h.$('kn-canvas').querySelector('svg'), { message: 'svg' });
    const svg = h.$('kn-canvas').querySelector('svg');
    assert.equal(svg.getAttribute('role'), 'img');
    assert.equal(svg.getAttribute('aria-label'), V.graph.label);
    assert.equal(svg.querySelectorAll('.node').length, 200, 'at most 200 nodes');
    assert.ok(svg.querySelectorAll('.edge').length <= 400, 'at most 400 edges');
    assert.equal(svg.querySelectorAll('.labels text').length, 0, 'large subgraphs are not cluttered with labels');
    assert.match(h.$('kn-view-title').textContent, /bounded view/, 'a cut view says so next to the drawing');
    for (const node of svg.querySelectorAll('.node')) {
      const [, x, y] = /translate\(([\d.]+) ([\d.]+)\)/.exec(node.getAttribute('transform')).map(Number);
      assert.ok(x >= 0 && x <= 640 && y >= 0 && y <= 400, 'inside the view box');
    }
    assert.equal(optionsIn(h, 'kn-nodes').length, 60, 'the keyboard list is paged');
    h.click(action(h, 'kn-nodes', 'more-nodes'));
    assert.equal(optionsIn(h, 'kn-nodes').length, 120);
    assert.equal(h.$('kn-canvas').querySelector('svg'), svg, 'paging the list does not redraw the graph');
    assert.match(h.text('kn-nodes'), new RegExp(V.graph.truncated.replace(/[()]/g, '.')));
    // Pan and zoom.
    const viewport = () => svg.querySelector('.viewport').getAttribute('transform');
    const start = viewport();
    h.click(h.$('kn-zoom-in'));
    assert.notEqual(viewport(), start);
    h.click(h.$('kn-zoom-reset'));
    assert.equal(viewport(), start);
    svg.focus();
    h.key(svg, 'ArrowLeft');
    assert.match(viewport(), /^translate\(40\.0 0\.0\)/);
    h.key(svg, '0');
    assert.equal(viewport(), start);
    // A click on a node focuses it (node view).
    const calls = knowledgeCalls(backend).length;
    h.click(svg.querySelector('.node[data-id=big7] circle'));
    await waitFor(() => knowledgeCalls(backend).length === calls + 1);
    assert.deepEqual(knowledgeCalls(backend).at(-1), { project: 'woodland', view: 'node', node: 'big7', depth: 1, limit: 200 });
    // The focus label is drawn in the label layer, above every node (v1.0 host acceptance).
    const label = await waitFor(() => h.$('kn-canvas').querySelector('.labels text.focus'), { message: 'focus label' });
    assert.equal(label.dataset.id, 'big7');
    const layers = [...h.$('kn-canvas').querySelector('.viewport').children].map(g => g.getAttribute('class'));
    assert.deepEqual(layers, ['edges', 'nodes', 'labels']);
    assert.equal(label.parentElement.lastElementChild, label, 'the focus label comes last');
  } finally { await h.close(); }
});

test('vault: status, search, recent, tags and the note view with links and backlinks', async () => {
  const { h, backend } = await openPanel({ tab: 'knowledge' });
  try {
    h.click(h.$('kn-tab-vault'));
    assert.equal(h.$('kn-vault').hidden, false);
    assert.equal(h.$('kn-graph').hidden, true);
    await waitFor(() => optionsIn(h, 'vault-list').length === 3, { message: 'vault summary' });
    assert.deepEqual(backend.named('workspace_vault')[0].args, { project: 'woodland', view: 'summary', limit: 20 });
    assert.equal(h.$('vault-status').querySelector('[data-vault]').textContent, V.vault.state.available);
    h.fillIn(h.$('vault-query'), 'sqlite');
    h.submit(h.$('vault-search-form'));
    await waitFor(() => optionKeys(h, 'vault-list').join() === 'Decisions.md', { message: 'search' });
    h.click(h.$('vault-tags'));
    await waitFor(() => h.$('vault-list').querySelector('[data-list=tags]'), { message: 'tags' });
    h.click(h.$('vault-list').querySelector('[data-action=tag][data-tag=plan]'));
    await waitFor(() => optionsIn(h, 'vault-list').length === 2, { message: 'tag search' });
    assert.equal(backend.named('workspace_vault').at(-1).args.query, '#plan');
    h.click(h.$('vault-recent'));
    await waitFor(() => backend.named('workspace_vault').at(-1).args.view === 'recent');
    await waitFor(() => optionsIn(h, 'vault-list').length === 3);
    h.click(optionsIn(h, 'vault-list').find(o => o.dataset.key === 'Plan.md'));
    await waitFor(() => h.text('vault-note-title') === 'Plan', { message: 'note' });
    const body = h.$('vault-note-body');
    assert.equal(body.querySelector('.md-heading').textContent, 'Plan');
    assert.deepEqual([...body.querySelectorAll('.md-list li')].map(li => li.textContent), ['First step', 'Second step']);
    // An in-vault wikilink is a navigation button; an external link is shown, never followed.
    const wikilink = body.querySelector('.note-content [data-action=open-note][data-note="Decisions.md"]');
    assert.equal(wikilink.textContent, 'Decisions');
    assert.equal(body.querySelector('.note-content a'), null, 'no anchors at all');
    assert.equal(body.querySelector('.md-link .md-href').textContent, 'https://example.com/x');
    h.click(wikilink);
    await waitFor(() => h.text('vault-note-title') === 'Decisions', { message: 'linked note' });
    const backlink = h.$('vault-note-body').querySelector('[data-action=open-note][data-note="Plan.md"]');
    assert.ok(backlink, 'backlinks navigate too');
    h.click(backlink);
    await waitFor(() => h.text('vault-note-title') === 'Plan');
    h.key(h.$('vault-note-title'), 'Escape');
    assert.equal(h.$('vault-note').hidden, true);
    assertCleanText(h);
  } finally { await h.close(); }
});

test('vault: script and HTML injection in a note is rendered inert', async () => {
  const { h } = await openPanel({ tab: 'knowledge' });
  try {
    h.click(h.$('kn-tab-vault'));
    await waitFor(() => optionsIn(h, 'vault-list').length === 3);
    h.click(optionsIn(h, 'vault-list').find(o => o.dataset.key === EVIL_NOTE));
    await waitFor(() => h.text('vault-note-title') === 'Untrusted', { message: 'evil note' });
    const content = h.$('vault-note-body').querySelector('.note-content');
    for (const tag of ['script', 'img', 'iframe', 'b', 'a']) assert.equal(content.querySelector(tag), null, `no <${tag}> element`);
    assert.match(content.textContent, /<script>window\.__pwned = true<\/script>/);
    assert.match(content.textContent, /<img src="x" onerror="window\.__pwned = true">/);
    assert.match(content.textContent, /<iframe src="https:\/\/evil\.example"><\/iframe>/);
    assert.equal(content.querySelector('pre code').textContent.trim(), '<iframe src="https://evil.example"></iframe>');
    // The javascript: link is shown as text, not as a button or a link.
    const link = [...content.querySelectorAll('.md-link')].find(l => l.textContent.includes('click'));
    assert.equal(link.querySelector('.md-href').textContent, 'javascript:window.__pwned=1');
    assert.equal(content.querySelectorAll('[data-action=open-note]').length, 0);
    await tick(30);
    assert.equal(h.window.__pwned, undefined, 'nothing executed');
    for (const el of h.window.document.querySelectorAll('*')) {
      for (const attr of el.getAttributeNames()) assert.ok(!/^on/i.test(attr), `no event handler attribute (${attr})`);
    }
  } finally { await h.close(); }
});

test('vault: a project without a vault explains how to configure it; graph capability missing shows only the vault', async () => {
  const { h } = await openPanel({ tab: 'knowledge', backend: { vaultState: 'not-configured', tools: ['workspace_vault', 'workspace_projects'] } });
  try {
    assert.equal(emptyReason(h, 'kn-graph-blocker'), 'unavailable');
    assert.equal(h.$('kn-graph-main').hidden, true);
    h.click(h.$('kn-tab-vault'));
    await waitFor(() => h.$('vault-status').querySelector('[data-note]'), { message: 'vault status' });
    assert.equal(h.$('vault-status').querySelector('[data-note]').dataset.note, 'not-configured');
    assert.equal(h.$('vault-search').disabled, true);
    assert.equal(h.$('kn-tabs').getAttribute('role'), 'tablist');
    h.key(h.$('kn-tab-vault'), 'ArrowLeft');
    assert.equal(h.$('kn-tab-graph').getAttribute('aria-selected'), 'true');
    assert.equal(active(h), h.$('kn-tab-graph'));
  } finally { await h.close(); }
});
