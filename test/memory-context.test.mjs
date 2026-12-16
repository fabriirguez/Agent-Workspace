// Context packages and handoff packages: size bounds (UTF-8 bytes),
// provenance, approved-only content, purpose ranking, formatting safety,
// targets and injected task results.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextPackage, HANDOFF_TARGETS, HandoffOutput, LIMITS } from '../shared/memory-contract.mjs';
import { assembleContext, byteLength, cutBytes, memoryContext } from '../memory/context.mjs';
import { buildHandoff } from '../memory/handoff.mjs';
import { createMemoryStore, newId } from '../memory/store.mjs';
import { t } from '../i18n/en.mjs';

const NOW = new Date('2026-12-13T10:00:00.000Z');
const APP = { name: 'agent-workspace', version: '9.9.9' };
const HandoffPackage = HandoffOutput.shape.handoff;
let seq = 0;
function rec(type, title, body = 'Body text.', extra = {}) {
  seq += 1;
  const at = new Date(NOW.getTime() - seq * 60_000).toISOString();
  return { id: newId('M'), type, title, body, tags: [], source: { kind: 'panel', task: null }, status: 'active', createdAt: at, updatedAt: at, ...extra };
}
const many = (n, size, body = 'x') => Array.from({ length: n }, (_, i) => rec(['objective', 'decision', 'requirement', 'issue', 'task-summary', 'review', 'research', 'reference', 'progress'][i % 9], `Record ${i}`, body.repeat(size)));

test('context packages never exceed maxBytes and report every included record', () => {
  const records = many(300, 900);
  for (const maxBytes of [1000, 2500, 5000, LIMITS.contextBytesDefault, LIMITS.contextBytesMax]) {
    const c = assembleContext(records, { label: 'Woodland', purpose: 'record decisions', maxBytes, now: NOW });
    assert.ok(ContextPackage.safeParse(c).success, `contract at ${maxBytes}`);
    assert.ok(c.bytes <= maxBytes, `${c.bytes} <= ${maxBytes}`);
    assert.equal(c.bytes, byteLength(c.markdown));
    assert.equal(c.truncated, true);
    assert.ok(c.sources.length >= 1 && c.sources.length <= 200);
    for (const s of c.sources) {
      assert.equal(s.kind, 'memory');
      assert.ok(c.markdown.includes(s.ref), `source ${s.ref} appears in the package`);
    }
    const ids = new Set(records.map(r => r.id));
    assert.ok(c.sources.every(s => ids.has(s.ref)));
  }
  const small = assembleContext(records.slice(0, 3), { label: 'Woodland', maxBytes: 64000, now: NOW });
  assert.equal(small.truncated, false);
  assert.equal(small.sources.length, 3);
});

test('multi-byte content is cut at code point boundaries and stays within the byte bound', () => {
  const records = many(40, 400, 'é漢😀');
  for (const maxBytes of [1000, 1777, 4099, 9001]) {
    const c = assembleContext(records, { label: 'Proyecto 😀', purpose: '😀'.repeat(200), maxBytes, now: NOW });
    assert.ok(c.bytes <= maxBytes);
    assert.equal(Buffer.from(c.markdown, 'utf8').toString('utf8'), c.markdown);
    assert.doesNotMatch(c.markdown, /�/);
  }
  assert.equal(cutBytes('a😀b', 3), 'a');
  assert.equal(cutBytes('a😀b', 5), 'a😀');
});

