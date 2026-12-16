// Event engine, read side: incremental reading, partial lines, malformed
// records, replaced and deleted files, epoch-driven rebuild (AC-B11), bounds
// and symbolic link refusal. Temporary directories only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, stat, symlink, truncate, unlink, utimes, writeFile, rename } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore, StoreUnavailableError } from '../events/store.mjs';
import { toRecords } from './fixtures/agent-records.mjs';
import { trace, BASE_TIME } from './fixtures/agent-traces.mjs';

const NOW = () => new Date(BASE_TIME + 3_600_000);

async function sandbox() {
  const data = await mkdtemp(join(tmpdir(), 'aw-store-'));
  const dir = join(data, 'projects', 'woodland', 'events');
  await mkdir(dir, { recursive: true });
  return { data, dir, cleanup: () => rm(data, { recursive: true, force: true }) };
}

function sampleRecords(n, startMs = 0) {
  const t = trace('/x');
  for (let i = 0; i < n; i++) t.start(startMs + i * 10, 'sess', `agent-${startMs}-${i}`);
  return toRecords(t.steps);
}
const lines = records => records.map(r => JSON.stringify(r) + '\n').join('');

test('reads incrementally and only the appended bytes', async () => {
  const s = await sandbox();
  try {
    const file = join(s.dir, '2026-12-13.jsonl');
    const first = sampleRecords(3);
    await writeFile(file, lines(first));
    const store = new EventStore({ data: s.data, project: 'woodland', now: NOW });
    let r = await store.refresh();
    assert.equal(r.present, true);
    assert.equal(r.records.length, 3);
    const v1 = r.version;
    r = await store.refresh();
    assert.equal(r.version, v1, 'no change, same version');
    const state = store.files.get('2026-12-13.jsonl');
    const offset = state.offset;
    await appendFile(file, lines(sampleRecords(2, 1000)));
    r = await store.refresh();
    assert.equal(r.records.length, 5);
    assert(store.files.get('2026-12-13.jsonl').offset > offset);
    assert.notEqual(r.version, v1);
  } finally { await s.cleanup(); }
});

test('a partial trailing line is held until it is completed; malformed lines are counted, never fatal', async () => {
  const s = await sandbox();
  try {
    const file = join(s.dir, '2026-12-13.jsonl');
    const [a, b] = sampleRecords(2);
    const text = JSON.stringify(b);
    await writeFile(file, JSON.stringify(a) + '\n' + text.slice(0, 20));
    const store = new EventStore({ data: s.data, project: 'woodland', now: NOW });
    let r = await store.refresh();
    assert.deepEqual([r.records.length, r.malformed], [1, 0], 'the torn line is not counted yet');
    await appendFile(file, text.slice(20) + '\n');
    r = await store.refresh();
    assert.deepEqual([r.records.length, r.malformed], [2, 0]);
    const other = { ...a, id: 'ffffffffffffffff', project: 'airlock' };
    const extra = { ...a, id: 'eeeeeeeeeeeeeeee', cwd: '/secret' };
    await appendFile(file, ['{broken', '[]', '"x"', JSON.stringify({ ...a, v: 2 }), JSON.stringify(other), JSON.stringify(extra), 'x'.repeat(5000)].join('\n') + '\n');
    r = await store.refresh();
    assert.deepEqual([r.records.length, r.malformed], [2, 7], 'invalid, foreign-project, unknown-version and oversized lines are skipped');
  } finally { await s.cleanup(); }
});

test('AC-B11: replaced, truncated and deleted files and an epoch change rebuild the read model', async () => {
  const s = await sandbox();
  try {
    const file = join(s.dir, '2026-12-13.jsonl');
    await writeFile(file, lines(sampleRecords(4)));
    await writeFile(join(s.dir, '2026-12-12.jsonl'), lines(sampleRecords(2, 5000)));
    const store = new EventStore({ data: s.data, project: 'woodland', now: NOW });
    assert.equal((await store.refresh()).records.length, 6);
    // Replaced by a new file (new inode): re-read from the start.
    await writeFile(file + '.new', lines(sampleRecords(1, 9000)));
    await rename(file + '.new', file);
    assert.equal((await store.refresh()).records.length, 3);
    // Truncated and rewritten in place past the previous offset (same inode):
    // detected by the changed leading bytes and re-read from the start.
    await truncate(file, 0);
    const rewritten = sampleRecords(2, 12000);
    await appendFile(file, lines(rewritten));
    const ids = (await store.refresh()).records.map(x => x.id);
    assert.equal(ids.length, 4);
    assert(rewritten.every(x => ids.includes(x.id)), 'the rewritten records are read completely');
    // Truncated to a shorter length: re-read from the start.
    await truncate(file, 0);
    assert.equal((await store.refresh()).records.length, 2);
    await appendFile(file, lines(rewritten));
    // Deleted file: its records are dropped.
    await unlink(join(s.dir, '2026-12-12.jsonl'));
    assert.equal((await store.refresh()).records.length, 2);
    // Epoch change: the whole model is discarded and rebuilt from the log.
    store.files.get('2026-12-13.jsonl').records.push({ fake: true });
    await writeFile(join(s.data, 'projects', 'woodland', 'epoch'), 'abc\n');
    const r = await store.refresh();
    assert.equal(r.records.length, 2);
    assert(r.records.every(x => !x.fake));
    // Whole project deleted: no data, nothing thrown.
    await rm(join(s.data, 'projects', 'woodland'), { recursive: true });
    assert.deepEqual(await store.refresh(), { present: false, records: [], malformed: 0, truncated: false, version: store.version });
  } finally { await s.cleanup(); }
});

