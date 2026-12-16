// Event engine projection: relationship provenance (AC-B05), membership is
// never parenthood (AC-B06, data side), resumption (AC-B07), inferred states
// (AC-B08) and tolerance to duplicates and delivery order (AC-B09).
// Experimental traces come from the real-session evidence; the others are
// synthetic and labelled as such.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHierarchy, canonicalRecords, LIVENESS_GRACE_MS, REORDER_TOLERANCE_MS } from '../events/projection.mjs';
import { toRecords, pseudo } from './fixtures/agent-records.mjs';
import { evidenceTraces, trace, BASE_TIME } from './fixtures/agent-traces.mjs';

const LATER = BASE_TIME + 3_600_000;
const agentOf = (h, raw) => h.agents.get(pseudo('a', raw));
const sessionOf = (h, raw) => h.sessions.find(s => s.id === pseudo('s', raw));

// Stable, comparable summary of a projection (no ingest ids).
function summary(h) {
  return {
    sessions: h.sessions.map(s => ({ id: s.id, state: s.state, resumes: s.resumes, startedAt: s.startedAt, endedAt: s.endedAt, agents: s.agentIds })),
    agents: [...h.agents.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(a => ({
      id: a.id, parent: a.parent, state: a.state, type: a.type, category: a.category, background: a.background, starts: a.starts, stops: a.stops,
      resumptions: a.resumptions, resumeRequests: a.resumeRequests, ambiguousStarts: a.ambiguousStarts, launchStatus: a.launchStatus,
      launchFailed: a.launchFailed, startedAt: a.startedAt, stoppedAt: a.stoppedAt
    })),
    activity: h.activity.map(x => [x.at, x.kind, x.provenance, x.session, x.agent, x.child, x.status])
  };
}

// Deterministic pseudo-random generator for property-style tests.
function rng(seed) {
  let x = seed >>> 0;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; };
}

test('EXPERIMENTAL (real evidence): parallel, background, nested and resumed agents', () => {
  const [main] = evidenceTraces('/x');
  const h = buildHierarchy(toRecords(main.steps), { now: LATER });
  const S1 = 'session-x0-S1';
  const [a1, a2, a3, a4] = ['A1', 'A2', 'A3', 'A4'].map(a => agentOf(h, `agent-x0-${a}`));
  for (const a of [a1, a2, a3]) assert.deepEqual(a.parent, { kind: 'main-thread', id: null, provenance: 'verified-immediate-parent', conflict: false });
  assert.deepEqual(a4.parent, { kind: 'agent', id: a3.id, provenance: 'verified-immediate-parent', conflict: false }, 'nested launch by the coordinator');
  assert.deepEqual([a1.background, a2.background, a3.background], [true, false, false]);
  assert.deepEqual([a1.launchStatus, a2.launchStatus], ['async_launched', 'completed']);
  assert.deepEqual([a3.type, a3.category], ['probe-coordinator', 'custom']);
  // A1 was stopped, then resumed through SendMessage after a session resume.
  assert.deepEqual([a1.starts, a1.stops, a1.resumptions, a1.resumeRequests, a1.state.value], [2, 2, 1, 1, 'stopped']);
  assert(h.activity.some(x => x.kind === 'agent-restarted' && x.agent === a1.id));
  assert(h.activity.some(x => x.kind === 'resume-requested' && x.child === a1.id));
  const s1 = sessionOf(h, S1);
  assert.equal(s1.resumes, 1);
  assert.deepEqual(s1.state, { value: 'ended', provenance: 'observed', evidence: 'session-end' });
  // The SIGTERM session: membership only (the foreground launch never returned) and an inferred interruption.
  const a5 = agentOf(h, 'agent-x0-A5');
  assert.deepEqual(a5.parent, { kind: 'none', id: null, provenance: 'session-membership', conflict: false });
  assert.deepEqual(a5.state, { value: 'interrupted', provenance: 'inferred', evidence: 'session-ended-without-stop' });
  assert(h.activity.some(x => x.kind === 'agent-stopped' && x.provenance === 'inferred' && x.agent === a5.id && x.status === 'interrupted'));
  // A stop is never presented as success: no state carries an outcome.
  for (const a of h.agents.values()) assert(!['completed', 'succeeded', 'success'].includes(a.state.value));
});

