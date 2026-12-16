// Event engine reader and administration: windowing and bounds, handles,
// liveness pseudonymization, the real reader behind the MCP tools through the
// official client (AC-B12), and the local admin CLI (AC-B10, AC-B11).
// Temporary directories only; no real hooks, settings or data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ingest } from '../events/ingest.mjs';
import { createAgentReader } from '../events/reader.mjs';
import { createLiveness, normalizeLiveness } from '../events/liveness.mjs';
import { assignHandles, encodeHandle } from '../events/handles.mjs';
import { applyRetention, deleteAll, deleteProject, rebuild, status, DELETE_ALL_CONFIRMATION } from '../events/manage.mjs';
import { AGENT_DETAIL_TOOL, AGENTS_TOOL } from '../server.mjs';
import { AGENT_HANDLE, LIMITS, SESSION_HANDLE, parseAgentsOutput } from '../shared/agents-contract.mjs';
import { SAMPLE_PROJECTS as BUILTIN_PROJECTS, sampleConfig } from './fixtures/sample-projects.mjs';
const PROJECT_ROOTS = Object.fromEntries(BUILTIN_PROJECTS.map(p => [p.id, p.roots[0]]));
import { connect } from './helpers.mjs';
import { evidenceTraces, trace, BASE_TIME } from './fixtures/agent-traces.mjs';

const CLI = new URL('../events/cli.mjs', import.meta.url).pathname;
const NO_LIVENESS = { snapshot: async () => null };

async function sandbox() {
  const home = await mkdtemp(join(tmpdir(), 'aw-reader-'));
  for (const relative of Object.values(PROJECT_ROOTS)) await mkdir(join(home, relative), { recursive: true });
  const data = join(home, 'data');
  const wl = join(home, PROJECT_ROOTS.woodland);
  const configFile = join(home, 'workspace.json');
  await writeFile(configFile, JSON.stringify(sampleConfig()));
  const feed = (steps, { base = BASE_TIME, cwd } = {}) => {
    for (const s of steps) {
      const payload = cwd ? { ...s.payload, cwd } : s.payload;
      ingest(JSON.stringify(payload), { data, home, configFile, retentionDays: 14, now: new Date(base + s.atMs) });
    }
  };
  return { home, data, wl, feed, cleanup: () => rm(home, { recursive: true, force: true }) };
}

const complete = out => parseAgentsOutput({ ...out, projectLabel: 'Woodland', app: { name: 'agent-workspace', version: '0.2.0' } });

test('no data, then real data: the reader never creates files and validates against the contract', async () => {
  const s = await sandbox();
  try {
    const reader = createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS, now: () => BASE_TIME + 60_000 });
    const empty = await reader.agents('woodland', { windowHours: 24 });
    assert.equal(empty.engine.state, 'no-data');
    assert.ok(complete(empty));
    assert(!existsSync(s.data), 'reading creates nothing');
    for (const t of evidenceTraces(s.wl)) s.feed(t.steps);
    const out = await reader.agents('woodland', { windowHours: 24 });
    assert.ok(complete(out), 'contract-valid');
    assert.equal(out.engine.state, 'ok');
    assert.deepEqual(out.counts, { sessions: 3, agents: 6, running: 1, verifiedEdges: 4, membershipOnly: 2, unknownParents: 0, inferredStates: 1 });
    const text = JSON.stringify(out);
    assert(!/\b[sa]_[0-9a-f]{12}\b/.test(text), 'no keyed pseudonyms');
    assert(!/session-x|agent-x|toolu-x|SECRET|transcript/.test(text), 'no raw identifiers or content');
    assert(out.sessions.every(x => SESSION_HANDLE.test(x.handle)));
    assert(out.sessions.flatMap(x => x.agents).every(a => AGENT_HANDLE.test(a.handle)));
    // Other projects stay isolated.
    assert.equal((await reader.agents('airlock', { windowHours: 24 })).engine.state, 'no-data');
  } finally { await s.cleanup(); }
});

