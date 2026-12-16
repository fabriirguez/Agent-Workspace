import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GraphNode, GraphEdge, GraphSummary, LIMITS } from '../shared/knowledge-contract.mjs';
import {
  createGraphStore, graphFilePresent, GraphQueryError, MANIFEST_SOURCES_MAX, normalizeGraph, queryGraph, reportExcerpt,
  REPORT_CHARS_MAX, sourcesChanged, STALE_HOURS
} from '../knowledge/graph.mjs';
import { fixtureJson, fixtureText, tempDir, writeGraph } from './fixtures/knowledge/helpers.mjs';

const communities = () => normalizeGraph(fixtureJson('graph-communities.json'), '/project/root');
const ids = r => r.nodes.map(n => n.id);
const queryError = (fn, code) => assert.throws(fn, e => e instanceof GraphQueryError && e.code === code);

/** Synthetic graphs for bounds. */
const chain = (n, directed = false) => ({
  directed,
  nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, label: `Node ${i}` })),
  links: Array.from({ length: n - 1 }, (_, i) => ({ source: `n${i}`, target: `n${i + 1}`, relation: 'calls' }))
});
const clique = n => {
  const links = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) links.push({ source: `c${i}`, target: `c${j}`, relation: 'calls' });
  return { nodes: Array.from({ length: n }, (_, i) => ({ id: `c${i}`, label: `C${i}` })), links };
};

test('normalization: bounded contract nodes and edges, degrees, untrusted fields dropped', () => {
  const g = communities();
  assert.equal(g.nodes.length, 16, 'duplicate ids are dropped');
  assert.equal(g.edges.length, 14, 'edges to unknown nodes are dropped');
  assert.equal(g.directed, false);
  const byId = Object.fromEntries(g.nodes.map(n => [n.id, n]));
  assert.equal(byId.mod_app.label, 'app.py', 'the first node with an id wins');
  assert.equal(byId.db_Database.degree, 5);
  assert.equal(byId.mod_app.degree, 4);
  assert.equal(byId.doc_orphan.degree, 0);
  assert.equal(byId.doc_orphan.file, 'docs/orphan.md', 'a leading ./ is removed');
  assert.equal(byId.doc_orphan.kind, 'document', 'kinds are lower-cased tokens');
  assert.equal(byId.odd_abs.file, null, 'absolute source paths outside the root are dropped');
  assert.equal(byId.odd_abs.kind, null, 'a kind that is not a token is dropped');
  assert.equal(byId.odd_dotdot.file, null, '".." source paths are dropped');
  assert.equal(byId.odd_dotdot.label, 'Dot-dot source', 'control characters are removed from labels');
  const odd = g.edges.find(e => g.nodes[e.t].id === 'odd_abs');
  assert.equal(odd.relation, 'has_spaces_');
  assert.equal(odd.confidence, null);
  for (const n of g.nodes) {
    const { communityName, ...rest } = n;
    assert.ok(GraphNode.safeParse(rest).success, n.id);
  }
  assert.equal(g.communities.size, 4);
  assert.deepEqual(g.communities.get(0), { id: 0, label: 'Application', size: 6 });
  // Absolute paths inside the root are made relative.
  const inside = normalizeGraph({ nodes: [{ id: 'a', label: 'A', source_file: '/project/root/src/a.py' }] }, '/project/root');
  assert.equal(inside.nodes[0].file, 'src/a.py');
});

test('normalization: invalid shapes and hard bounds are rejected', () => {
  for (const bad of [null, [], 'x', 42, {}, { nodes: {} }, { nodes: 'x' }]) {
    assert.throws(() => normalizeGraph(bad), e => e.state === 'invalid', JSON.stringify(bad));
  }
  const g = normalizeGraph({ nodes: [{ id: 'a' }, { id: 7 }, { id: '' }, { id: 'x'.repeat(301) }, { id: 'bad\u0000id' }, null, 'str'], edges: [{ source: 'a', target: 7 }] });
  assert.deepEqual(g.nodes.map(n => n.id), ['a', '7'], 'numeric ids become strings; empty, long and control-character ids are skipped');
  assert.equal(g.edges.length, 1, 'the "edges" key is accepted when "links" is absent');
  assert.equal(g.edges[0].relation, 'related');
  assert.equal(g.nodes[0].label, 'a', 'the id labels a node without a label');
});

