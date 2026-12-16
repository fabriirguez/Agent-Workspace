// Project memory store: identifiers, the propose/approve/reject flow,
// duplicates, retention, bounds, locking, atomic writes, link refusal, the
// audit log (never content), search ranking, export and deletion.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MEMORY_ID, PROPOSAL_ID } from '../shared/common-contract.mjs';
import { MemoryRecord, Proposal } from '../shared/memory-contract.mjs';
import { rank, tokenize } from '../memory/search.mjs';
import { MemoryError, contentHash, createMemoryStore, newId } from '../memory/store.mjs';

const DAY = 86_400_000;

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'aw-memory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const data = join(dir, 'data');
  let clock = options.start ?? Date.parse('2026-01-01T00:00:00.000Z');
  const store = createMemoryStore({ dataDir: data, now: () => new Date(clock), limits: options.limits });
  return {
    dir,
    data,
    store,
    memDir: project => join(data, 'projects', project, 'memory'),
    advance: ms => { clock += ms; }
  };
}

const rejects = (promise, code) => assert.rejects(promise, e => e instanceof MemoryError && e.code === code, `expected ${code}`);
const throwsCode = (fn, code) => assert.throws(fn, e => e instanceof MemoryError && e.code === code, `expected ${code}`);
const decision = (title = 'Use zod v4 for contracts', body = 'Every contract uses strict zod v4 objects.') => ({ type: 'decision', title, body, tags: ['contracts'] });

test('memory ids are M-/P- plus 8 base32 characters and unique', () => {
  const ids = new Set();
  for (let i = 0; i < 500; i++) {
    const m = newId('M', ids);
    assert.match(m, MEMORY_ID);
    ids.add(m);
    assert.match(newId('P'), PROPOSAL_ID);
  }
  assert.equal(ids.size, 500);
});

test('propose -> approve creates one record with provenance; reject removes the proposal', async t => {
  const { store } = await setup(t);
  const p = await store.propose('woodland', { ...decision(), task: 'T-ABCDEFGH' }, { source: 'task' });
  assert.ok(Proposal.safeParse(p).success);
  assert.match(p.id, PROPOSAL_ID);
  assert.deepEqual(p.source, { kind: 'task', task: 'T-ABCDEFGH' });
  assert.equal(p.duplicateOf, null);
  assert.equal(store.list('woodland').records.length, 0, 'a proposal is not memory');
  assert.equal(store.list('woodland').pending.length, 1);

  const r = await store.approve('woodland', p.id, { title: 'Use zod v4 strict contracts' });
  assert.ok(MemoryRecord.safeParse(r).success);
  assert.match(r.id, MEMORY_ID);
  assert.equal(r.title, 'Use zod v4 strict contracts', 'owner edits apply on approval');
  assert.deepEqual(r.source, { kind: 'task', task: 'T-ABCDEFGH' });
  assert.equal(r.status, 'active');
  const listed = store.list('woodland');
  assert.deepEqual(listed.records.map(x => x.id), [r.id]);
  assert.equal(listed.pending.length, 0);
  assert.equal(listed.totals.decision, 1);
  assert.equal(listed.totals.objective, 0);

  const q = await store.propose('woodland', { type: 'issue', title: 'Flaky test', body: 'The stdio test fails sometimes.', tags: [] });
  assert.equal(await store.reject('woodland', q.id), null);
  assert.equal(store.list('woodland').pending.length, 0);
  assert.equal(store.list('woodland').records.length, 1);
  await rejects(store.approve('woodland', q.id), 'proposal-not-found');
  await rejects(store.reject('woodland', 'P-AAAAAAAA'), 'proposal-not-found');
  await rejects(store.propose('woodland', { ...decision(), body: '' }), 'invalid');
  await rejects(store.propose('woodland', decision(), { source: 'panel' }), 'invalid');
});