test('only active approved records appear; archived records and proposals never do', async t2 => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-context-'));
  t2.after(() => rm(dir, { recursive: true, force: true }));
  const store = createMemoryStore({ dataDir: join(dir, 'data') });
  const kept = await store.add('woodland', { type: 'objective', title: 'Ship the command center', body: 'Visible objective.', tags: [] });
  const old = await store.add('woodland', { type: 'decision', title: 'Archived decision', body: 'ARCHIVED-CONTENT', tags: [] });
  await store.archive('woodland', old.id);
  await store.propose('woodland', { type: 'decision', title: 'Proposed decision', body: 'PROPOSED-CONTENT', tags: [] });
  const c = await memoryContext('woodland', { dataDir: join(dir, 'data'), label: 'Woodland', now: NOW });
  assert.deepEqual(c.sources, [{ kind: 'memory', ref: kept.id }]);
  assert.match(c.markdown, /Ship the command center/);
  assert.doesNotMatch(c.markdown, /ARCHIVED-CONTENT|PROPOSED-CONTENT|Archived decision|Proposed decision/);
  assert.match(c.markdown, /approved project memory only/);
  const empty = await memoryContext('airlock', { store, now: NOW, maxBytes: 999999 });
  assert.equal(empty.sources.length, 0);
  assert.match(empty.markdown, new RegExp(t('memory.context.empty')));
  assert.match(empty.markdown, /# Project context: airlock/);
});

