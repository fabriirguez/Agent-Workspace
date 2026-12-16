// End to end across process boundaries, with a temporary home directory:
// real collector processes (as hooks would run them) write the log, and the
// real server process answers workspace_agents and workspace_agent_detail over
// stdio, with liveness from a stub "claude agents" CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { startStdioServer } from './stdio-harness.mjs';
import { evidenceTraces } from './fixtures/agent-traces.mjs';

const COLLECTOR = new URL('../events/collector.mjs', import.meta.url).pathname;
const INIT = { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'host', version: '0' } } };

function hook(home, payload) {
  const child = spawn(process.execPath, [COLLECTOR, '--data', join(home, '.agent-workspace', 'data'), '--config', join(home, '.agent-workspace', 'config', 'workspace.json'), '--agent-workspace-hook', '1'], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home }
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  child.stdin.end(JSON.stringify(payload));
  return once(child, 'close').then(([code]) => ({ code, out }));
}

test('collector processes feed the stdio server: hierarchy, liveness and detail end to end', async () => {
  // The stub CLI reports the SIGKILL experiment's session as running.
  const s = await startStdioServer({ rows: () => [{ sessionId: 'session-x1-S1', kind: 'interactive', status: 'busy', cwd: '/elsewhere', pid: 1, name: 'PRIVATE' }] });
  try {
    const project = join(s.dir, 'Projects/woodland');
    await mkdir(project, { recursive: true });
    for (const t of evidenceTraces(project)) {
      for (const step of t.steps) {
        const r = await hook(s.dir, step.payload);
        assert.deepEqual(r, { code: 0, out: '' });
      }
    }
    // A foreign project's event through the same hook leaves no trace.
    assert.deepEqual(await hook(s.dir, { hook_event_name: 'SessionStart', session_id: 'foreign', source: 'startup', cwd: join(s.dir, 'Projects/Other') }), { code: 0, out: '' });

    await s.request(INIT);
    s.notify({ method: 'notifications/initialized' });
    const agents = await s.request({ id: 2, method: 'tools/call', params: { name: 'workspace_agents', arguments: { project: 'woodland' } } });
    const data = agents.result.structuredContent;
    assert.equal(agents.result.isError, undefined);
    assert.equal(data.engine.state, 'ok');
    assert.equal(data.engine.liveness, 'available');
    assert.deepEqual([data.counts.sessions, data.counts.agents, data.counts.verifiedEdges, data.counts.membershipOnly], [3, 6, 4, 2]);
    const live = data.sessions.find(x => x.state.evidence === 'liveness-running');
    assert.ok(live, 'the stub CLI listing makes that session active (observed)');
    assert.equal(live.kind, 'interactive');
    const nested = data.sessions.flatMap(x => x.agents).find(a => a.parent.kind === 'agent');
    const detail = await s.request({ id: 3, method: 'tools/call', params: { name: 'workspace_agent_detail', arguments: { project: 'woodland', agent: nested.handle } } });
    assert.equal(detail.result.structuredContent.found, true);
    assert.equal(detail.result.structuredContent.agent.handle, nested.handle);
    const other = await s.request({ id: 4, method: 'tools/call', params: { name: 'workspace_agents', arguments: { project: 'airlock' } } });
    assert.equal(other.result.structuredContent.engine.state, 'no-data');
    const { code, stderr } = await s.finish();
    assert.equal(code, 0, stderr);
    const all = JSON.stringify(s.responses);
    for (const forbidden of ['PRIVATE', s.dir, 'session-x', 'agent-x', 'SECRET']) assert(!all.includes(forbidden), forbidden);
  } finally { await s.dispose(); }
});