test('duplicates: normalized content hash, duplicateOf, no second record on approval', async t => {
  const { store } = await setup(t);
  assert.equal(contentHash({ title: ' Use  ZOD v4 ', body: 'A\n\nb' }), contentHash({ title: 'use zod v4', body: 'a b' }));
  const record = await store.add('woodland', decision());
  const dup = await store.propose('woodland', { ...decision('USE   zod v4 for CONTRACTS'), type: 'requirement', tags: [] });
  assert.equal(dup.duplicateOf, record.id, 'type and tags are not part of the content hash');
  const again = await store.propose('woodland', decision('use zod v4 for contracts'));
  assert.equal(again.id, dup.id, 'identical pending content returns the pending proposal');
  assert.equal(store.list('woodland').pending.length, 1);
  const approved = await store.approve('woodland', dup.id);
  assert.equal(approved.id, record.id);
  assert.equal(store.records('woodland').length, 1, 'approving a duplicate creates no second record');
  const audit = store.audit('woodland');
  assert.deepEqual(audit.at(-1), { at: audit.at(-1).at, op: 'approve', id: record.id, source: 'panel', proposal: dup.id, duplicate: true });

  await rejects(store.add('woodland', decision()), 'duplicate');
  const other = await store.add('woodland', decision('Another decision', 'Different body.'));
  await rejects(store.update('woodland', other.id, { title: decision().title, body: decision().body }), 'duplicate');
  await store.archive('woodland', record.id);
  const fresh = await store.propose('woodland', decision());
  assert.equal(fresh.duplicateOf, null, 'archived records are not duplicates');
  const replacement = await store.approve('woodland', fresh.id);
  await rejects(store.restore('woodland', record.id), 'duplicate');
  await store.remove('woodland', replacement.id);
  assert.equal((await store.restore('woodland', record.id)).status, 'active');
});

test('update, archive, restore and delete; archived records hidden unless requested', async t => {
  const { store, advance } = await setup(t);
  const r = await store.add('woodland', { type: 'objective', title: 'Ship v1.0', body: '', tags: ['release', 'release'] });
  assert.deepEqual(r.tags, ['release'], 'tags are de-duplicated');
  advance(1000);
  const u = await store.update('woodland', r.id, { body: 'Tasks, memory and knowledge.' });
  assert.equal(u.body, 'Tasks, memory and knowledge.');
  assert.notEqual(u.updatedAt, r.updatedAt);
  assert.equal(u.createdAt, r.createdAt);
  await store.archive('woodland', r.id);
  assert.equal(store.list('woodland').records.length, 0);
  assert.equal(store.list('woodland', { includeArchived: true }).records[0].status, 'archived');
  assert.equal(store.list('woodland').totals.objective, 0, 'totals count active records');
  await store.restore('woodland', r.id);
  assert.equal(store.list('woodland').records.length, 1);
  assert.equal(await store.remove('woodland', r.id), null);
  assert.equal(store.records('woodland').length, 0);
  await rejects(store.update('woodland', r.id, { title: 'x' }), 'not-found');
  await rejects(store.archive('woodland', 'not-an-id'), 'invalid');
});

test('retention: expired summaries, progress, archived records and proposals are hidden, then purged on write', async t => {
  const { store, advance, memDir } = await setup(t);
  const keep = [];
  keep.push(await store.add('woodland', { type: 'objective', title: 'Objective', body: 'o', tags: [] }));
  keep.push(await store.add('woodland', { type: 'decision', title: 'Decision', body: 'd', tags: [] }));
  keep.push(await store.add('woodland', { type: 'requirement', title: 'Requirement', body: 'r', tags: [] }));
  keep.push(await store.add('woodland', { type: 'research', title: 'Research', body: 'x', tags: [] }));
  const summary = await store.add('woodland', { type: 'task-summary', title: 'Summary', body: 's', tags: [] });
  const progress = await store.add('woodland', { type: 'progress', title: 'Progress', body: 'p', tags: [] });
  const archived = await store.add('woodland', { type: 'decision', title: 'Old decision', body: 'old', tags: [] });
  await store.archive('woodland', archived.id);
  const proposal = await store.propose('woodland', { type: 'issue', title: 'Issue', body: 'i', tags: [] });

  advance(40 * DAY);
  assert.equal(store.records('woodland', { retentionDays: 30 }).length, keep.length, 'expired items are hidden from reads');
  assert.equal(store.list('woodland', { retentionDays: 30 }).pending.length, 0);
  assert.equal(store.records('woodland', { retentionDays: 365 }).length, 7, 'a longer retention keeps them');
  const onDisk = JSON.parse(await readFile(join(memDir('woodland'), 'records.json'), 'utf8'));
  assert.equal(onDisk.records.length, 7, 'reads never purge');

  await store.add('woodland', { type: 'issue', title: 'New issue', body: 'n', tags: [] }, { retentionDays: 30 });
  const after = JSON.parse(await readFile(join(memDir('woodland'), 'records.json'), 'utf8'));
  assert.deepEqual(after.records.map(r => r.id).sort(), [...keep.map(r => r.id), after.records.find(r => r.title === 'New issue').id].sort());
  const proposals = JSON.parse(await readFile(join(memDir('woodland'), 'proposals.json'), 'utf8'));
  assert.equal(proposals.proposals.length, 0);
  const purged = store.audit('woodland').filter(e => e.op === 'purge');
  assert.deepEqual(purged.map(e => e.id).sort(), [summary.id, progress.id, archived.id, proposal.id].sort());
  assert(purged.every(e => e.source === 'retention'));
});