test('purpose ranking selects relevant records first under a tight budget; sections keep a fixed order', () => {
  const objectives = Array.from({ length: 30 }, (_, i) => rec('objective', `Objective ${i}`, 'Generic objective text. '.repeat(20)));
  const relevant = rec('reference', 'Kubernetes deployment notes', 'Cluster layout and Helm charts.');
  const records = [...objectives, relevant];
  const without = assembleContext(records, { label: 'P', maxBytes: 3000, now: NOW });
  assert.ok(!without.sources.some(s => s.ref === relevant.id), 'irrelevant reference loses to objectives');
  const withPurpose = assembleContext(records, { label: 'P', purpose: 'kubernetes helm', maxBytes: 3000, now: NOW });
  assert.ok(withPurpose.sources.some(s => s.ref === relevant.id), 'relevant reference is selected first');

  const ordered = assembleContext([rec('reference', 'Ref'), rec('issue', 'Bug'), rec('task-summary', 'Done'), rec('decision', 'Dec'), rec('requirement', 'Req'), rec('objective', 'Obj')], { label: 'P', now: NOW });
  const headings = [...ordered.markdown.matchAll(/^## (.+)$/gm)].map(m => m[1]);
  assert.deepEqual(headings, ['Objectives', 'Requirements', 'Decisions', 'Open issues', 'Recent task summaries and reviews', 'Research and references']);
});

test('record titles are escaped and bodies quoted, so a record cannot add headings', () => {
  const c = assembleContext([rec('decision', '# Fake heading [link](x)', 'line one\n# Injected heading\n\n## Another')], { label: 'P', now: NOW });
  assert.doesNotMatch(c.markdown, /^#{1,6} Injected/m);
  assert.doesNotMatch(c.markdown, /^## Another/m);
  assert.match(c.markdown, /^> # Injected heading$/m);
  assert.match(c.markdown, /^### \\# Fake heading \\\[link\\\]\(x\)$/m);
});

test('handoff packages: target headers, file names, provenance, memory switch', async () => {
  const records = [rec('objective', 'Ship v1.0', 'Tasks, memory and knowledge.'), rec('decision', 'Archived', 'gone', { status: 'archived' })];
  for (const target of HANDOFF_TARGETS) {
    const h = await buildHandoff({ project: 'woodland', label: 'Woodland', target, purpose: 'Review the release plan', records, appMeta: APP, now: NOW });
    assert.ok(HandoffPackage.safeParse(h).success, target);
    assert.equal(h.target, target);
    assert.match(h.fileName, new RegExp(`^agent-workspace-handoff-woodland-${target}-20261213-100000\\.md$`));
    assert.ok(h.markdown.startsWith(`# ${t('memory.handoff.title', { project: 'Woodland', target: t(`memory.handoff.targets.${target}`) })}`));
    assert.ok(h.markdown.includes(t(`memory.handoff.intro.${target}`)));
    assert.match(h.markdown, /Purpose: Review the release plan/);
    assert.match(h.markdown, /9\.9\.9/);
    assert.deepEqual(h.sources, [{ kind: 'memory', ref: records[0].id }]);
    assert.doesNotMatch(h.markdown, /Archived/);
  }
  const noMemory = await buildHandoff({ project: 'woodland', label: 'Woodland', includeMemory: false, records: [], appMeta: APP, now: NOW });
  assert.match(noMemory.markdown, new RegExp(t('memory.handoff.memoryExcluded')));
  assert.deepEqual(noMemory.sources, []);
  assert.equal(noMemory.target, 'generic');
});

test('handoff without a task dependency lists the tasks as unavailable instead of failing', async () => {
  const h = await buildHandoff({ project: 'woodland', label: 'Woodland', tasks: ['T-AAAAAAAA', 'T-BBBBBBBB'], records: [], appMeta: APP, now: NOW });
  assert.match(h.markdown, /Task results are not available in this workspace build: T-AAAAAAAA, T-BBBBBBBB\./);
  assert.deepEqual(h.sources, []);
  const failing = await buildHandoff({ project: 'woodland', label: 'Woodland', tasks: ['T-AAAAAAAA'], records: [], appMeta: APP, now: NOW, taskResults: async () => { throw new Error('/Users/private/path'); } });
  assert.match(failing.markdown, /Not available .*T-AAAAAAAA/);
  assert.doesNotMatch(failing.markdown, /private/);
});

test('handoff includes only the selected task results, drops unknown fields and stays bounded', async () => {
  const finding = i => ({ title: `Finding ${i}`, detail: 'Detail '.repeat(250), severity: 'high', evidence: [{ file: 'src/a.mjs', lines: 'L1-L9', verified: true }, { file: 'src/b.mjs', lines: null, verified: false }] });
  const rows = [
    { handle: 'T-AAAAAAAA', title: 'Review the store', kind: 'review', state: 'completed', instructions: 'SECRET-INSTRUCTIONS', result: { status: 'succeeded', summary: 'Store looks fine. '.repeat(200), findings: Array.from({ length: 50 }, (_, i) => finding(i)), truncated: false } },
    { handle: 'T-CCCCCCCC', title: 'Not selected', kind: 'analysis', state: 'completed', result: null },
    { handle: 'T-DDDDDDDD', title: 'Still running', kind: 'analysis', state: 'running', result: null },
    { handle: 'T-EEEEEEEE', title: 'Broken row', state: 'nonsense' }
  ];
  let asked = null;
  const taskResults = async (project, handles) => { asked = { project, handles }; return rows; };
  const records = Array.from({ length: 200 }, (_, i) => rec('decision', `Decision ${i}`, 'Reason. '.repeat(200)));
  const h = await buildHandoff({ project: 'woodland', label: 'Woodland', target: 'codex', tasks: ['T-AAAAAAAA', 'T-DDDDDDDD', 'T-EEEEEEEE', 'T-FFFFFFFF'], records, taskResults, appMeta: APP, now: NOW });
  assert.deepEqual(asked, { project: 'woodland', handles: ['T-AAAAAAAA', 'T-DDDDDDDD', 'T-EEEEEEEE', 'T-FFFFFFFF'] });
  assert.ok(HandoffPackage.safeParse(h).success);
  assert.ok(h.bytes <= LIMITS.contextBytesMax);
  assert.equal(h.truncated, true);
  assert.doesNotMatch(h.markdown, /SECRET-INSTRUCTIONS|Not selected|T-CCCCCCCC/);
  assert.match(h.markdown, /### T-AAAAAAAA · Review the store/);
  assert.match(h.markdown, /### T-DDDDDDDD · Still running/);
  assert.match(h.markdown, /No result recorded yet\./);
  assert.match(h.markdown, /`src\/a\.mjs:L1-L9`/);
  assert.match(h.markdown, /`src\/b\.mjs` \(not verified\)/);
  assert.match(h.markdown, /Not available \(unknown task, another project, or not readable\): T-EEEEEEEE, T-FFFFFFFF\./);
  const tasks = h.sources.filter(s => s.kind === 'task').map(s => s.ref);
  assert.deepEqual(tasks, ['T-AAAAAAAA', 'T-DDDDDDDD']);
  assert.ok(h.sources.some(s => s.kind === 'memory'), 'memory still has room next to large task results');
  assert.ok(h.sources.length <= 200);
});
