// Event engine, write side: privacy filtering (AC-B01), non-blocking collector
// process (AC-B02), project filtering (AC-B03), concurrent writers (AC-B04),
// file permissions and retention pruning. Temporary directories only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ingest } from '../events/ingest.mjs';
import { validateRecord, recordKeys } from '../events/schema.mjs';
import { normalizeHookPayload, pseudonymizer } from '../events/normalize.mjs';
import { projectForCwd, readKey } from '../events/layout.mjs';
import { deleteProject } from '../events/manage.mjs';
import { SAMPLE_PROJECTS as BUILTIN_PROJECTS, sampleConfig } from './fixtures/sample-projects.mjs';
const PROJECT_ROOTS = Object.fromEntries(BUILTIN_PROJECTS.map(p => [p.id, p.roots[0]]));
import { PROJECT_IDS } from '../shared/contract.mjs';
import { evidenceTraces, trace, BASE_TIME } from './fixtures/agent-traces.mjs';

import { loadRoots } from '../workspace/roots.mjs';
const COLLECTOR = new URL('../events/collector.mjs', import.meta.url).pathname;

async function sandbox() {
  // Canonical (macOS /var -> /private/var), so lexical and resolved paths agree
  // and only real symbolic links inside the sandbox can make them differ.
  const home = realpathSync(await mkdtemp(join(tmpdir(), 'aw-events-')));
  for (const relative of Object.values(PROJECT_ROOTS)) await mkdir(join(home, relative), { recursive: true });
  // The registry the generated hooks pass to the collector (--config).
  const config = join(home, 'workspace.json');
  await writeFile(config, JSON.stringify(sampleConfig()));
  return { home, config, data: join(home, 'agent-workspace-data'), wl: join(home, PROJECT_ROOTS.woodland), cleanup: () => rm(home, { recursive: true, force: true }) };
}

async function readLines(data, project = 'woodland') {
  const dir = join(data, 'projects', project, 'events');
  if (!existsSync(dir)) return [];
  let lines = [];
  for (const f of (await readdir(dir)).sort()) lines = lines.concat((await readFile(join(dir, f), 'utf8')).split('\n').filter(Boolean));
  return lines;
}