test('bounds: record and pending limits, list limit and truncation', async t => {
  const { store } = await setup(t, { limits: { recordsMax: 3, pendingMax: 2 } });
  for (let i = 0; i < 3; i++) await store.add('woodland', { type: 'reference', title: `Ref ${i}`, body: `b${i}`, tags: [] });
  await rejects(store.add('woodland', { type: 'reference', title: 'Ref 4', body: 'b4', tags: [] }), 'full');
  await store.propose('woodland', { type: 'issue', title: 'A', body: 'a', tags: [] });
  const second = await store.propose('woodland', { type: 'issue', title: 'B', body: 'b', tags: [] });
  await rejects(store.propose('woodland', { type: 'issue', title: 'C', body: 'c', tags: [] }), 'pending-full');
  await rejects(store.approve('woodland', second.id), 'full');
  assert.equal(store.list('woodland').pending.length, 2, 'a refused approval leaves the proposal pending');
  const listed = store.list('woodland', { limit: 2 });
  assert.equal(listed.records.length, 2);
  assert.equal(listed.truncated, true);
  await rejects(store.add('woodland', { type: 'nope', title: 'x', body: '', tags: [] }), 'invalid');
  await rejects(store.add('woodland', { type: 'issue', title: 'x'.repeat(161), body: '', tags: [] }), 'invalid');
  await rejects(store.add('woodland', { type: 'issue', title: 'bad\ntitle', body: '', tags: [] }), 'invalid');
  await rejects(store.add('woodland', { type: 'issue', title: 'x', body: '', tags: ['Bad Tag'] }), 'invalid');
});

test('lock: a held lock refuses writes; a lock of a dead process is recovered', async t => {
  const { store, memDir } = await setup(t, { limits: { lockTimeoutMs: 120 } });
  await store.add('woodland', decision());
  const lock = join(memDir('woodland'), '.lock');
  const before = await readFile(join(memDir('woodland'), 'records.json'), 'utf8');
  await writeFile(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  await rejects(store.add('woodland', decision('Other', 'other')), 'locked');
  assert.equal(await readFile(join(memDir('woodland'), 'records.json'), 'utf8'), before, 'nothing written while locked');
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  await writeFile(lock, JSON.stringify({ pid: dead, at: new Date().toISOString() }));
  await store.add('woodland', decision('Other', 'other'));
  assert.equal(store.records('woodland').length, 2);
  await assert.rejects(stat(lock), { code: 'ENOENT' }, 'the lock is released');
});

test('atomic private files: modes, no temporary files, serialized concurrent writers, corrupt files fail closed', async t => {
  const { store, data, memDir } = await setup(t);
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => store.propose('woodland', { type: 'research', title: `Finding ${i}`, body: `Body ${i}`, tags: [] })));
  assert.equal(new Set(results.map(p => p.id)).size, 25);
  assert.equal(store.proposals('woodland').length, 25);
  await store.approve('woodland', results[0].id);
  const dir = memDir('woodland');
  for (const d of [join(data, 'projects'), join(data, 'projects', 'woodland'), dir]) assert.equal((await stat(d)).mode & 0o777, 0o700, d);
  for (const f of ['records.json', 'proposals.json', 'audit.jsonl']) assert.equal((await stat(join(dir, f))).mode & 0o777, 0o600, f);
  assert.deepEqual((await readdir(dir)).sort(), ['audit.jsonl', 'proposals.json', 'records.json']);
  JSON.parse(await readFile(join(dir, 'records.json'), 'utf8'));

  await writeFile(join(dir, 'records.json'), '{"schema":1,"records":[{"id":"M-AAAAAAAA"}]}');
  throwsCode(() => store.list('woodland'), 'corrupt');
  await rejects(store.add('woodland', decision()), 'corrupt');
  assert.equal(await readFile(join(dir, 'records.json'), 'utf8'), '{"schema":1,"records":[{"id":"M-AAAAAAAA"}]}', 'a damaged file is never overwritten');
});

