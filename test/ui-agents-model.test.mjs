// Unit tests of the view's pure agent projections (ui/agents-model.mjs) and
// the automatic refresh scheduler (ui/refresh.mjs). No DOM, no host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { strings } from '../i18n/en.mjs';
import { ACTIVITY_KINDS, AGENT_CATEGORIES, AGENT_STATES, ENGINE_STATES, EVIDENCE, PROVENANCE, SESSION_STATE_VALUES, STATE_PROVENANCE, parseAgentsOutput } from '../shared/agents-contract.mjs';
import { EMPTY_FILTERS, activityMatcher, agentMatcher, buildSessions, newestFirst, placeAgents, pruneNodes } from '../ui/agents-model.mjs';
import { backoffDelay, createAutoRefresh } from '../ui/refresh.mjs';
import { H, agentNode, agentsFixture, childOf, event, hierarchyFixture, membership, sessionNode, unknownParent } from './ui-agents-fixtures.mjs';
import { fakeTimers } from './ui-host.mjs';

const handles = nodes => nodes.map(n => n.agent.handle);
const walk = (nodes, visit, parent = null) => { for (const n of nodes) { visit(n, parent); walk(n.children, visit, n); } };

test('fixtures satisfy the strict agents contract', () => {
  const data = { ...hierarchyFixture('woodland'), projectLabel: 'Woodland', app: { name: 'agent-workspace', version: '0.0.0' } };
  assert.ok(parseAgentsOutput(data));
});

test('placement: verified edges nest at any depth; membership and unknown parents are top-level entries of their own group', () => {
  const groups = placeAgents(hierarchyFixture('woodland').sessions[0].agents);
  assert.deepEqual(handles(groups.main), [H.A1]);
  assert.deepEqual(handles(groups.main[0].children), [H.A2]);
  assert.deepEqual(handles(groups.main[0].children[0].children), [H.A3]);
  assert.deepEqual(handles(groups.unverified), [H.A4, H.A5]);
  assert.deepEqual(handles(groups.unverified[0].children), [H.A7], 'a verified child of a membership-only agent keeps its verified edge');
  assert.deepEqual(handles(groups.detached), [H.A6], 'verified parent not listed');
  // No membership-only or unknown-parent agent is ever placed below another node.
  for (const group of Object.values(groups)) {
    walk(group, (node, parent) => {
      if (parent) assert.equal(node.agent.parent.provenance, 'verified-immediate-parent', `${node.agent.handle} nested without a verified edge`);
      if (parent) assert.equal(node.agent.parent.handle, parent.agent.handle, `${node.agent.handle} nested under a node that is not its verified parent`);
    });
  }
});

test('placement: every agent is placed exactly once, even with cycles, duplicates and inconsistent parent fields', () => {
  const agents = [
    agentNode('A-AAAAAA', 'Agent 1', { parent: childOf('A-BBBBBB') }),          // cycle A <-> B
    agentNode('A-BBBBBB', 'Agent 2', { parent: childOf('A-AAAAAA') }),
    agentNode('A-CCCCCC', 'Agent 3', { parent: { kind: 'none', handle: null, provenance: 'verified-immediate-parent', conflict: false } }),
    agentNode('A-DDDDDD', 'Agent 4', { parent: { kind: 'agent', handle: null, provenance: 'verified-immediate-parent', conflict: false } }),
    agentNode('A-EEEEEE', 'Agent 5', { parent: { kind: 'agent', handle: 'A-CCCCCC', provenance: 'session-membership', conflict: false } }),
    agentNode('A-FFFFFF', 'Agent 6'),
    agentNode('A-FFFFFF', 'Agent 6b'),                                           // duplicated handle
    agentNode('A-GGGGGG', 'Agent 7', { parent: childOf('A-FFFFFF') })
  ];
  const groups = placeAgents(agents);
  const seen = [];
  for (const group of Object.values(groups)) walk(group, n => seen.push(n.agent));
  assert.equal(seen.length, agents.length);
  assert.equal(new Set(seen).size, agents.length);
  // Inconsistent "verified" parents and a membership agent naming a parent are never nested.
  assert.deepEqual(handles(groups.unverified), ['A-CCCCCC', 'A-DDDDDD', 'A-EEEEEE']);
  assert.deepEqual(handles(groups.detached).sort(), ['A-AAAAAA']);
  assert.deepEqual(handles(groups.detached[0].children), ['A-BBBBBB']);
});

test('filters: search covers label and type; state, provenance, conflict and mode filters combine', () => {
  const data = hierarchyFixture('woodland');
  const visible = filters => {
    const out = [];
    for (const { groups } of buildSessions(data, { ...EMPTY_FILTERS, ...filters }).sessions) for (const g of Object.values(groups)) walk(g, n => { if (!n.context) out.push(n.agent.handle); });
    return out.sort();
  };
  assert.deepEqual(visible({ query: 'PROBE' }), [H.A2, H.A4]);
  assert.deepEqual(visible({ query: 'agent 3' }), [H.A3]);
  assert.deepEqual(visible({ state: 'running' }), [H.A1]);
  assert.deepEqual(visible({ provenance: 'session-membership' }), [H.A4]);
  assert.deepEqual(visible({ provenance: 'conflict' }), [H.A5]);
  assert.deepEqual(visible({ background: 'background' }), [H.A1, H.A4]);
  assert.deepEqual(visible({ background: 'unknown' }), [H.A5]);
  assert.deepEqual(visible({ background: 'background', query: 'probe' }), [H.A4]);
  assert.deepEqual(visible({ query: 'nothing-matches' }), []);
  const model = buildSessions(data, { ...EMPTY_FILTERS, query: 'Plan' });
  assert.equal(model.sessions.length, 1, 'sessions without matches are dropped while filtering');
  const ctx = [];
  walk(model.sessions[0].groups.main, n => ctx.push([n.agent.handle, n.context]));
  assert.deepEqual(ctx, [[H.A1, true], [H.A2, true], [H.A3, false]], 'ancestors are kept as context');
  assert.equal(buildSessions(data, EMPTY_FILTERS).sessions.length, 2, 'unfiltered: every session is a root, even without agents');
  assert.equal(pruneNodes([], agentMatcher(EMPTY_FILTERS)).length, 0);
});

