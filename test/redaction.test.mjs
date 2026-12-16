// Review finding 2/3 (consolidated Codex review of v1.0.0-rc.1): credentials,
// session ids and home paths are masked wherever text leaves the workspace
// towards the model or a file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactPaths, redactSecrets, redactSensitive } from '../shared/redact.mjs';
import { normalizeResult, redactor } from '../tasks/results.mjs';
import { normalizeGraph, nodeOut } from '../knowledge/graph.mjs';
import { createMemoryStore } from '../memory/store.mjs';
import { assembleContext } from '../memory/context.mjs';
import { buildHandoff } from '../memory/handoff.mjs';
import { buildBundle } from '../portability/bundle.mjs';
import { builtinConfig } from '../shared/workspace-contract.mjs';

const SECRETS = [
  'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWX',
  'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123',
  'AKIAABCDEFGHIJKLMNOP',
  'password = hunter2secret',
  'API_KEY: "zyxwvut987654"',
  'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345',
  'postgres://admin:s3cretpw@db.example.com/app',
  '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQABAAABAQ\n-----END OPENSSH PRIVATE KEY-----'
];
const LEAKS = ['ABCDEFGHIJKLMNOPQRSTUVWX', 'ghp_ABCD', 'AKIAABCD', 'hunter2secret', 'zyxwvut987654', 'abcdefghijklmnopqrstuvwxyz012345', 's3cretpw', 'AAAAB3Nza', '123e4567-e89b-12d3-a456-426614174000', '/Users/someone', '/home/other'];
const SAMPLE = [...SECRETS, 'session 123e4567-e89b-12d3-a456-426614174000', 'see /Users/someone/Projects/x/a.js and /home/other/y'].join('\n');
const clean = text => LEAKS.every(l => !text.includes(l));

test('redaction masks credential formats, key/value secrets, private keys, URLs with credentials, UUIDs and home paths', () => {
  const out = redactSensitive(SAMPLE);
  assert(clean(out), out);
  assert.match(out, /\[redacted\]/);
  assert.match(out, /\[id\]/);
  assert.match(out, /~\/Projects\/x\/a\.js/);
  assert.equal(redactPaths('/r/proj/src/a.js', { roots: ['/r/proj'] }), './src/a.js');
  assert.equal(redactSecrets('plain text without secrets'), 'plain text without secrets');
});

test('task results: summaries and findings from providers are masked', () => {
  const result = normalizeResult({ status: 'succeeded', summary: SAMPLE, findings: [{ title: 'Leak ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123', detail: SAMPLE, severity: 'high', evidence: [] }] }, { redact: redactor({ roots: ['/r/proj'], home: '/Users/me' }) });
  assert(clean(JSON.stringify(result)), JSON.stringify(result));
});

test('graph ids, labels and community names never carry home paths or secrets; links still resolve', () => {
  const g = normalizeGraph({
    nodes: [
      { id: '/Users/someone/Projects/x/src/a.js', label: 'token = abcdefghijkl123', community: 1, community_name: 'Owned by /home/other' },
      { id: 'b', label: 'b()' }
    ],
    links: [{ source: '/Users/someone/Projects/x/src/a.js', target: 'b', relation: 'calls' }]
  }, '/Users/someone/Projects/x');
  const text = JSON.stringify(g.nodes.map(nodeOut)) + JSON.stringify([...g.communities.values()]);
  assert(!text.includes('/Users/') && !text.includes('/home/') && !text.includes('abcdefghijkl123'), text);
  assert.equal(g.edges.length, 1, 'links are matched on the original ids');
  // Distinct ids never collapse (UUID ids are kept; colliding redactions get a suffix).
  const u = normalizeGraph({ nodes: [
    { id: '123e4567-e89b-12d3-a456-426614174000', label: 'a' }, { id: '123e4567-e89b-12d3-a456-426614174001', label: 'b' },
    { id: '/Users/one/x.js', label: 'c' }, { id: '/Users/two/x.js', label: 'd' }
  ], links: [
    { source: '123e4567-e89b-12d3-a456-426614174000', target: '123e4567-e89b-12d3-a456-426614174001', relation: 'calls' },
    { source: '/Users/one/x.js', target: '/Users/two/x.js', relation: 'imports' }
  ] });
  assert.equal(u.nodes.length, 4);
  assert.equal(u.edges.length, 2);
  assert.equal(new Set(u.nodes.map(n => n.id)).size, 4);
  assert(!u.nodes.some(n => n.id.includes('/Users/')));
});

test('memory proposals, context packages and exported profile instructions are masked', async () => {
  const data = await mkdtemp(join(tmpdir(), 'aw-redact-'));
  try {
    const store = createMemoryStore({ dataDir: data });
    const p = await store.propose('woodland', { type: 'research', title: 'Keys ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123', body: SAMPLE, tags: [] }, { source: 'model' });
    assert(clean(JSON.stringify(p)), JSON.stringify(p));
    const now = new Date().toISOString();
    const ctx = assembleContext([{ id: 'M-ABCDEFGH', type: 'decision', title: 'Owner note', body: SAMPLE, tags: [], source: { kind: 'panel', task: null }, status: 'active', createdAt: now, updatedAt: now }], { label: 'Woodland', purpose: 'x' });
    assert(clean(ctx.markdown), ctx.markdown);
    const config = builtinConfig();
    config.agentProfiles = [{ ...config.agentProfiles[0], instructions: SAMPLE.slice(0, 3900) }];
    const bundle = buildBundle({ config, scopes: ['profiles'], appMeta: { name: 'agent-workspace', version: 'test' }, now: new Date() });
    assert(clean(JSON.stringify(bundle.agentProfiles)), JSON.stringify(bundle.agentProfiles));
  } finally { await rm(data, { recursive: true, force: true }); }
});

test('follow-up: masking happens before Markdown escaping; quoted JSON keys and handoff titles are masked', async () => {
  const now = new Date();
  const record = { id: 'M-ABCDEFGH', type: 'decision', title: 'Leak ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 *bold*', body: '{"password": "synthetic-password"}', tags: [], source: { kind: 'panel', task: null }, status: 'active', createdAt: now.toISOString(), updatedAt: now.toISOString() };
  const ctx = assembleContext([record], { label: 'Woodland', purpose: 'x', now });
  assert(!ctx.markdown.includes('ABCDEFGHIJKLMNOP') && !ctx.markdown.includes('synthetic-password'), ctx.markdown);
  const h = await buildHandoff({ project: 'woodland', label: 'Woodland', target: 'chatgpt', purpose: 'Token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123', tasks: [], includeMemory: true, records: [record], taskResults: async () => [], appMeta: { name: 'agent-workspace', version: 'test' }, now });
  assert(!JSON.stringify(h).includes('ABCDEFGHIJKLMNOP') && !JSON.stringify(h).includes('synthetic-password'), JSON.stringify(h).slice(0, 400));
});
