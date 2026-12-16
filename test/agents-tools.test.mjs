// MCP contract of the read-only agent tools (Phase 1B.3), with an injected
// reader. The engine itself is covered in test/events-*.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_DETAIL_TOOL, AGENTS_TOOL } from '../server.mjs';
import { LIMITS } from '../shared/agents-contract.mjs';
import { connect } from './helpers.mjs';

const NOW = '2026-12-13T10:00:00.000Z';
const agentNode = (over = {}) => ({
  handle: 'A-ABCDEF', label: 'Agent 1', type: 'probe-reader', category: 'custom', background: false,
  parent: { kind: 'main-thread', handle: null, provenance: 'verified-immediate-parent', conflict: false },
  state: { value: 'stopped', provenance: 'observed', evidence: 'subagent-stop' },
  startedAt: NOW, stoppedAt: NOW, lastEventAt: NOW, starts: 1, stops: 1, resumptions: 0, resumeRequests: 0, ambiguousStarts: 0,
  launchStatus: 'completed', launchFailed: false, ...over
});
const agentsData = (project, over = {}) => ({
  project, windowHours: 24, observedAt: NOW,
  engine: { state: 'ok', liveness: 'available', malformedRecords: 0, truncated: false },
  counts: { sessions: 1, agents: 1, running: 0, verifiedEdges: 1, membershipOnly: 0, unknownParents: 0, inferredStates: 0 },
  sessions: [{
    handle: 'S-QRSTUV', label: 'Session 1', kind: 'unknown', state: { value: 'ended', provenance: 'observed', evidence: 'session-end' },
    startedAt: NOW, endedAt: NOW, lastEventAt: NOW, resumes: 0, agentCount: 1, agentsTruncated: false, agents: [agentNode()]
  }],
  sessionsTruncated: false,
  activity: [{ at: NOW, kind: 'agent-started', provenance: 'observed', session: 'S-QRSTUV', agent: 'A-ABCDEF', child: null, background: false, status: null }],
  activityTruncated: false, ...over
});
const reader = (impl = {}) => ({
  calls: [],
  async agents(project, opts) { this.calls.push(['agents', project, opts.windowHours]); return impl.agents ? impl.agents(project, opts) : agentsData(project); },
  async detail(project, handle, opts) {
    this.calls.push(['detail', project, handle, opts.limit]);
    return impl.detail ? impl.detail(project, handle, opts) : {
      project, observedAt: NOW, found: true, session: { handle: 'S-QRSTUV', label: 'Session 1' }, agent: agentNode(), children: [], timeline: [], timelineTruncated: false
    };
  }
});

test('agents tools are registered read-only with strict, bounded schemas', async () => {
  const { client, close } = await connect({ agentReader: reader(), readUi: async () => 'x' });
  try {
    const { tools } = await client.listTools();
    for (const name of [AGENTS_TOOL, AGENT_DETAIL_TOOL]) {
      const tool = tools.find(t => t.name === name);
      assert.ok(tool, name);
      assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(tool.outputSchema.additionalProperties, false);
    }
    const agents = tools.find(t => t.name === AGENTS_TOOL);
    assert.equal(agents.inputSchema.properties.windowHours.maximum, LIMITS.windowHoursMax);
    assert.equal(agents.outputSchema.properties.sessions.maxItems, LIMITS.maxSessions);
  } finally { await close(); }
});

test('workspace_agents returns validated data with version metadata and project label', async () => {
  const r = reader();
  const { client, close } = await connect({ agentReader: r, readUi: async () => 'x' });
  try {
    const res = await client.callTool({ name: AGENTS_TOOL, arguments: { project: 'airlock', windowHours: 48 } });
    assert.notEqual(res.isError, true);
    assert.equal(res.structuredContent.projectLabel, 'Airlock Lab');
    assert.match(res.structuredContent.app.version, /^\d+\.\d+\.\d+/);
    assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent);
    assert.deepEqual(r.calls[0], ['agents', 'airlock', 48]);
    const defaults = await client.callTool({ name: AGENTS_TOOL, arguments: {} });
    assert.equal(defaults.structuredContent.project, 'woodland');
    assert.equal(defaults.structuredContent.windowHours, 24);
  } finally { await close(); }
});