test('EXPERIMENTAL (real evidence): SIGKILL leaves a running agent until liveness says otherwise', () => {
  const [, killed] = evidenceTraces('/x');
  const records = toRecords(killed.steps);
  const lastT = BASE_TIME + killed.steps.at(-1).atMs;
  const sid = pseudo('s', 'session-x1-S1');
  const aid = pseudo('a', 'agent-x1-A1');
  let h = buildHierarchy(records, { now: LATER });
  assert.deepEqual(h.agents.get(aid).state, { value: 'running', provenance: 'observed', evidence: 'subagent-start' }, 'without liveness nothing is inferred');
  assert.deepEqual(h.sessions[0].state.value, 'active');
  h = buildHierarchy(records, { now: lastT + 1000, liveness: { running: new Map() } });
  assert.equal(h.sessions[0].state.evidence, 'session-start', 'inside the grace period the session is not inferred ended');
  h = buildHierarchy(records, { now: lastT + LIVENESS_GRACE_MS, liveness: { running: new Map() } });
  assert.deepEqual(h.sessions[0].state, { value: 'ended', provenance: 'inferred', evidence: 'liveness-not-running' });
  assert.deepEqual(h.agents.get(aid).state, { value: 'interrupted', provenance: 'inferred', evidence: 'session-not-running' });
  h = buildHierarchy(records, { now: LATER, liveness: { running: new Map([[sid, { kind: 'interactive' }]]) } });
  assert.deepEqual(h.sessions[0].state, { value: 'active', provenance: 'observed', evidence: 'liveness-running' });
  assert.equal(h.sessions[0].kind, 'interactive');
  assert.equal(h.agents.get(aid).state.value, 'running');
});

test('SYNTHETIC: parenthood is never inferred from timing, order, names or types', () => {
  const t = trace('/x').sessionStart(0, 's')
    .launch(10, 's', null, 'tu1', { type: 'Explore' })
    .start(11, 's', 'child', 'Explore')          // immediately after the launch request
    .start(12, 's', 'other', 'Explore')          // same type, same moment
    .launch(20, 's', 'child', 'tu2')
    .start(21, 's', 'grandchild');               // launched by "child" by timing, but no result yet
  const h = buildHierarchy(toRecords(t.steps), { now: LATER });
  for (const raw of ['child', 'other', 'grandchild']) {
    assert.deepEqual(agentOf(h, raw).parent, { kind: 'none', id: null, provenance: 'session-membership', conflict: false }, raw);
  }
});

test('SYNTHETIC: contradicting launch results make the parent unknown and flag a conflict', () => {
  const t = trace('/x').sessionStart(0, 's').sessionStart(0, 's2')
    .start(1, 's', 'p1').start(2, 's', 'p2').start(3, 's', 'x').start(4, 's', 'self').start(5, 's', 'c1').start(6, 's', 'c2')
    .launched(10, 's', 'p1', 'tu1', 'x').launched(11, 's', 'p2', 'tu2', 'x')       // two different callers
    .launched(12, 's', 'self', 'tu3', 'self')                                        // self-launch
    .launched(13, 's2', null, 'tu4', 'c1')                                           // result in another session
    .launched(14, 's', 'c2', 'tu5', 'c1b').start(15, 's', 'c1b')
    .launched(16, 's', 'c1b', 'tu6', 'c2');                                          // cycle c2 -> c1b -> c2
  const h = buildHierarchy(toRecords(t.steps), { now: LATER });
  for (const raw of ['x', 'self', 'c1', 'c2', 'c1b']) {
    assert.deepEqual(agentOf(h, raw).parent, { kind: 'none', id: null, provenance: 'unknown-parent', conflict: true }, raw);
  }
  assert.equal(agentOf(h, 'p1').parent.provenance, 'session-membership');
});