test('symbolic links are refused at every level, before anything is written', async t => {
  const { dir, data, store, memDir } = await setup(t);
  const elsewhere = join(dir, 'elsewhere');
  await mkdir(elsewhere);
  // memory/ is a link
  await mkdir(join(data, 'projects', 'woodland'), { recursive: true });
  await symlink(elsewhere, memDir('woodland'));
  throwsCode(() => store.list('woodland'), 'unsafe');
  await rejects(store.propose('woodland', decision()), 'unsafe');
  assert.deepEqual(await readdir(elsewhere), [], 'nothing written through the link');
  // projects/<p> is a link
  await symlink(elsewhere, join(data, 'projects', 'airlock'));
  throwsCode(() => store.records('airlock'), 'unsafe');
  await rejects(store.add('airlock', decision()), 'unsafe');
  // records.json and audit.jsonl are links
  await store.add('smithy', decision());
  const target = join(elsewhere, 'target.json');
  await writeFile(target, '{"schema":1,"records":[]}');
  const smart = memDir('smithy');
  await rm(join(smart, 'records.json'));
  await symlink(target, join(smart, 'records.json'));
  throwsCode(() => store.list('smithy'), 'unsafe');
  await rm(join(smart, 'records.json'));
  await rm(join(smart, 'audit.jsonl'));
  await symlink(join(elsewhere, 'audit.jsonl'), join(smart, 'audit.jsonl'));
  await rejects(store.add('smithy', decision('Other', 'other')), 'unsafe');
  await assert.rejects(stat(join(smart, 'records.json')), { code: 'ENOENT' }, 'no data written when the audit log is unsafe');
  throwsCode(() => store.list('../etc'), 'project');
  throwsCode(() => store.list('Woodland'), 'project');
});

test('audit log records operation, id, time and source, never content', async t => {
  const { store, memDir } = await setup(t);
  const p = await store.propose('woodland', { type: 'decision', title: 'SECRET-TITLE', body: 'SECRET-BODY', tags: ['secret-tag'] });
  const r = await store.approve('woodland', p.id);
  await store.update('woodland', r.id, { body: 'SECRET-BODY-2' });
  await store.archive('woodland', r.id);
  await store.restore('woodland', r.id);
  await store.exportRecords('woodland', { source: 'admin' });
  await store.remove('woodland', r.id);
  const text = await readFile(join(memDir('woodland'), 'audit.jsonl'), 'utf8');
  assert.doesNotMatch(text, /SECRET|secret-tag/);
  const ops = text.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(ops.map(e => e.op), ['propose', 'approve', 'update', 'archive', 'restore', 'export', 'delete']);
  assert.deepEqual(ops.map(e => e.source), ['model', 'panel', 'panel', 'panel', 'panel', 'admin', 'panel']);
  for (const e of ops) {
    assert.ok(!Number.isNaN(Date.parse(e.at)));
    assert(Object.keys(e).every(k => ['at', 'op', 'id', 'source', 'proposal', 'count', 'duplicate', 'repeated', 'records', 'proposals'].includes(k)), JSON.stringify(e));
  }
});

test('audit log rotation bounds its size', async t => {
  const { store, memDir } = await setup(t, { limits: { auditRotateBytes: 600 } });
  for (let i = 0; i < 12; i++) await store.add('woodland', { type: 'reference', title: `R${i}`, body: `${i}`, tags: [] });
  const files = (await readdir(memDir('woodland'))).sort();
  assert.ok(files.includes('audit.1.jsonl'));
  for (const f of ['audit.jsonl', 'audit.1.jsonl']) assert.ok((await stat(join(memDir('woodland'), f))).size <= 600 + 200);
});

test('search ranks title over tags over body, filters by type and skips archived records by default', async t => {
  const { store, advance } = await setup(t);
  const body = await store.add('woodland', { type: 'research', title: 'Notes', body: 'The graph cache is rebuilt nightly.', tags: [] });
  advance(1000);
  const tagged = await store.add('woodland', { type: 'decision', title: 'Storage', body: 'Use files.', tags: ['graph'] });
  advance(1000);
  const titled = await store.add('woodland', { type: 'research', title: 'Graph layout', body: 'Force directed.', tags: [] });
  advance(1000);
  const archived = await store.add('woodland', { type: 'research', title: 'Graph archive', body: 'Old.', tags: [] });
  await store.archive('woodland', archived.id);
  assert.deepEqual(store.list('woodland', { query: 'graph' }).records.map(r => r.id), [titled.id, tagged.id, body.id]);
  assert.deepEqual(store.list('woodland', { query: 'GRÁPH' }).records.map(r => r.id), [titled.id, tagged.id, body.id], 'case and accents are ignored');
  assert.deepEqual(store.list('woodland', { query: 'gra' }).records.map(r => r.id), [titled.id, tagged.id, body.id], 'prefix matches');
  assert.deepEqual(store.list('woodland', { query: 'graph', type: 'research' }).records.map(r => r.id), [titled.id, body.id]);
  assert.ok(store.list('woodland', { query: 'graph', includeArchived: true }).records.some(r => r.id === archived.id));
  assert.deepEqual(store.list('woodland', { query: 'kubernetes' }).records, []);
  assert.deepEqual(store.list('woodland').records.map(r => r.id), [titled.id, tagged.id, body.id], 'no query: newest first');
  assert.deepEqual(tokenize('The C++ Graph-cache, v2!'), ['graph', 'cache', 'v2']);
  assert.equal(rank([], 'x').length, 0);
});