test('workspace_agents rejects invalid input before the reader runs', async () => {
  const r = reader();
  const { client, close } = await connect({ agentReader: r, readUi: async () => 'x' });
  try {
    for (const args of [{ project: 'other' }, { windowHours: 0 }, { windowHours: 337 }, { windowHours: 1.5 }, { project: 'woodland', extra: 1 }]) {
      const res = await client.callTool({ name: AGENTS_TOOL, arguments: args });
      assert.equal(res.isError, true, JSON.stringify(args));
    }
    assert.equal(r.calls.length, 0);
  } finally { await close(); }
});

test('workspace_agents fails closed on reader output that breaks the contract', async () => {
  const bad = [
    p => agentsData(p, { rawSessionId: 'abc' }),
    p => { const d = agentsData(p); d.sessions[0].agents[0].handle = 'a_0123456789ab'; return d; },
    p => { const d = agentsData(p); d.sessions[0].agents[0].parent.provenance = 'guessed'; return d; },
    p => { const d = agentsData(p); d.sessions[0].agents[0].prompt = 'SECRET'; return d; },
    p => { const d = agentsData(p); d.activity[0].kind = 'tool-output'; return d; },
    p => agentsData(p, { sessions: Array.from({ length: LIMITS.maxSessions + 1 }, () => agentsData(p).sessions[0]) }),
    // Contradictory parent blocks and duplicate handles.
    p => { const d = agentsData(p); d.sessions[0].agents[0].parent = { kind: 'agent', handle: 'A-ZZZZZZ', provenance: 'session-membership', conflict: false }; return d; },
    p => { const d = agentsData(p); d.sessions[0].agents[0].parent = { kind: 'none', handle: null, provenance: 'verified-immediate-parent', conflict: false }; return d; },
    p => { const d = agentsData(p); d.sessions[0].agents[0].parent = { kind: 'main-thread', handle: 'A-ZZZZZZ', provenance: 'verified-immediate-parent', conflict: false }; return d; },
    p => { const d = agentsData(p); d.sessions[0].agents[0].parent = { kind: 'none', handle: null, provenance: 'session-membership', conflict: true }; return d; },
    p => { const d = agentsData(p); d.sessions[0].agents.push({ ...d.sessions[0].agents[0], label: 'Agent 2' }); d.sessions[0].agentCount = 2; return d; },
    p => { const d = agentsData(p); d.sessions.push({ ...d.sessions[0], agents: [] }); return d; }
  ];
  for (const make of bad) {
    const { client, close } = await connect({ agentReader: reader({ agents: make }), readUi: async () => 'x' });
    try {
      const res = await client.callTool({ name: AGENTS_TOOL, arguments: { project: 'woodland' } });
      assert.equal(res.isError, true, make.toString());
      assert.equal(res.content[0].text, 'The server produced an invalid result and discarded it.');
      assert(!JSON.stringify(res).includes('SECRET'));
    } finally { await close(); }
  }
});

test('workspace_agent_detail validates handles and reports not-found without error', async () => {
  const r = reader({ detail: (project) => ({ project, observedAt: NOW, found: false, session: null, agent: null, children: [], timeline: [], timelineTruncated: false }) });
  const { client, close } = await connect({ agentReader: r, readUi: async () => 'x' });
  try {
    for (const agent of ['a_0123456789ab', 'A-abcdef', 'A-ABCDE1', '../x', '']) {
      const res = await client.callTool({ name: AGENT_DETAIL_TOOL, arguments: { project: 'woodland', agent } });
      assert.equal(res.isError, true, agent);
    }
    assert.equal(r.calls.length, 0);
    const res = await client.callTool({ name: AGENT_DETAIL_TOOL, arguments: { project: 'smithy', agent: 'A-ZZZZZZ', limit: 5 } });
    assert.equal(res.structuredContent.found, false);
    assert.deepEqual(r.calls[0], ['detail', 'smithy', 'A-ZZZZZZ', 5]);
  } finally { await close(); }
});

test('reader failures are reported generically', async () => {
  const { client, close } = await connect({ agentReader: reader({ agents: () => { throw new Error('/Users/private/.agent-workspace/data'); } }), readUi: async () => 'x' });
  try {
    const res = await client.callTool({ name: AGENTS_TOOL, arguments: { project: 'woodland' } });
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text, 'Internal server error.');
  } finally { await close(); }
});