test('activity: newest first and stable; kind, session and agent scopes', () => {
  const items = hierarchyFixture('woodland').activity;
  const sorted = newestFirst(items);
  assert.equal(sorted[0].kind, 'session-started');
  assert.equal(sorted[0].session, H.S2);
  assert.notStrictEqual(sorted, items);
  const tie = [event(0, 'agent-started', H.S1, H.A1), event(0, 'agent-stopped', H.S1, H.A1)];
  assert.deepEqual(newestFirst(tie).map(i => i.kind), ['agent-stopped', 'agent-started'], 'ties: later server entries first');
  const pick = f => items.filter(activityMatcher({ kind: 'all', scope: 'all', ...f }));
  assert.equal(pick({ kind: 'agent-started' }).length, 2);
  assert.equal(pick({ scope: `session:${H.S2}` }).length, 1);
  assert.equal(pick({ scope: `agent:${H.A2}` }).length, 4, 'acting agent or related child');
  assert.equal(pick({ scope: `agent:${H.A1}`, kind: 'launch-returned' }).length, 1);
});

test('auto-refresh backoff: 10 s, then 20, 40, 80 and a 120 s cap', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map(n => backoffDelay(n)), [10000, 20000, 40000, 80000, 120000, 120000, 120000]);
  assert.equal(backoffDelay(Number.NaN), 10000);
});

test('auto-refresh scheduler keeps at most one timer and never fires when it may not run', () => {
  const timers = fakeTimers();
  let allowed = true;
  let fired = 0;
  const s = createAutoRefresh({ timers, canRun: () => allowed, onFire: () => { fired += 1; } });
  s.arm(); s.arm(); s.arm();
  assert.deepEqual(timers.delays(), [10000]);
  allowed = false;
  timers.fireAll();
  assert.equal(fired, 0, 'a timer that fires when running is no longer allowed does nothing');
  s.arm();
  assert.equal(timers.active.size, 0, 'not armed while not allowed');
  allowed = true;
  s.failed(); s.failed(); s.arm();
  assert.deepEqual(timers.delays(), [40000]);
  s.setEnabled(false);
  assert.equal(timers.active.size, 0);
  s.setEnabled(true);
  s.succeeded(); s.arm();
  assert.deepEqual(timers.delays(), [10000]);
  timers.fireAll();
  assert.equal(fired, 1);
  s.stop();
  assert.equal(timers.active.size, 0);
});

test('every enumerated agent value has a display label', () => {
  for (const v of AGENT_STATES) assert.equal(typeof strings.agents.state[v], 'string', v);
  for (const v of PROVENANCE) assert.equal(typeof strings.agents.provenance[v], 'string', v);
  for (const v of STATE_PROVENANCE) { assert.equal(typeof strings.agents.stateProvenance[v], 'string', v); assert.equal(typeof strings.activity.provenance[v], 'string', v); }
  for (const v of SESSION_STATE_VALUES) assert.equal(typeof strings.agents.sessionState[v], 'string', v);
  for (const v of AGENT_CATEGORIES) assert.equal(typeof strings.agents.category[v], 'string', v);
  for (const v of EVIDENCE) assert.equal(typeof strings.evidence[v], 'string', v);
  for (const v of ACTIVITY_KINDS) assert.equal(typeof strings.activity.kinds[v], 'string', v);
  for (const v of ENGINE_STATES) assert.equal(typeof strings.overview.engineState[v], 'string', v);
  assert.deepEqual(Object.keys(strings.activity.kinds).sort(), [...ACTIVITY_KINDS].sort(), 'no orphan activity labels');
  assert.deepEqual(Object.keys(strings.evidence).sort(), [...EVIDENCE].sort(), 'no orphan evidence labels');
});

test('fixture helpers produce contract-valid edge cases', () => {
  const data = agentsFixture('airlock', { sessions: [sessionNode(H.S1, 'Session 1', [agentNode(H.A1, 'Agent 1', { parent: membership() }), agentNode(H.A2, 'Agent 2', { parent: unknownParent() })])] });
  assert.ok(parseAgentsOutput({ ...data, projectLabel: 'Airlock Lab', app: { name: 'agent-workspace', version: '0.0.0' } }));
});

test('refresh scheduler: a new base interval restarts a pending countdown; the same interval changes nothing', () => {
  const timers = fakeTimers();
  const s = createAutoRefresh({ timers, canRun: () => true, onFire: () => {} });
  s.arm();
  const [first] = timers.active.keys();
  s.setBase(10_000);
  assert.deepEqual([...timers.active.keys()], [first], 'unchanged interval: same timer');
  s.setBase(30_000);
  assert.deepEqual(timers.delays(), [30_000]);
  s.failed();
  assert.equal(s.delay, 60_000, 'backoff starts from the new base');
  s.stop();
  s.setBase(15_000);
  assert.equal(timers.active.size, 0, 'no countdown is started by a base change');
});