test('SYNTHETIC: a caller agent seen in another session cannot verify a parent edge (review finding 5)', () => {
  const t = trace('/x').sessionStart(0, 's1').sessionStart(0, 's2')
    .start(1, 's1', 'p').start(2, 's1', 'c').launched(3, 's1', 'p', 'tu', 'c')
    .start(4, 's2', 'p');                    // the caller later appears in another session
  const h = buildHierarchy(toRecords(t.steps), { now: LATER });
  assert.deepEqual(agentOf(h, 'c').parent, { kind: 'none', id: null, provenance: 'unknown-parent', conflict: true });
});

test('SYNTHETIC: the same launch result delivered twice is not a conflict', () => {
  const t = trace('/x').sessionStart(0, 's').start(1, 's', 'c').launched(5, 's', null, 'tu', 'c').launched(5000, 's', null, 'tu', 'c');
  const h = buildHierarchy(toRecords(t.steps), { now: LATER });
  assert.equal(agentOf(h, 'c').parent.provenance, 'verified-immediate-parent');
});

test('SYNTHETIC: the launch result status gives the mode when the request does not say (v0.2.0 host acceptance)', () => {
  const t = trace('/x').sessionStart(0, 's')
    .start(1, 's', 'bg').start(2, 's', 'fg').start(3, 's', 'other').start(4, 's', 'asked').start(5, 's', 'moved')
    .launched(10, 's', null, 'tu1', 'bg', { background: null, status: 'async_launched' })
    .launched(11, 's', null, 'tu2', 'fg', { background: null, status: 'completed' })
    .launched(12, 's', null, 'tu3', 'other', { background: null, status: 'busy' })
    .launched(13, 's', null, 'tu4', 'asked', { background: true, status: 'busy' })
    .launched(14, 's', null, 'tu5', 'moved', { background: false, status: 'async_launched' }); // the observed result wins
  const h = buildHierarchy(toRecords(t.steps), { now: LATER });
  assert.deepEqual(['bg', 'fg', 'other', 'asked', 'moved'].map(raw => agentOf(h, raw).background), [true, false, null, true, true]);
  assert.deepEqual(h.activity.filter(x => x.kind === 'launch-returned').map(x => x.background), [true, false, null, true, true]);
});

test('SYNTHETIC: lifecycle edge cases', () => {
  const t = trace('/x').sessionStart(0, 's')
    .start(10, 's', 'twice').start(20_000, 's', 'twice')                         // repeated start while running
    .start(10, 's', 'dupstop').stop(20, 's', 'dupstop').stop(30_000, 's', 'dupstop') // repeated stop
    .stop(100, 's', 'reordered').start(100 + REORDER_TOLERANCE_MS - 1, 's', 'reordered') // stop delivered before its start
    .stop(200, 's', 'early')                                                      // start older than the data
    .start(300, 's', 'resumed').stop(400, 's', 'resumed').start(50_000, 's', 'resumed')
    .launched(500, 's', null, 'tu1', 'bg', { background: true, status: 'async_launched' })
    .launched(600, 's', null, 'tu2', 'fg', { status: 'completed' })
    .launchFailed(700, 's', null, 'tu3')
    .send(800, 's', null, 'some-agent-name');                                     // unresolved target
  const h = buildHierarchy(toRecords(t.steps), { now: LATER });
  const pick = raw => { const a = agentOf(h, raw); return [a.state.value, a.state.provenance, a.resumptions, a.ambiguousStarts]; };
  assert.deepEqual(pick('twice'), ['running', 'observed', 0, 1]);
  assert.deepEqual(pick('dupstop'), ['stopped', 'observed', 0, 0]);
  assert.deepEqual(pick('reordered'), ['stopped', 'observed', 0, 0]);
  assert.deepEqual(pick('early'), ['stopped', 'observed', 0, 0]);
  assert.equal(agentOf(h, 'early').startedAt, null);
  assert.deepEqual(pick('resumed'), ['running', 'observed', 1, 0]);
  assert.deepEqual([agentOf(h, 'bg').state.value, agentOf(h, 'bg').state.evidence], ['launched', 'launch-result']);
  assert.deepEqual([agentOf(h, 'fg').state.value, agentOf(h, 'fg').state.evidence], ['stopped', 'launch-result']);
  assert.equal(h.agents.has(pseudo('a', 'some-agent-name')), false, 'a SendMessage target given by name creates no agent');
  assert(h.activity.some(x => x.kind === 'launch-failed'));
  assert(h.activity.some(x => x.kind === 'resume-requested' && x.child === null));
});

