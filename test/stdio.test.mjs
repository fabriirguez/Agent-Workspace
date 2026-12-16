// stdio compatibility with v0.1.0. A spec-compliant host sequence (initialize
// with capabilities and clientInfo, one request at a time, stdin kept open)
// behaves as before. The exact v0.1.0 test sequence is NOT fully compatible:
// see "Intentional incompatibilities" in docs/ADR-002-sdk-migration.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { startStdioServer } from './stdio-harness.mjs';

const INIT = { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'host', version: '0' } } };

test('stdio lifecycle with a compliant host sequence, sequential requests and stdin kept open', async () => {
  const s = await startStdioServer({ rows: dir => [{ cwd: join(dir, 'Projects/woodland'), status: 'idle', kind: 'interactive', sessionId: 'PRIVATE' }] });
  try {
    const init = await s.request(INIT);
    s.notify({ method: 'notifications/initialized' });
    const tools = await s.request({ id: 2, method: 'tools/list' });
    const resource = await s.request({ id: 3, method: 'resources/read', params: { uri: 'ui://agent-workspace/monitor.html' } });
    const call = await s.request({ id: 4, method: 'tools/call', params: { name: 'workspace_monitor', arguments: { project: 'woodland' } } });
    const invalid = await s.request({ id: 5, method: 'tools/call', params: { name: 'workspace_monitor', arguments: { project: 'other' } } });
    const { code, stderr } = await s.finish();
    assert.equal(code, 0, stderr);
    assert.equal(init.result.protocolVersion, '2025-11-25');
    assert.equal(init.result.serverInfo.name, 'agent-workspace');
    assert.equal(tools.result.tools.find(t => t.name === 'workspace_monitor')._meta.ui.resourceUri, 'ui://agent-workspace/monitor.html');
    assert.match(resource.result.contents[0].text, /<html lang="en">/);
    assert.match(resource.result.contents[0].text, /ui\/initialize/);
    assert.equal(call.result.structuredContent.sessions[0].status, 'idle');
    assert.equal(call.result.structuredContent.sessions[0].label, 'Open session 1');
    assert.equal(invalid.result.isError, true);
    const all = JSON.stringify(s.responses);
    assert(!all.includes('PRIVATE'));
    assert(!all.includes(s.dir));
  } finally { await s.dispose(); }
});

test('stdio: every supported protocol version negotiates', async () => {
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
    const s = await startStdioServer();
    try {
      const r = await s.request({ ...INIT, params: { ...INIT.params, protocolVersion: version } });
      assert.equal(r.result.protocolVersion, version);
    } finally { await s.dispose(); }
  }
});

test('stdio: CLI failure becomes an isError result, not a crash', async () => {
  const s = await startStdioServer();
  try {
    await s.request({ ...INIT, params: { ...INIT.params, protocolVersion: '2025-06-18' } });
    s.notify({ method: 'notifications/initialized' });
    await writeFile(join(s.dir, '.local/bin/claude'), '#!/bin/sh\necho "secret failure detail" >&2\nexit 3\n');
    const call = await s.request({ id: 2, method: 'tools/call', params: { name: 'workspace_monitor', arguments: { project: 'airlock' } } });
    const { code } = await s.finish();
    assert.equal(code, 0);
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /Could not query Claude Code/);
    assert(!JSON.stringify(call).includes('secret failure'));
  } finally { await s.dispose(); }
});