function runCollector(args, input) {
  const child = spawn(process.execPath, [COLLECTOR, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  return once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
}

test('no project is built in: projects come only from the registry', () => {
  assert.deepEqual([...PROJECT_IDS], []);
});

test('AC-B01: stored records hold allowlisted metadata only (real-evidence traces with sentinels)', async () => {
  const s = await sandbox();
  try {
    let written = 0;
    for (const t of evidenceTraces(s.wl)) {
      for (const step of t.steps) {
        const payload = { ...step.payload, prompt_id: 'prompt-raw', permission_mode: 'default', model: 'SECRET-MODEL', scratchpad_dir: `${s.home}/SECRET` };
        if (ingest(JSON.stringify(payload), { data: s.data, home: s.home, configFile: s.config, retentionDays: 14, now: new Date(BASE_TIME + step.atMs) })) written++;
      }
    }
    const lines = await readLines(s.data);
    assert.equal(lines.length, written);
    assert.equal(written, 34, 'every recorded event of the evidence is kept');
    const text = lines.join('\n');
    for (const forbidden of ['SECRET', s.home, '/private', 'transcript', 'session-', 'agent-x', 'toolu-', 'prompt-raw', 'cwd']) {
      assert(!text.includes(forbidden), `the log must not contain ${forbidden}`);
    }
    for (const line of lines) {
      const r = JSON.parse(line);
      assert(validateRecord(r, 'woodland'), line);
      assert.deepEqual(Object.keys(r), recordKeys(r.event, r.tool), 'exact allowlisted key set');
    }
  } finally { await s.cleanup(); }
});

test('AC-B01: normalization never copies prompts, outputs, messages, errors or unknown values', () => {
  const p = pseudonymizer(Buffer.alloc(32, 1));
  const ctx = { pseudo: p, project: 'woodland', id: '0123456789abcdef', receivedAt: '2026-12-13T10:00:00.000Z' };
  const t = trace('/x');
  t.launched(0, 's', 'caller', 'tu', 'child', { status: 'completed' }).launchFailed(1, 's', null, 'tu2').stop(2, 's', 'a')
    .raw(3, { hook_event_name: 'SessionEnd', session_id: 's', reason: 'SECRET-REASON' })
    .raw(4, { hook_event_name: 'SubagentStart', session_id: 's', agent_id: 'a', agent_type: 'bad type SECRET' })
    .raw(5, { hook_event_name: 'PostToolUse', session_id: 's', tool_name: 'Agent', tool_use_id: 'x', tool_response: { status: 'Has Spaces SECRET', agentId: 'c' } });
  for (const { payload } of t.steps) {
    const r = normalizeHookPayload(payload, ctx);
    assert(r && validateRecord(r, 'woodland'));
    assert(!JSON.stringify(r).includes('SECRET'));
  }
  assert.equal(normalizeHookPayload({ hook_event_name: 'SessionStart' }, ctx), null, 'a record needs a session');
  for (const ignored of [
    { hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'Bash', tool_input: { command: 'SECRET' } },
    { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: 'SECRET' },
    { hook_event_name: 'Notification', session_id: 's', message: 'SECRET' },
    null, [], 'x', 42, { hook_event_name: '__proto__' }
  ]) assert.equal(normalizeHookPayload(ignored, ctx), null);
});

test('AC-B03: events outside the configured projects leave no trace', async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.home, 'Projects/woodland-worktree'), { recursive: true });
    await mkdir(join(s.home, 'outside'), { recursive: true });
    await symlink(join(s.home, 'outside'), join(s.wl, 'link-out'));
    const foreign = [
      join(s.home, 'Projects/Other'), join(s.home, 'Projects/woodland-worktree'), join(s.home, 'Projects'), s.home,
      join(s.wl, '..', 'Airlock-Lab-copy'), join(s.wl, 'link-out'), join(s.wl, 'link-out', 'deeper'),
      join(s.wl, 'does-not-exist'), 'relative/path', '', null, 42
    ];
    for (const cwd of foreign) {
      const payload = { hook_event_name: 'SessionStart', session_id: 'sess', source: 'startup', cwd };
      assert.equal(ingest(JSON.stringify(payload), { data: s.data, home: s.home, configFile: s.config, retentionDays: 14 }), false, String(cwd));
    }
    assert(!existsSync(s.data), 'no data directory, key or file is created for foreign events');
    // Inside a project (root or subdirectory) is recorded under that project only.
    await mkdir(join(s.wl, 'src', 'deep'), { recursive: true });
    assert.equal(projectForCwd(join(s.wl, 'src', 'deep'), s.home, loadRoots(s.config)), 'woodland');
    assert.equal(projectForCwd(join(s.home, PROJECT_ROOTS.airlock), s.home, loadRoots(s.config)), 'airlock');
    // A root that does not exist matches nothing, even lexically identical paths.
    await rm(join(s.home, PROJECT_ROOTS.smithy), { recursive: true });
    assert.equal(projectForCwd(join(s.home, PROJECT_ROOTS.smithy), s.home, loadRoots(s.config)), null);
    assert(ingest(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'sess', source: 'startup', cwd: join(s.wl, 'src', 'deep') }), { data: s.data, home: s.home, configFile: s.config, retentionDays: 14 }));
    assert.deepEqual(await readdir(join(s.data, 'projects')), ['woodland']);
  } finally { await s.cleanup(); }
});

test('AC-B03: unrecorded events and non-agent tools are dropped before anything is created', async () => {
  const s = await sandbox();
  try {
    for (const payload of [
      { hook_event_name: 'PreToolUse', session_id: 's', cwd: s.wl, tool_name: 'Bash', tool_input: { command: 'ls' } },
      { hook_event_name: 'PostToolUse', session_id: 's', cwd: s.wl, tool_name: 'Read', tool_input: {}, tool_response: {} },
      { hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: s.wl, prompt: 'SECRET' },
      { hook_event_name: 'SessionStart', cwd: s.wl },
      { hook_event_name: 'SessionStart', session_id: 42, cwd: s.wl }
    ]) assert.equal(ingest(JSON.stringify(payload), { data: s.data, home: s.home, configFile: s.config, retentionDays: 14 }), false);
    assert(!existsSync(s.data), 'nothing is created, not even for an approved project');
  } finally { await s.cleanup(); }
});