test('handles are stable across readers and labels are ordinal; detail returns the timeline and children', async () => {
  const s = await sandbox();
  try {
    for (const t of evidenceTraces(s.wl)) s.feed(t.steps);
    const now = () => BASE_TIME + 60_000;
    const a = await createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS, now }).agents('woodland', {});
    const b = await createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS, now }).agents('woodland', {});
    assert.deepEqual(a.sessions.map(x => x.handle), b.sessions.map(x => x.handle));
    const sessionWithFour = a.sessions.find(x => x.agentCount === 4);
    assert.deepEqual(sessionWithFour.agents.map(x => x.label), ['Agent 1', 'Agent 2', 'Agent 3', 'Agent 4']);
    const coordinator = sessionWithFour.agents.find(x => x.type === 'probe-coordinator');
    const nested = sessionWithFour.agents.find(x => x.parent.kind === 'agent');
    assert.equal(nested.parent.handle, coordinator.handle);
    const reader = createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS, now });
    const d = await reader.detail('woodland', coordinator.handle, { limit: 3 });
    assert.equal(d.found, true);
    assert.deepEqual(d.children, [nested.handle]);
    assert.equal(d.session.handle, sessionWithFour.handle);
    assert.equal(d.timeline.length, 3);
    assert.equal(d.timelineTruncated, true);
    assert(d.timeline.every((x, i) => i === 0 || x.at <= d.timeline[i - 1].at), 'newest first');
    assert.equal((await reader.detail('woodland', 'A-ZZZZZZ', {})).found, false);
    assert.equal((await reader.detail('airlock', coordinator.handle, {})).found, false, 'handles do not cross projects');
  } finally { await s.cleanup(); }
});

test('windowing and bounds: old sessions leave the window; sessions, agents and activity are capped', async () => {
  const s = await sandbox();
  try {
    const t = trace(s.wl);
    for (let i = 0; i < LIMITS.maxSessions + 5; i++) t.sessionStart(i * 1000, `sess-${i}`);
    for (let i = 0; i < LIMITS.maxAgentsPerSession + 3; i++) t.start(100_000 + i, 'sess-big', `agent-${i}`);
    for (let i = 0; i < 120; i++) t.start(90_000 + i, 'sess-big-2', `agent-2-${i}`);
    s.feed(t.steps);
    s.feed(trace(s.wl).sessionStart(0, 'old-session').steps, { base: BASE_TIME - 48 * 3_600_000 });
    const reader = createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS, now: () => BASE_TIME + 200_000 });
    const out = await reader.agents('woodland', { windowHours: 24 });
    assert.ok(complete(out));
    assert.equal(out.counts.sessions, LIMITS.maxSessions + 7, 'counts cover the whole window');
    assert.equal(out.sessions.length, LIMITS.maxSessions);
    assert.equal(out.sessionsTruncated, true);
    const big = out.sessions[0];
    assert.equal(big.agentCount, LIMITS.maxAgentsPerSession + 3);
    assert.equal(big.agents.length, LIMITS.maxAgentsPerSession);
    assert.equal(big.agentsTruncated, true);
    assert.equal(out.activity.length, LIMITS.maxActivity);
    assert.equal(out.activityTruncated, true);
    const shown = new Set(out.sessions.map(x => x.handle));
    const agentHandles = new Set(out.sessions.flatMap(x => x.agents.map(g => g.handle)));
    assert(out.activity.every(x => shown.has(x.session)), 'activity only refers to returned sessions');
    const small = await reader.agents('woodland', { windowHours: 24 });
    assert(small.activity.filter(x => x.agent).length > 0);
    assert(small.activity.every(x => !x.agent || agentHandles.has(x.agent) || out.sessions.some(s => s.agentsTruncated)), 'agents in activity are returned unless a session was truncated');
    const wide = await reader.agents('woodland', { windowHours: 72 });
    assert.equal(wide.counts.sessions, LIMITS.maxSessions + 8, 'the older session is inside a 72 hour window');
  } finally { await s.cleanup(); }
});