test('symbolic links are never followed', async () => {
  const s = await sandbox();
  try {
    const elsewhere = await mkdtemp(join(tmpdir(), 'aw-elsewhere-'));
    await writeFile(join(elsewhere, 'x.jsonl'), lines(sampleRecords(3)));
    await symlink(join(elsewhere, 'x.jsonl'), join(s.dir, '2026-12-13.jsonl'));
    const store = new EventStore({ data: s.data, project: 'woodland', now: NOW });
    assert.equal((await store.refresh()).records.length, 0, 'a linked daily file is ignored');
    await rm(join(s.data, 'projects', 'woodland'), { recursive: true });
    await symlink(elsewhere, join(s.data, 'projects', 'woodland'));
    await assert.rejects(store.refresh(), StoreUnavailableError, 'a linked project directory makes the store unavailable');
    await rm(elsewhere, { recursive: true, force: true });
  } finally { await s.cleanup(); }
});

test('bounds: retention, byte budget (newest files first) and record cap (newest records first)', async () => {
  const s = await sandbox();
  try {
    await writeFile(join(s.dir, '2026-11-01.jsonl'), lines(sampleRecords(5)));      // older than 14 days
    await writeFile(join(s.dir, '2026-12-11.jsonl'), lines(sampleRecords(5, 100)));
    await writeFile(join(s.dir, '2026-12-13.jsonl'), lines(sampleRecords(5, 200)));
    await writeFile(join(s.dir, 'other.jsonl'), lines(sampleRecords(5, 300)));      // not a daily file
    let r = await new EventStore({ data: s.data, project: 'woodland', now: NOW }).refresh();
    assert.deepEqual([r.records.length, r.truncated], [10, false]);
    const oneFile = Buffer.byteLength(lines(sampleRecords(5, 200)));
    r = await new EventStore({ data: s.data, project: 'woodland', now: NOW, maxBytes: oneFile + 10 }).refresh();
    assert.deepEqual([r.records.length, r.truncated], [5, true]);
    r = await new EventStore({ data: s.data, project: 'woodland', now: NOW, maxRecords: 7 }).refresh();
    assert.equal(r.records.length, 7);
    assert.equal(r.truncated, true);
  } finally { await s.cleanup(); }
});

test('concurrent refreshes share one pass', async () => {
  const s = await sandbox();
  try {
    await writeFile(join(s.dir, '2026-12-13.jsonl'), lines(sampleRecords(3)));
    const store = new EventStore({ data: s.data, project: 'woodland', now: NOW });
    const [a, b] = await Promise.all([store.refresh(), store.refresh()]);
    assert.strictEqual(a, b);
  } finally { await s.cleanup(); }
});

// ---- Review findings (consolidated Codex review of the v0.2.0 RC) ------------------

test('finding 1/2: a linked projects/ directory or epoch file makes the store unavailable; a FIFO epoch cannot block', async () => {
  const s = await sandbox();
  try {
    await writeFile(join(s.dir, '2026-12-13.jsonl'), lines(sampleRecords(2)));
    const store = new EventStore({ data: s.data, project: 'woodland', now: NOW });
    const elsewhere = await mkdtemp(join(tmpdir(), 'aw-epoch-'));
    await writeFile(join(elsewhere, 'epoch'), 'x'.repeat(10_000));
    await symlink(join(elsewhere, 'epoch'), join(s.data, 'projects', 'woodland', 'epoch'));
    await assert.rejects(store.refresh(), StoreUnavailableError, 'linked epoch');
    await rm(join(s.data, 'projects', 'woodland', 'epoch'));
    execFileSync('mkfifo', [join(s.data, 'projects', 'woodland', 'epoch')]);
    const started = Date.now();
    await assert.rejects(store.refresh(), StoreUnavailableError, 'FIFO epoch');
    assert(Date.now() - started < 2000, 'no blocking on a FIFO');
    await rm(join(s.data, 'projects', 'woodland', 'epoch'));
    assert.equal((await store.refresh()).records.length, 2);
    // projects/ itself replaced by a link.
    await rename(join(s.data, 'projects'), join(elsewhere, 'projects'));
    await symlink(join(elsewhere, 'projects'), join(s.data, 'projects'));
    await assert.rejects(new EventStore({ data: s.data, project: 'woodland', now: NOW }).refresh(), StoreUnavailableError, 'linked projects/');
    await rm(elsewhere, { recursive: true, force: true });
  } finally { await s.cleanup(); }
});