test('AC-B02: the collector process is silent, always exits 0 and is a no-op without its marker', async () => {
  const s = await sandbox();
  try {
    const args = ['--data', s.data, '--home', s.home, '--config', s.config, '--agent-workspace-hook', '1'];
    const good = JSON.stringify({ hook_event_name: 'SubagentStart', session_id: 'sess', agent_id: 'agent', agent_type: 'probe-reader', cwd: s.wl });
    assert.deepEqual(await runCollector(args, good), { code: 0, stdout: '', stderr: '' });
    for (const junk of ['{not json', '', 'null', '[]', JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', cwd: '/elsewhere' })]) {
      assert.deepEqual(await runCollector(args, junk), { code: 0, stdout: '', stderr: '' });
    }
    assert.deepEqual(await runCollector(args, 'x'.repeat(5 * 1024 * 1024)), { code: 0, stdout: '', stderr: '' }, 'oversized input');
    for (const bad of [
      ['--data', s.data, '--home', s.home, '--config', s.config],                // marker missing
      ['--data', 'relative', '--home', s.home, '--agent-workspace-hook', '1'],  // relative data path
      ['--home', s.home, '--agent-workspace-hook', '1'],                        // data missing
      ['--data', s.data, '--home', s.home, '--config', s.config, '--agent-workspace-hook', '2']
    ]) assert.deepEqual(await runCollector(bad, good), { code: 0, stdout: '', stderr: '' });
    assert.equal((await readLines(s.data)).length, 1, 'only the valid invocation wrote a record');
  } finally { await s.cleanup(); }
});

test('AC-B04: concurrent first use creates one key and loses no event (4 rounds x 32 processes)', async () => {
  for (let round = 0; round < 4; round++) {
    const s = await sandbox();
    try {
      const args = ['--data', s.data, '--home', s.home, '--config', s.config, '--agent-workspace-hook', '1'];
      const n = 32;
      const results = await Promise.all(Array.from({ length: n }, (_, i) => runCollector(args, JSON.stringify({
        hook_event_name: 'SubagentStart', session_id: 'same', agent_id: `agent-${i}`, agent_type: 'probe-reader', cwd: s.wl
      }))));
      assert(results.every(r => r.code === 0 && r.stdout === '' && r.stderr === ''));
      const lines = await readLines(s.data);
      assert.equal(lines.length, n, `round ${round}: every event is written`);
      const records = lines.map(l => JSON.parse(l));
      assert(records.every(r => validateRecord(r, 'woodland')), 'no torn or interleaved line');
      assert.equal(new Set(records.map(r => r.session)).size, 1, 'one key: every process computed the same session pseudonym');
      assert.equal(new Set(records.map(r => r.agent)).size, n);
      assert.deepEqual((await readdir(join(s.data, 'projects', 'woodland'))).sort(), ['events', 'pseudonym.key'], 'no temporary key file is left');
    } finally { await s.cleanup(); }
  }
});

test('files and directories are private; symbolic links are not followed', async () => {
  const s = await sandbox();
  try {
    const now = new Date(BASE_TIME);
    assert(ingest(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', source: 'startup', cwd: s.wl }), { data: s.data, home: s.home, configFile: s.config, retentionDays: 14, now }));
    const p = join(s.data, 'projects', 'woodland');
    assert.equal((await stat(p)).mode & 0o777, 0o700);
    assert.equal((await stat(join(p, 'events'))).mode & 0o777, 0o700);
    assert.equal((await stat(join(p, 'pseudonym.key'))).mode & 0o777, 0o600);
    assert.equal((await stat(join(p, 'events', '2026-12-13.jsonl'))).mode & 0o777, 0o600);
    // A daily file replaced by a symbolic link is not written through.
    const target = join(s.home, 'victim.txt');
    await writeFile(target, 'unchanged');
    await symlink(target, join(p, 'events', '2026-12-14.jsonl'));
    assert.throws(() => ingest(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', source: 'startup', cwd: s.wl }), { data: s.data, home: s.home, configFile: s.config, retentionDays: 14, now: new Date(BASE_TIME + 86_400_000) }));
    assert.equal(await readFile(target, 'utf8'), 'unchanged');
  } finally { await s.cleanup(); }
});

test('retention: the first write of a day prunes that project\'s files older than the retention period', async () => {
  const s = await sandbox();
  try {
    const dir = join(s.data, 'projects', 'woodland', 'events');
    await mkdir(dir, { recursive: true });
    for (const day of ['2026-11-01', '2026-11-28', '2026-11-29', '2026-12-12']) await writeFile(join(dir, `${day}.jsonl`), '');
    await writeFile(join(dir, 'notes.txt'), 'kept: not a daily file');
    const payload = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', source: 'startup', cwd: s.wl });
    assert(ingest(payload, { data: s.data, home: s.home, configFile: s.config, retentionDays: 14, now: new Date('2026-12-13T08:00:00.000Z') }));
    assert.deepEqual((await readdir(dir)).sort(), ['2026-11-29.jsonl', '2026-12-12.jsonl', '2026-12-13.jsonl', 'notes.txt']);
  } finally { await s.cleanup(); }
});

// ---- Review findings (consolidated Codex review of the v0.2.0 RC) ------------------

test('finding 1: linked project or projects/ directories are never written through', async () => {
  const s = await sandbox();
  try {
    const payload = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', source: 'startup', cwd: s.wl });
    const airlockPayload = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', source: 'startup', cwd: join(s.home, PROJECT_ROOTS.airlock) });
    assert(ingest(airlockPayload, { data: s.data, home: s.home, configFile: s.config, retentionDays: 14 }));
    const airlock = join(s.data, 'projects', 'airlock');
    const before = [await readFile(join(airlock, 'pseudonym.key')), await readLines(s.data, 'airlock')];
    // projects/woodland -> projects/airlock
    await symlink(airlock, join(s.data, 'projects', 'woodland'));
    assert.throws(() => ingest(payload, { data: s.data, home: s.home, configFile: s.config, retentionDays: 14 }));
    assert.deepEqual([await readFile(join(airlock, 'pseudonym.key')), await readLines(s.data, 'airlock')], before, 'airlock key and log untouched');
    await rm(join(s.data, 'projects', 'woodland'));
    // projects/ -> a directory elsewhere
    const elsewhere = realpathSync(await mkdtemp(join(tmpdir(), 'aw-outside-')));
    await rename(join(s.data, 'projects'), join(elsewhere, 'projects'));
    await symlink(join(elsewhere, 'projects'), join(s.data, 'projects'));
    assert.throws(() => ingest(payload, { data: s.data, home: s.home, configFile: s.config, retentionDays: 14 }));
    assert(!existsSync(join(elsewhere, 'projects', 'woodland')), 'nothing created through the link');
    // The admin CLI refuses to delete through a linked projects/.
    await mkdir(join(elsewhere, 'projects', 'woodland'));
    await writeFile(join(elsewhere, 'projects', 'woodland', 'keep.txt'), 'keep');
    await assert.rejects(deleteProject({ data: s.data, project: 'woodland', confirm: 'woodland' }), /not a plain directory/);
    assert(existsSync(join(elsewhere, 'projects', 'woodland', 'keep.txt')));
    await rm(elsewhere, { recursive: true, force: true });
  } finally { await s.cleanup(); }
});

test('finding 8: FIFOs in place of the key or a daily file never block the collector', async () => {
  const s = await sandbox();
  try {
    const args = ['--data', s.data, '--home', s.home, '--config', s.config, '--agent-workspace-hook', '1'];
    const payload = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', source: 'startup', cwd: s.wl });
    const dir = join(s.data, 'projects', 'woodland');
    await mkdir(join(dir, 'events'), { recursive: true });
    execFileSync('mkfifo', [join(dir, 'pseudonym.key')]);
    let started = Date.now();
    assert.deepEqual(await runCollector(args, payload), { code: 0, stdout: '', stderr: '' });
    assert(Date.now() - started < 3000, 'a FIFO key does not block');
    assert.equal(readKey(s.data, 'woodland'), null, 'the server-side key read does not block either');
    await rm(join(dir, 'pseudonym.key'));
    execFileSync('mkfifo', [join(dir, 'events', `${new Date().toISOString().slice(0, 10)}.jsonl`)]);
    started = Date.now();
    assert.deepEqual(await runCollector(args, payload), { code: 0, stdout: '', stderr: '' });
    assert(Date.now() - started < 3000, 'a FIFO daily file does not block');
  } finally { await s.cleanup(); }
});