test('activity refers only to sessions present in the response', async () => {
  const s = await sandbox();
  try {
    const t = trace(s.wl);
    for (let i = 0; i < LIMITS.maxSessions + 2; i++) t.sessionStart(i * 1000, `sess-${i}`).start(i * 1000 + 1, `sess-${i}`, `agent-${i}`);
    s.feed(t.steps);
    const out = await createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS, now: () => BASE_TIME + 100_000 }).agents('woodland', {});
    assert.equal(out.sessionsTruncated, true);
    const sessions = new Set(out.sessions.map(x => x.handle));
    const agents = new Set(out.sessions.flatMap(x => x.agents.map(a => a.handle)));
    assert.equal(out.activity.length, LIMITS.maxSessions * 2);
    assert(out.activity.every(x => sessions.has(x.session) && (!x.agent || agents.has(x.agent))));
  } finally { await s.cleanup(); }
});

test('v1.0: sessions launched by workspace tasks are marked with their task; handles resolve from pseudonyms', async () => {
  const s = await sandbox();
  try {
    s.feed(trace(s.wl).sessionStart(0, 'task-session').start(5, 'task-session', 'a').sessionStart(10, 'external-session').steps);
    const { pseudonymizer } = await import('../events/normalize.mjs');
    const { readKey } = await import('../events/layout.mjs');
    const pseudo = pseudonymizer(readKey(s.data, 'woodland'));
    const taskPseudo = pseudo('s', 'task-session');
    const reader = createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS, now: () => BASE_TIME + 60_000, taskSessions: async () => new Map([[taskPseudo, 'T-ABCDEFGH']]) });
    const out = await reader.agents('woodland', {});
    assert.ok(complete(out));
    const byOrigin = Object.fromEntries(out.sessions.map(x => [x.origin, x]));
    assert.equal(byOrigin.workspace.task, 'T-ABCDEFGH');
    assert.equal(byOrigin.external.task, null);
    assert.equal(await reader.sessionHandle('woodland', taskPseudo), byOrigin.workspace.handle);
    assert.equal(await reader.sessionHandle('woodland', 's_000000000000'), null);
    const plain = await createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS, now: () => BASE_TIME + 60_000 }).agents('woodland', {});
    assert(plain.sessions.every(x => x.origin === 'external' && x.task === null));
  } finally { await s.cleanup(); }
});

test('liveness: rows are pseudonymized with the project key, never returned, and cached', async () => {
  const s = await sandbox();
  try {
    s.feed(trace(s.wl).sessionStart(0, 'live-session').start(10, 'live-session', 'a').sessionStart(20, 'gone-session').start(30, 'gone-session', 'b').steps);
    let calls = 0;
    const liveness = createLiveness({
      list: async () => { calls++; return [{ sessionId: 'live-session', kind: 'background', status: 'busy', cwd: '/x', pid: 1, name: 'PRIVATE' }, { sessionId: 'done', status: 'completed' }]; },
      ttlMs: 60_000
    });
    const reader = createAgentReader({ dataDir: s.data, liveness, now: () => BASE_TIME + 10 * 60_000 });
    const out = await reader.agents('woodland', {});
    const states = Object.fromEntries(out.sessions.map(x => [x.state.evidence, x]));
    assert.equal(states['liveness-running'].kind, 'background');
    assert.equal(states['liveness-not-running'].state.provenance, 'inferred');
    assert.equal(out.engine.liveness, 'available');
    assert(!JSON.stringify(out).includes('PRIVATE') && !JSON.stringify(out).includes('live-session'));
    await reader.agents('woodland', {});
    assert.equal(calls, 1, 'cached within the TTL');
    const failing = createAgentReader({ dataDir: s.data, liveness: createLiveness({ list: async () => { throw new Error('cli'); } }), now: () => BASE_TIME + 10 * 60_000 });
    const degraded = await failing.agents('woodland', {});
    assert.equal(degraded.engine.liveness, 'unavailable');
    assert(degraded.sessions.every(x => x.state.evidence !== 'liveness-not-running'), 'no inference without liveness');
    assert.equal(normalizeLiveness('x'), null);
  } finally { await s.cleanup(); }
});