test('raw graph (update --no-cluster) has no communities', () => {
  const g = normalizeGraph(fixtureJson('graph-raw.json'));
  assert.equal(g.nodes.length, 12);
  assert.equal(g.communities.size, 0);
  const { summary } = queryGraph(g, { view: 'summary' });
  assert.deepEqual(summary.communities, []);
  assert.ok(summary.hubs.every(h => h.community === null));
  queryError(() => queryGraph(g, { view: 'community', query: '0' }), 'communityNotFound');
});

test('summary: hubs by degree, communities, kinds and relations histograms', () => {
  const { summary, nodes, edges, path, truncated } = queryGraph(communities(), { view: 'summary' });
  assert.deepEqual([nodes, edges, path, truncated], [[], [], null, false]);
  assert.deepEqual(summary.hubs.slice(0, 4).map(h => h.id), ['db_Database', 'app_App', 'mod_app', 'app_run']);
  assert.deepEqual(summary.communities.map(c => [c.id, c.label, c.size]), [[0, 'Application', 6], [1, 'Storage', 4], [3, 'Docs', 4], [2, 'Web', 2]]);
  assert.deepEqual(summary.kinds, { code: 13, document: 2, unknown: 1 });
  assert.deepEqual(summary.relations, { calls: 4, contains: 3, method: 3, has_spaces_: 1, imports: 1, references: 1, uses: 1 });
  assert.ok(GraphSummary.safeParse(summary).success);
  // Bounds: 20 hubs at most.
  const big = queryGraph(normalizeGraph(chain(60)), { view: 'summary' }).summary;
  assert.equal(big.hubs.length, 20);
});

test('search ranks exact labels, prefixes, substrings, ids and files', () => {
  const g = communities();
  assert.deepEqual(ids(queryGraph(g, { view: 'search', query: 'database' })), ['db_Database']);
  const app = queryGraph(g, { view: 'search', query: 'app' });
  assert.equal(app.nodes[0].id, 'app_App', 'exact label first');
  assert.equal(app.nodes[1].id, 'mod_app', 'then prefixes');
  assert.ok(ids(app).includes('app_run'), 'id matches are included');
  assert.ok(ids(queryGraph(g, { view: 'search', query: 'util.py' })).includes('util_now'), 'file matches are included');
  const limited = queryGraph(g, { view: 'search', query: 'app', limit: 2 });
  assert.equal(limited.nodes.length, 2);
  assert.equal(limited.truncated, true);
  assert.deepEqual(queryGraph(g, { view: 'search', query: 'zzz-nothing' }).nodes, []);
  queryError(() => queryGraph(g, { view: 'search' }), 'queryRequired');
  queryError(() => queryGraph(g, { view: 'search', query: '   ' }), 'queryRequired');
});

test('node view: neighbors to depth, by id or exact label, bounded', () => {
  const g = communities();
  const one = queryGraph(g, { view: 'node', node: 'app_App' });
  assert.deepEqual(ids(one).sort(), ['app_App', 'app_main', 'app_run', 'db_Database', 'mod_app'].sort());
  assert.equal(one.nodes[0].id, 'app_App', 'the node comes first');
  assert.ok(one.edges.every(e => GraphEdge.safeParse(e).success));
  assert.ok(one.edges.some(e => e.source === 'app_App' && e.target === 'app_run' && e.relation === 'method'));
  const two = queryGraph(g, { view: 'node', query: 'App', depth: 2 });
  assert.ok(ids(two).includes('util_now') && ids(two).includes('db_save'), 'depth 2 reaches neighbors of neighbors');
  const cut = queryGraph(g, { view: 'node', node: 'app_App', depth: 3, limit: 3 });
  assert.equal(cut.nodes.length, 3);
  assert.equal(cut.truncated, true);
  queryError(() => queryGraph(g, { view: 'node' }), 'nodeRequired');
  queryError(() => queryGraph(g, { view: 'node', node: 'missing' }), 'nodeNotFound');
  // Edges are bounded by LIMITS.edgesMax.
  const k = queryGraph(normalizeGraph(clique(30)), { view: 'node', node: 'c0', limit: 200 });
  assert.equal(k.nodes.length, 30);
  assert.equal(k.edges.length, LIMITS.edgesMax);
  assert.equal(k.truncated, true);
});