test('projects are isolated; export and delete act on one project and keep the audit log', async t => {
  const { store, memDir } = await setup(t);
  const wl = await store.add('woodland', decision());
  await store.add('airlock', { type: 'objective', title: 'Airlock only', body: 'a', tags: [] });
  await store.propose('woodland', { type: 'issue', title: 'Pending', body: 'p', tags: [] });
  assert.deepEqual(store.records('airlock').map(r => r.title), ['Airlock only']);
  assert.equal(store.list('smithy').records.length, 0);
  await store.archive('woodland', wl.id);
  const exported = await store.exportRecords('woodland', { source: 'admin' });
  assert.deepEqual(exported.map(r => r.id), [wl.id], 'archived records are exported, proposals are not');
  assert.deepEqual(await store.deleteAll('woodland'), { records: 1, proposals: 1 });
  assert.equal(store.records('woodland').length, 0);
  assert.equal(store.proposals('woodland').length, 0);
  assert.equal(store.records('airlock').length, 1);
  assert.deepEqual((await readdir(memDir('woodland'))).sort(), ['audit.jsonl']);
  assert.deepEqual(store.audit('woodland').at(-1), { at: store.audit('woodland').at(-1).at, op: 'delete-all', id: null, source: 'admin', records: 1, proposals: 1 });
  assert.deepEqual(await store.deleteAll('smithy'), { records: 0, proposals: 0 }, 'nothing to delete creates nothing');
});

test('import plans and applies portable records with new ids, source "import" and duplicate skipping', async t => {
  const { store } = await setup(t);
  await store.add('woodland', decision());
  const items = [
    { ...decision(), status: 'active', createdAt: '2025-12-01T00:00:00Z', updatedAt: '2025-12-02T00:00:00Z' },
    { type: 'objective', title: 'Imported objective', body: 'i', tags: [], status: 'active', createdAt: '2025-12-01T00:00:00Z', updatedAt: '2025-12-02T00:00:00Z' },
    { type: 'objective', title: 'Imported objective', body: 'i', tags: [], status: 'active', createdAt: '2025-12-01T00:00:00Z', updatedAt: '2025-12-02T00:00:00Z' },
    { type: 'progress', title: 'Ancient progress', body: 'p', tags: [], status: 'active', createdAt: '2020-01-01T00:00:00Z', updatedAt: '2020-01-01T00:00:00Z' }
  ];
  assert.deepEqual(store.planImport('woodland', items), { added: 1, skipped: 3, fits: true });
  assert.deepEqual(await store.importRecords('woodland', items), { added: 1, skipped: 3 });
  const imported = store.records('woodland').find(r => r.title === 'Imported objective');
  assert.deepEqual(imported.source, { kind: 'import', task: null });
  assert.equal(imported.updatedAt, '2025-12-02T00:00:00.000Z');
  assert.ok(store.audit('woodland').some(e => e.op === 'import' && e.id === imported.id));
});

test('review finding 6: proposals that would exceed the readable size are refused and the store stays readable', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const data = await mkdtemp(join(tmpdir(), 'aw-memfull-'));
  try {
    const store = createMemoryStore({ dataDir: data, limits: { proposalsFileBytes: 64 * 1024 } });
    let refused = 0;
    for (let i = 0; i < 20; i++) {
      try { await store.propose('woodland', { type: 'research', title: `Big ${i}`, body: `漢字${i} `.repeat(1500), tags: [] }, { source: 'model' }); }
      catch (e) { assert.equal(e.code, 'pending-full'); refused++; }
    }
    assert(refused > 0, 'some proposals were refused');
    const pending = store.proposals('woodland');
    assert(pending.length > 0 && pending.length < 20, 'the store is still readable and keeps the accepted proposals');
  } finally { await rm(data, { recursive: true, force: true }); }
});