test('an unreadable project directory reports the engine as unavailable', async () => {
  const s = await sandbox();
  try {
    await mkdir(join(s.data, 'projects'), { recursive: true });
    await symlink(s.home, join(s.data, 'projects', 'woodland'));
    const out = await createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS }).agents('woodland', {});
    assert.equal(out.engine.state, 'unavailable');
    assert.ok(complete(out));
  } finally { await s.cleanup(); }
});

test('a handle is never moved to another agent when a colliding pseudonym appears (review finding 3)', () => {
  // These two pseudonyms collide at level 0 (found by the review).
  const a = 'a_00000000b605';
  const b = 'a_000000006c0f';
  assert.equal(encodeHandle('A', a), encodeHandle('A', b));
  const alone = assignHandles('A', [a]).get(a);
  const both = assignHandles('A', [a, b]);
  assert.notEqual(both.get(b), alone, 'the newcomer never takes the existing handle');
  assert.notEqual(both.get(a), both.get(b));
  assert(![...both.values()].includes(alone), 'the contested handle is withdrawn for both');
  const other = 'a_0000000000ff';
  assert.equal(assignHandles('A', [other, a, b]).get(other), assignHandles('A', [other]).get(other), 'unrelated handles are unaffected');
});

test('handles are unique and well formed for many pseudonyms', () => {
  const ids = Array.from({ length: 20_000 }, (_, i) => `a_${i.toString(16).padStart(12, '0')}`);
  const map = assignHandles('A', ids);
  assert.equal(new Set(map.values()).size, ids.length);
  assert([...map.values()].every(h => AGENT_HANDLE.test(h)));
});

test('AC-B12: the real reader behind the MCP tools, through the official client', async () => {
  const s = await sandbox();
  try {
    for (const t of evidenceTraces(s.wl)) s.feed(t.steps);
    const agentReader = createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS, now: () => BASE_TIME + 60_000 });
    const { client, close } = await connect({ agentReader, readUi: async () => 'x' });
    try {
      const res = await client.callTool({ name: AGENTS_TOOL, arguments: { project: 'woodland', windowHours: 24 } });
      assert.notEqual(res.isError, true);
      assert.equal(res.structuredContent.counts.verifiedEdges, 4);
      const handle = res.structuredContent.sessions.flatMap(x => x.agents).find(a => a.parent.kind === 'agent').handle;
      const detail = await client.callTool({ name: AGENT_DETAIL_TOOL, arguments: { project: 'woodland', agent: handle } });
      assert.equal(detail.structuredContent.found, true);
      assert.equal(detail.structuredContent.agent.parent.provenance, 'verified-immediate-parent');
      const other = await client.callTool({ name: AGENTS_TOOL, arguments: { project: 'smithy' } });
      assert.equal(other.structuredContent.engine.state, 'no-data');
      assert(!JSON.stringify([res, detail, other]).match(/SECRET|session-x|agent-x|\b[sa]_[0-9a-f]{12}\b/));
    } finally { await close(); }
  } finally { await s.cleanup(); }
});

function runCli(args, env = {}) {
  const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  return once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
}