test('dependencies follow outgoing edges, dependents incoming ones', () => {
  const g = communities();
  assert.deepEqual(ids(queryGraph(g, { view: 'dependencies', node: 'app_run' })).sort(), ['app_run', 'util_now', 'util_slugify']);
  assert.deepEqual(ids(queryGraph(g, { view: 'dependents', node: 'app_run' })).sort(), ['app_App', 'app_run']);
  const deep = queryGraph(g, { view: 'dependents', node: 'app_run', depth: 3 });
  assert.deepEqual(ids(deep).sort(), ['app_App', 'app_main', 'app_run', 'doc_readme', 'mod_app']);
  assert.deepEqual(ids(queryGraph(g, { view: 'dependencies', node: 'db_save' })), ['db_save'], 'a leaf has no dependencies');
});

test('path: shortest path, undirected unless the graph is directed, at most 12 nodes', () => {
  const g = communities();
  const p = queryGraph(g, { view: 'path', node: 'util_now', target: 'db_load' });
  assert.deepEqual(p.path, ['util_now', 'app_run', 'app_App', 'db_Database', 'db_load']);
  assert.equal(p.edges.length, 4);
  assert.deepEqual(ids(p), p.path);
  const none = queryGraph(g, { view: 'path', node: 'web_handler', target: 'app_App' });
  assert.equal(none.path, null, 'disconnected');
  assert.deepEqual(ids(none), ['web_handler', 'app_App']);
  assert.deepEqual(queryGraph(g, { view: 'path', node: 'app_App', target: 'App' }).path, ['app_App']);
  queryError(() => queryGraph(g, { view: 'path', node: 'app_App' }), 'targetRequired');
  queryError(() => queryGraph(g, { view: 'path', node: 'app_App', target: 'nope' }), 'targetNotFound');
  const line = normalizeGraph(chain(15));
  assert.equal(queryGraph(line, { view: 'path', node: 'n0', target: 'n11' }).path.length, LIMITS.pathMax);
  assert.equal(queryGraph(line, { view: 'path', node: 'n0', target: 'n12' }).path, null, 'longer than 12 nodes');
  const directed = normalizeGraph(chain(4, true));
  assert.deepEqual(queryGraph(directed, { view: 'path', node: 'n0', target: 'n3' }).path, ['n0', 'n1', 'n2', 'n3']);
  assert.equal(queryGraph(directed, { view: 'path', node: 'n3', target: 'n0' }).path, null, 'directed graphs follow edge direction');
  assert.equal(queryGraph(normalizeGraph(chain(4)), { view: 'path', node: 'n3', target: 'n0' }).path.length, 4, 'undirected graphs do not');
});

test('hubs and search views draw the edges among their nodes (v1.0 host acceptance)', () => {
  const g = communities();
  const hubs = queryGraph(g, { view: 'hubs', limit: 3 });
  assert.ok(hubs.edges.length > 0, 'hubs come with their edges');
  assert.ok(hubs.edges.some(e => [e.source, e.target].sort().join() === 'app_App,db_Database'));
  const shown = new Set(ids(hubs));
  assert.ok(hubs.edges.every(e => shown.has(e.source) && shown.has(e.target) && GraphEdge.safeParse(e).success));
  const found = queryGraph(g, { view: 'search', query: 'app' });
  const inView = new Set(ids(found));
  assert.ok(found.edges.length > 0 && found.edges.every(e => inView.has(e.source) && inView.has(e.target)));
});

test('a bounded view never draws a connected node as isolated (v1.0 host acceptance)', () => {
  // A hub reached only through incoming edges, and 40 dense neighbors that alone
  // exceed the edge bound: the sparse neighbors keep their edge to the hub.
  const nodes = [{ id: 'hub', label: 'Hub' }, ...Array.from({ length: 199 }, (_, i) => ({ id: `l${i}`, label: `Leaf ${i}` }))];
  const links = Array.from({ length: 199 }, (_, i) => ({ source: `l${i}`, target: 'hub', relation: 'imports' }));
  for (let i = 0; i < 40; i++) for (let j = 0; j < 40; j++) if (i !== j) links.push({ source: `l${i}`, target: `l${j}`, relation: 'calls' });
  const view = queryGraph(normalizeGraph({ directed: true, nodes, links }), { view: 'node', node: 'hub', limit: 200 });
  assert.equal(view.nodes.length, 200);
  assert.equal(view.edges.length, LIMITS.edgesMax);
  assert.equal(view.truncated, true);
  const touched = new Set(view.edges.flatMap(e => [e.source, e.target]));
  assert.deepEqual(view.nodes.filter(n => !touched.has(n.id)).map(n => n.id), []);
});