test('F09: exact v0.1.0 pipelined sequence documents the intentional incompatibilities', async () => {
  const s = await startStdioServer({ rows: dir => [{ cwd: join(dir, 'Projects/woodland'), status: 'idle', kind: 'interactive', sessionId: 'PRIVATE' }] });
  try {
    // Byte-for-byte the message list of the v0.1.0 test, written at once and followed by EOF.
    s.writeAll([
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'resources/read', params: { uri: 'ui://agent-workspace/monitor.html' } },
      { id: 4, method: 'tools/call', params: { name: 'workspace_monitor', arguments: { project: 'woodland' } } },
      { id: 5, method: 'tools/call', params: { name: 'workspace_monitor', arguments: { project: 'other' } } }
    ].map(m => JSON.stringify({ jsonrpc: '2.0', ...m })));
    const { code } = await s.finish({ timeout: 8000 });
    assert.equal(code, 0, 'server exits cleanly on EOF');
    const byId = new Map(s.responses.map(m => [m.id, m]));
    // Incompatibility: initialize without the spec-required capabilities and clientInfo is rejected.
    assert.ok(byId.get(1)?.error, 'non-compliant initialize is rejected');
    // As in v0.1.0, nothing else is served before a successful initialize (S2-13).
    for (const id of [2, 5]) {
      assert.equal(byId.get(id)?.error?.code, -32600, `request ${id} rejected`);
      assert.equal(byId.get(id).error.message, 'The session is not initialized.');
    }
    // Requests still being handled at EOF may be dropped; if present they are errors too.
    for (const id of [3, 4]) if (byId.has(id)) assert.equal(byId.get(id).error?.code, -32600);
    assert.equal(s.responses.filter(m => m.result).length, 0, 'no data served before initialization');
    assert(!JSON.stringify(s.responses).includes('PRIVATE'));
  } finally { await s.dispose(); }
});

test('F02 over the wire: an own __proto__ argument key is rejected', async () => {
  const s = await startStdioServer({ rows: dir => [{ cwd: join(dir, 'Projects/woodland'), status: 'idle', kind: 'interactive' }] });
  try {
    await s.request(INIT);
    s.notify({ method: 'notifications/initialized' });
    const r = await s.raw('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"workspace_monitor","arguments":{"project":"woodland","__proto__":{"audit":true}}}}', { id: 2 });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /^Invalid arguments\./);
    assert.equal((await s.finish()).code, 0);
  } finally { await s.dispose(); }
});

test('F16: a request to a server that never answers fails at its deadline and the child is killed', async () => {
  const silent = ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000);'];
  const s = await startStdioServer({ args: silent, requestTimeout: 300, exitTimeout: 300 });
  const started = Date.now();
  try {
    await assert.rejects(s.request(INIT), /timed out after 300 ms/);
    assert(Date.now() - started < 2000);
    await assert.rejects(s.finish(), /did not exit within 300 ms/);
  } finally { await s.dispose(); }
  assert.ok(s.child.exitCode !== null || s.child.signalCode !== null, 'child terminated');
});

test('F16: pending requests are rejected promptly when the server exits', async () => {
  const s = await startStdioServer({ args: ['-e', 'setTimeout(() => process.exit(7), 50)'], requestTimeout: 5000 });
  const started = Date.now();
  try {
    await assert.rejects(s.request(INIT), /exited \(code 7/);
    assert(Date.now() - started < 2000);
  } finally { await s.dispose(); }
});

// Deterministic harness lifecycle tests with a scripted child process.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

function scriptedChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = signal => { if (child.exitCode === null && child.signalCode === null) { child.signalCode = signal; queueMicrotask(() => { child.emit('exit', null, signal); child.emit('close', null, signal); }); } return true; };
  return child;
}

test('S2-10: a response buffered after exit is still delivered (finalize on close)', async () => {
  const child = scriptedChild();
  const s = await startStdioServer({ spawn: () => child, requestTimeout: 2000 });
  try {
    const answer = s.request(INIT);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }) + '\n');
    child.stdout.end();
    await new Promise(r => setImmediate(r));
    child.emit('close', 0, null);
    assert.deepEqual((await answer).result, { ok: true });
    assert.equal((await s.finish()).code, 0);
  } finally { await s.dispose(); }
});

test('S2-09: dispose rejects pending requests instead of leaving them unsettled', async () => {
  const child = scriptedChild();
  const s = await startStdioServer({ spawn: () => child, requestTimeout: 60000 });
  const outcome = s.request(INIT).then(() => 'resolved', e => e.message);
  await s.dispose();
  assert.match(await outcome, /harness disposed/);
  assert.equal(child.signalCode, 'SIGKILL');
});

test('S2-09: a setup failure kills the child and removes the temporary directory', async () => {
  const { readdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const before = new Set((await readdir(tmpdir())).filter(n => n.startsWith('aw-stdio-')));
  await assert.rejects(startStdioServer({ spawn: () => { throw new Error('spawn failed'); } }), /spawn failed/);
  const after = (await readdir(tmpdir())).filter(n => n.startsWith('aw-stdio-') && !before.has(n));
  assert.deepEqual(after, []);
});