test('AC-B10/AC-B11: status, retention, rebuild and confirmed deletion work locally per project', async () => {
  const s = await sandbox();
  try {
    s.feed(trace(s.wl).sessionStart(0, 'a').start(1, 'a', 'x').steps);
    s.feed(trace(join(s.home, PROJECT_ROOTS.airlock)).sessionStart(0, 'b').steps);
    s.feed(trace(s.wl).sessionStart(0, 'old').steps, { base: BASE_TIME - 30 * 86_400_000 });
    const now = new Date(BASE_TIME + 60_000);
    let st = await status({ data: s.data, now });
    const wl = st.find(x => x.project === 'woodland');
    assert.deepEqual([wl.present, wl.key, wl.files, wl.records, wl.malformed], [true, true, 2, 3, 0]);
    assert.equal(st.find(x => x.project === 'smithy'), undefined, 'no project is built in: only projects with data are listed');

    const ret = await applyRetention({ data: s.data, days: 14, now });
    assert.deepEqual(ret.removed.map(x => x.project), ['woodland']);
    await assert.rejects(applyRetention({ data: s.data, days: 0 }), /whole number of days/);

    // Rebuild: a reader with a stale in-memory model starts again from the log.
    const reader = createAgentReader({ dataDir: s.data, liveness: NO_LIVENESS, now: () => now.getTime() });
    assert.equal((await reader.agents('woodland', {})).counts.agents, 1);
    assert.deepEqual((await rebuild({ data: s.data, project: 'woodland' })).rebuilt, ['woodland']);
    assert.equal((await reader.agents('woodland', {})).counts.agents, 1);
    await assert.rejects(rebuild({ data: s.data, project: '../nope' }), /Unknown project/);
    assert.deepEqual((await rebuild({ data: s.data, project: 'nope' })).rebuilt, [], 'a well-formed id without data is a no-op');

    await assert.rejects(deleteProject({ data: s.data, project: 'woodland', confirm: 'airlock' }), /requires --confirm woodland/);
    assert.deepEqual(await deleteProject({ data: s.data, project: 'woodland', confirm: 'woodland' }), { project: 'woodland', deleted: true });
    assert.equal((await reader.agents('woodland', {})).engine.state, 'no-data', 'deleted data disappears from the reader');
    assert.deepEqual(await readdir(join(s.data, 'projects')), ['airlock'], 'other projects are untouched');

    await assert.rejects(deleteAll({ data: s.data, confirm: 'yes' }), /DELETE-ALL-AGENT-WORKSPACE-EVENTS/);
    assert.deepEqual((await deleteAll({ data: s.data, confirm: DELETE_ALL_CONFIRMATION })).deleted, ['airlock']);
    assert(!existsSync(join(s.data, 'projects')));
    st = await status({ data: s.data });
    assert(st.every(x => !x.present));
  } finally { await s.cleanup(); }
});

test('admin commands refuse symbolic links, hold a lock and speak through the dictionary', async () => {
  const s = await sandbox();
  try {
    s.feed(trace(s.wl).sessionStart(0, 'a').steps);
    const elsewhere = await mkdtemp(join(tmpdir(), 'aw-target-'));
    await writeFile(join(elsewhere, 'keep.txt'), 'keep');
    await symlink(elsewhere, join(s.data, 'projects', 'smithy'));
    await assert.rejects(deleteProject({ data: s.data, project: 'smithy', confirm: 'smithy' }), /not a plain directory/);
    assert(existsSync(join(elsewhere, 'keep.txt')), 'the link target is untouched');
    await rm(join(s.data, 'projects', 'smithy'));
    await rm(elsewhere, { recursive: true, force: true });

    await writeFile(join(s.data, '.manage.lock'), '{}');
    await assert.rejects(rebuild({ data: s.data }), /holds the lock/);
    await rm(join(s.data, '.manage.lock'));

    let r = await runCli(['status', '--data', s.data]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /woodland: 1 file\(s\)/);
    r = await runCli(['status', '--data', s.data, '--json']);
    assert.equal(JSON.parse(r.stdout).find(x => x.project === 'woodland').records, 1);
    r = await runCli(['delete', '--data', s.data, '--project', 'woodland']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /requires --confirm woodland/);
    r = await runCli(['delete', '--data', s.data, '--project', 'woodland', '--confirm', 'woodland']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Deleted all event data of woodland/);
    r = await runCli(['bogus']);
    assert.equal(r.code, 1);
    r = await runCli(['--nope']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Unrecognized or malformed/);
  } finally { await s.cleanup(); }
});