test('hubs and community views', () => {
  const g = communities();
  const hubs = queryGraph(g, { view: 'hubs', limit: 3 });
  assert.deepEqual(ids(hubs), ['db_Database', 'app_App', 'mod_app']);
  assert.equal(hubs.truncated, true);
  const storage = queryGraph(g, { view: 'community', query: '1' });
  assert.deepEqual(ids(storage), ['db_Database', 'db_load', 'db_save', 'mod_db']);
  assert.equal(storage.edges.length, 3);
  assert.deepEqual(ids(queryGraph(g, { view: 'community', query: 'storage' })), ids(storage), 'by label, case-insensitively');
  const cut = queryGraph(g, { view: 'community', query: 'Application', limit: 2 });
  assert.equal(cut.nodes.length, 2);
  assert.equal(cut.truncated, true);
  queryError(() => queryGraph(g, { view: 'community', query: '99' }), 'communityNotFound');
  queryError(() => queryGraph(g, { view: 'community' }), 'queryRequired');
});

test('store: missing, invalid, oversized, linked and special files', async () => {
  const dir = tempDir('aw-graph-store-');
  try {
    const store = createGraphStore({ bytesMax: 4096 });
    const root = join(dir, 'p');
    mkdirSync(root);
    assert.equal((await store.load(root)).state, 'missing', 'no graphify-out');
    assert.equal((await store.load(null)).state, 'missing');
    mkdirSync(join(root, 'graphify-out'));
    assert.equal((await store.load(root)).state, 'missing', 'no graph.json');
    assert.equal(await graphFilePresent(root), false);
    writeGraph(root, '{not json');
    assert.equal((await store.load(root)).state, 'invalid');
    writeGraph(root, { nodes: 'x' });
    assert.equal((await store.load(root)).state, 'invalid');
    writeGraph(root, { nodes: [], filler: 'x'.repeat(5000) });
    assert.equal((await store.load(root)).state, 'too-large');
    writeGraph(root, chain(3));
    const ok = await store.load(root);
    assert.equal(ok.state, 'available');
    assert.equal(await graphFilePresent(root), true);
    assert.equal(await store.load(root), ok, 'cached while the file is unchanged');
    writeGraph(root, chain(4));
    assert.equal((await store.load(root)).graph.nodes.length, 4, 'reloaded after a change');
    // A linked graph.json is refused.
    const other = join(dir, 'outside.json');
    writeFileSync(other, JSON.stringify(chain(2)));
    rmSync(join(root, 'graphify-out', 'graph.json'));
    symlinkSync(other, join(root, 'graphify-out', 'graph.json'));
    assert.equal((await store.load(root)).state, 'invalid');
    assert.equal(await graphFilePresent(root), false);
    // A linked graphify-out is refused.
    const root2 = join(dir, 'q');
    mkdirSync(root2);
    writeGraph(join(dir, 'real-out-parent'), chain(2));
    symlinkSync(join(dir, 'real-out-parent', 'graphify-out'), join(root2, 'graphify-out'));
    assert.equal((await store.load(root2)).state, 'invalid');
    // A directory or a FIFO named graph.json is refused without blocking.
    const root3 = join(dir, 'r');
    mkdirSync(join(root3, 'graphify-out', 'graph.json'), { recursive: true });
    assert.equal((await store.load(root3)).state, 'invalid');
    const root4 = join(dir, 's');
    mkdirSync(join(root4, 'graphify-out'), { recursive: true });
    execFileSync('mkfifo', [join(root4, 'graphify-out', 'graph.json')]);
    assert.equal((await store.load(root4)).state, 'invalid');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('freshness: build time, age, stale after 7 days or when sources changed', async () => {
  const dir = tempDir('aw-graph-fresh-');
  try {
    const root = join(dir, 'p');
    mkdirSync(join(root, 'src'), { recursive: true });
    const file = writeGraph(root, chain(3));
    const built = Date.now() - 2 * 3_600_000;
    utimesSync(file, new Date(built), new Date(built));
    let clock = Date.now();
    const store = createGraphStore({ now: () => clock });
    let loaded = await store.load(root);
    let f = await store.freshness(root, loaded);
    assert.equal(f.builtAt, new Date(loaded.mtimeMs).toISOString());
    assert.ok(Math.abs(Date.parse(f.builtAt) - built) < 1000);
    assert.ok(f.ageHours >= 1.9 && f.ageHours <= 2.1, String(f.ageHours));
    assert.equal(f.stale, false, 'no manifest: only the age counts');
    clock = built + (STALE_HOURS + 1) * 3_600_000;
    f = await store.freshness(root, loaded);
    assert.equal(f.stale, true, 'older than 7 days');
    clock = Date.now();
    // A source modified after Graphify saw it.
    const seen = Date.now() / 1000 - 3600;
    writeFileSync(join(root, 'src', 'a.py'), 'x = 1\n');
    writeFileSync(join(root, 'graphify-out', 'manifest.json'), JSON.stringify({ 'src/a.py': { mtime: seen - 10, seen, ast_hash: 'h', semantic_hash: '' } }));
    assert.equal(await sourcesChanged(root), true);
    const fresh = createGraphStore({ now: () => clock });
    loaded = await fresh.load(root);
    assert.equal((await fresh.freshness(root, loaded)).stale, true);
    // Unchanged since seen.
    const later = Date.now() / 1000 + 60;
    writeFileSync(join(root, 'graphify-out', 'manifest.json'), JSON.stringify({ 'src/a.py': { mtime: later, seen: later } }));
    assert.equal(await sourcesChanged(root), false);
    // A deleted source makes the graph stale.
    writeFileSync(join(root, 'graphify-out', 'manifest.json'), JSON.stringify({ 'src/a.py': { seen: later }, 'src/gone.py': { seen: later } }));
    assert.equal(await sourcesChanged(root), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('freshness never follows manifest paths outside the root, and checks at most 2000 sources', async () => {
  const dir = tempDir('aw-graph-manifest-');
  try {
    const root = join(dir, 'p');
    const outside = join(dir, 'outside');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(outside);
    writeGraph(root, chain(2));
    writeFileSync(join(outside, 'secret.py'), 'changed\n');
    symlinkSync(outside, join(root, 'linked'));
    const old = Date.now() / 1000 - 86_400;
    const manifest = {
      '../outside/secret.py': { seen: old },
      [join(outside, 'secret.py')]: { seen: old },
      'linked/secret.py': { seen: old },
      'linked/missing.py': { seen: old },
      'src/../../outside/secret.py': { seen: old },
      'bad\u0000name': { seen: old },
      'src/no-seen.py': {}
    };
    writeFileSync(join(root, 'graphify-out', 'manifest.json'), JSON.stringify(manifest));
    assert.equal(await sourcesChanged(root), false, 'nothing inside the root changed');
    // Only the first MANIFEST_SOURCES_MAX valid sources are checked.
    const bounded = {};
    const future = Date.now() / 1000 + 3600;
    for (let i = 0; i < MANIFEST_SOURCES_MAX; i++) {
      writeFileSync(join(root, 'src', `f${i}.py`), '');
      bounded[`src/f${i}.py`] = { seen: future };
    }
    bounded['src/late-and-deleted.py'] = { seen: future };
    writeFileSync(join(root, 'graphify-out', 'manifest.json'), JSON.stringify(bounded));
    assert.equal(await sourcesChanged(root), false);
    writeFileSync(join(root, 'graphify-out', 'manifest.json'), '{broken');
    assert.equal(await sourcesChanged(root), false, 'an unreadable manifest means unknown');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('report excerpt is bounded and carries no absolute path', async () => {
  const dir = tempDir('aw-graph-report-');
  try {
    const root = join(dir, 'home', 'Projects', 'p');
    mkdirSync(root, { recursive: true });
    writeGraph(root, chain(2), { report: fixtureText('GRAPH_REPORT.md').replaceAll('__ROOT__', root).replaceAll('__HOME__', join(dir, 'home')) });
    const text = await reportExcerpt(root, join(dir, 'home'));
    assert.match(text, /^# Graph Report - \. /);
    assert.match(text, /Source home: ~\/notes/);
    assert.ok(!text.includes(dir));
    writeGraph(root, chain(2), { report: `# R\n${'é'.repeat(40_000)}\u0007` });
    const long = await reportExcerpt(root);
    assert.equal(long.length, REPORT_CHARS_MAX);
    assert.ok(!/[\u0000-\u0008]/.test(long));
    rmSync(join(root, 'graphify-out', 'GRAPH_REPORT.md'));
    assert.equal(await reportExcerpt(root), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
