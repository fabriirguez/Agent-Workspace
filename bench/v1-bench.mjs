#!/usr/bin/env node
// v1.0 performance measurements with SYNTHETIC data in temporary directories:
// graph loading and queries, vault indexing and search, memory search and
// context assembly. Usage: node bench/v1-bench.mjs [--json]
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { normalizeGraph, queryGraph } from '../knowledge/graph.mjs';
import { buildIndex, searchNotes } from '../knowledge/vault.mjs';
import { rank } from '../memory/search.mjs';
import { assembleContext } from '../memory/context.mjs';

const time = fn => { const t0 = performance.now(); const r = fn(); return [performance.now() - t0, r]; };
const timeAsync = async fn => { const t0 = performance.now(); const r = await fn(); return [performance.now() - t0, r]; };
const ms = v => Math.round(v * 10) / 10;
const out = {};

// Graph: 20,000 nodes, 60,000 links, 40 communities (node-link JSON).
const nodes = Array.from({ length: 20_000 }, (_, i) => ({ id: `n${i}`, label: `symbol${i}()`, file_type: 'code', source_file: `src/m${i % 500}.mjs`, source_location: `L${i % 300}`, community: i % 40, community_name: `Community ${i % 40}` }));
const links = Array.from({ length: 60_000 }, (_, i) => ({ source: `n${i % 20_000}`, target: `n${(i * 7919) % 20_000}`, relation: i % 3 ? 'calls' : 'imports_from', confidence: 'EXTRACTED' }));
const raw = { directed: true, multigraph: false, graph: {}, nodes, links, hyperedges: [] };
const text = JSON.stringify(raw);
const [parseMs, g] = time(() => normalizeGraph(JSON.parse(text)));
out.graph = { nodes: nodes.length, links: links.length, megabytes: ms(text.length / 1048576), parseAndNormalizeMs: ms(parseMs) };
for (const [view, args] of [['summary', {}], ['search', { query: 'symbol1234' }], ['dependencies', { node: 'n42', depth: 2 }], ['path', { node: 'n1', target: 'n19999' }], ['hubs', {}]]) {
  const [t] = time(() => queryGraph(g, { view, ...args, limit: 200 }));
  out.graph[`${view}Ms`] = ms(t);
}

// Vault: 2,000 notes with frontmatter, tags and wikilinks.
const vault = mkdtempSync(join(tmpdir(), 'aw-bench-vault-'));
for (let i = 0; i < 2000; i++) {
  const dir = join(vault, `area${i % 20}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `note-${i}.md`), `---\ntitle: Note ${i}\ntags: [topic${i % 30}]\n---\n# Note ${i}\nLinks to [[note-${(i + 1) % 2000}]] and [[note-${(i * 13) % 2000}]]. #tag${i % 50}\n${'Body text about inventory and pricing. '.repeat(20)}\n`);
}
const [indexMs, index] = await timeAsync(() => buildIndex(vault));
const [vaultSearchMs] = time(() => searchNotes(index, 'inventory note 1234', 20));
rmSync(vault, { recursive: true, force: true });
out.vault = { notes: 2000, indexMs: ms(indexMs), searchMs: ms(vaultSearchMs) };

// Memory: 5,000 records, ranked search and context assembly.
const types = ['objective', 'decision', 'requirement', 'task-summary', 'progress', 'research', 'review', 'issue', 'reference'];
const now = new Date();
const records = Array.from({ length: 5000 }, (_, i) => ({
  id: `M-${String(i).padStart(8, 'A').slice(-8).replace(/[0189]/g, 'Q')}`, type: types[i % types.length], title: `Record ${i} about module ${i % 97}`,
  body: `Decision text ${i}. `.repeat(30), tags: [`t${i % 20}`], source: { kind: 'panel', task: null }, status: 'active',
  createdAt: now.toISOString(), updatedAt: now.toISOString()
}));
const [rankMs] = time(() => rank(records, 'module 42 decision'));
const [contextMs, ctx] = time(() => assembleContext(records, { label: 'Bench', purpose: 'module 42 decision', maxBytes: 24_000, now }));
out.memory = { records: records.length, searchMs: ms(rankMs), contextMs: ms(contextMs), contextBytes: ctx.bytes };

if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
else for (const [k, v] of Object.entries(out)) console.log(`${k}: ${JSON.stringify(v)}`);