test('SYNTHETIC: a run left open by a session end and resumed later counts as interrupted then resumed', () => {
  const t = trace('/x').sessionStart(0, 's').start(10, 's', 'a').sessionEnd(20, 's')
    .sessionStart(30_000, 's', 'resume').start(31_000, 's', 'a').stop(32_000, 's', 'a').sessionEnd(33_000, 's');
  const h = buildHierarchy(toRecords(t.steps), { now: LATER });
  const a = agentOf(h, 'a');
  assert.deepEqual([a.state.value, a.resumptions, a.ambiguousStarts], ['stopped', 1, 0]);
  assert(h.activity.some(x => x.kind === 'agent-stopped' && x.provenance === 'inferred' && x.agent === a.id));
  assert(h.activity.some(x => x.kind === 'agent-restarted' && x.agent === a.id));
  assert.equal(sessionOf(h, 's').resumes, 1);
});

test('AC-B09: exact replays, duplicate deliveries and input order do not change the result', () => {
  const traces = evidenceTraces('/x');
  const records = traces.flatMap(t => toRecords(t.steps));
  const reference = summary(buildHierarchy(records, { now: LATER }));
  const random = rng(42);
  for (let round = 0; round < 25; round++) {
    // Exact replays (same ids), duplicate deliveries (new ids, a few ms later,
    // as from a hook registered twice) and a shuffled input order.
    const copies = [];
    for (const r of records) {
      if (random() < 0.5) copies.push({ ...r });
      if (random() < 0.5) {
        const later = new Date(Date.parse(r.at) + Math.floor(random() * 3)).toISOString();
        copies.push({ ...r, id: (Number.parseInt(r.id, 16) + 0x100000 * (round + 1)).toString(16).padStart(16, '0'), at: later });
      }
    }
    const input = [...records, ...copies];
    for (let i = input.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [input[i], input[j]] = [input[j], input[i]]; }
    const got = summary(buildHierarchy(input, { now: LATER }));
    assert.deepEqual(got.sessions, reference.sessions, `round ${round}`);
    assert.deepEqual(got.agents, reference.agents, `round ${round}`);
    assert.equal(got.activity.length, reference.activity.length, `round ${round}`);
  }
  const { duplicates } = canonicalRecords([...records, ...records]);
  assert.equal(duplicates, records.length);
});

test('AC-B09: lifecycle events delivered out of order within the tolerance keep the same states', () => {
  const t = trace('/x').sessionStart(0, 's')
    .start(1000, 's', 'a').stop(1500, 's', 'a')
    .start(1100, 's', 'b').stop(9000, 's', 'b');
  const ordered = summary(buildHierarchy(toRecords(t.steps), { now: LATER })).agents;
  // Swap the receive times of start and stop of agent a (async delivery race).
  const swapped = trace('/x').sessionStart(0, 's')
    .stop(1000, 's', 'a').start(1500, 's', 'a')
    .start(1100, 's', 'b').stop(9000, 's', 'b');
  const got = summary(buildHierarchy(toRecords(swapped.steps), { now: LATER })).agents;
  const states = list => list.map(a => [a.id, a.state.value, a.resumptions, a.ambiguousStarts]);
  assert.deepEqual(states(got), states(ordered));
});

test('AC-B06 (data): sessions are roots and only verified edges name a parent', () => {
  const records = evidenceTraces('/x').flatMap(t => toRecords(t.steps));
  const h = buildHierarchy(records, { now: LATER });
  for (const a of h.agents.values()) {
    if (a.parent.provenance === 'verified-immediate-parent') assert(['main-thread', 'agent'].includes(a.parent.kind));
    else assert.deepEqual([a.parent.kind, a.parent.id], ['none', null]);
    if (a.parent.kind === 'agent') assert.equal(h.agents.get(a.parent.id).session, a.session, 'a parent agent is in the same session');
  }
  assert(h.sessions.every(s => !('parent' in s)), 'sessions never have a parent (Claude Desktop is never one)');
});