test('finding 6: same-size rewrites and rewrites of the last line before the offset are detected', async () => {
  const s = await sandbox();
  try {
    const file = join(s.dir, '2026-12-13.jsonl');
    const records = sampleRecords(3);
    await writeFile(file, lines(records));
    const store = new EventStore({ data: s.data, project: 'woodland', now: NOW });
    assert.equal((await store.refresh()).records.length, 3);
    // Same size, middle line replaced (head and tail unchanged).
    const replaced = { ...records[1], id: 'abcdefabcdefabcd' };
    await writeFile(file, lines([records[0], replaced, records[2]]));
    await utimes(file, new Date(), new Date(Date.now() + 5000));
    let ids = (await store.refresh()).records.map(r => r.id);
    assert(ids.includes(replaced.id) && !ids.includes(records[1].id), 'same-size rewrite re-read');
    // Last line rewritten and the file grown: the tail fingerprint differs.
    const last = { ...records[2], id: 'fedcbafedcbafedc' };
    const extra = sampleRecords(1, 9000);
    await writeFile(file, lines([records[0], replaced, last, ...extra]));
    ids = (await store.refresh()).records.map(r => r.id);
    assert(ids.includes(last.id) && !ids.includes(records[2].id) && ids.includes(extra[0].id), 'tail rewrite re-read');
    assert.equal(ids.length, 4);
  } finally { await s.cleanup(); }
});

test('finding 7: a newest file larger than the byte budget keeps its most recent records', async () => {
  const s = await sandbox();
  try {
    const all = sampleRecords(20);
    await writeFile(join(s.dir, '2026-12-13.jsonl'), lines(all));
    const lineBytes = Buffer.byteLength(lines(all.slice(0, 1)));
    const store = new EventStore({ data: s.data, project: 'woodland', now: NOW, maxBytes: lineBytes * 5 + 10 });
    let r = await store.refresh();
    assert.equal(r.present, true);
    assert.equal(r.truncated, true);
    assert.deepEqual(r.records.map(x => x.id), all.slice(-5).map(x => x.id), 'the newest complete lines');
    assert.equal(r.malformed, 0, 'the cut line is skipped, not counted as malformed');
    await appendFile(join(s.dir, '2026-12-13.jsonl'), lines(sampleRecords(2, 5000)));
    r = await store.refresh();
    assert.equal(r.records.length, 7, 'appends after a tail start are read incrementally');
    // Per-file record cap.
    const capped = await new EventStore({ data: s.data, project: 'woodland', now: NOW, maxRecords: 4 }).refresh();
    assert.equal(capped.records.length, 4);
    assert.equal(capped.truncated, true);
  } finally { await s.cleanup(); }
});

test('follow-up: tail start at a line boundary, window advance, per-file cap by time, fingerprints checked at unchanged size and time', async () => {
  const s = await sandbox();
  try {
    const file = join(s.dir, '2026-12-13.jsonl');
    const all = sampleRecords(20);
    await writeFile(file, lines(all));
    const lineBytes = Buffer.byteLength(lines(all.slice(0, 1)));
    // Budget of exactly five lines: the tail starts on a line boundary and keeps all five.
    const exact = new EventStore({ data: s.data, project: 'woodland', now: NOW, maxBytes: lineBytes * 5 });
    assert.deepEqual((await exact.refresh()).records.map(x => x.id), all.slice(-5).map(x => x.id));
    // The window moves forward once the file grew by more than one budget.
    await appendFile(file, lines(sampleRecords(12, 50_000)));
    assert.equal((await exact.refresh()).records.length, 5, 'the retained window stays bounded');
    // Per-file cap keeps the newest by time, not by position.
    const shuffled = sampleRecords(6, 90_000).reverse();
    await writeFile(join(s.dir, '2026-12-12.jsonl'), lines(shuffled));
    const capped = await new EventStore({ data: s.data, project: 'woodland', now: NOW, maxRecords: 3, maxBytes: 1e9 }).refresh();
    assert.deepEqual(capped.records.map(x => x.at).sort(), [...capped.records.map(x => x.at)].sort());
    assert(capped.records.every(x => x.at >= [...all, ...shuffled].map(r => r.at).sort().at(-3)), 'the three newest records overall');
    // A rewrite that keeps size and modification time is still detected by the head fingerprint.
    await rm(join(s.dir, '2026-12-12.jsonl'));
    const small = sampleRecords(3, 200_000);
    const third = join(s.dir, '2026-12-11.jsonl');
    await writeFile(third, lines(small));
    const store = new EventStore({ data: s.data, project: 'woodland', now: NOW });
    await store.refresh();
    const changed = { ...small[0], id: '0123456789abcdef' };
    await writeFile(third, lines([changed, small[1], small[2]]));
    // Simulate an unchanged modification time exactly (utimes loses sub-millisecond precision).
    store.files.get('2026-12-11.jsonl').mtimeMs = (await stat(third)).mtimeMs;
    const ids = (await store.refresh()).records.map(x => x.id);
    assert(ids.includes(changed.id) && !ids.includes(small[0].id));
  } finally { await s.cleanup(); }
});
