// F17 over a real stdio connection: cancellation and stdin closure terminate
// the Claude Code subprocess instead of waiting for its 12-second timeout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startStdioServer } from './stdio-harness.mjs';

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(predicate, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await predicate()) return; await new Promise(r => setTimeout(r, 20)); }
  throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
}

const slowCli = dir => `#!/bin/sh\necho $$ > '${join(dir, 'cli.pid')}'\nexec sleep 30\n`;

// Setup runs inside each test's try block, so a failure here still reaches
// the finally clause that disposes the server and kills the CLI (S2-09).
async function beginSlowQuery(s, track) {
  await s.request({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  s.notify({ method: 'notifications/initialized' });
  s.notify({ id: 2, method: 'tools/call', params: { name: 'workspace_monitor', arguments: { project: 'woodland' } } });
  await until(async () => { try { track.pid = Number((await readFile(join(s.dir, 'cli.pid'), 'utf8')).trim()); return track.pid > 0; } catch { return false; } }, 5000, 'CLI start');
  return track.pid;
}
const killCli = track => { if (track.pid && alive(track.pid)) process.kill(track.pid, 'SIGKILL'); };

test('F17: notifications/cancelled kills the CLI subprocess and the server keeps serving', async () => {
  const s = await startStdioServer({ cliScript: slowCli });
  const track = {};
  try {
    const pid = await beginSlowQuery(s, track);
    assert.equal(alive(pid), true);
    s.notify({ method: 'notifications/cancelled', params: { requestId: 2, reason: 'test' } });
    await until(() => !alive(pid), 3000, 'CLI termination');
    const pong = await s.request({ id: 3, method: 'ping' });
    assert.deepEqual(pong.result, {});
  } finally { killCli(track); await s.dispose(); }
});

test('F17: closing stdin during a query terminates the CLI and the server exits promptly', async () => {
  const s = await startStdioServer({ cliScript: slowCli });
  const track = {};
  try {
    const pid = await beginSlowQuery(s, track);
    const started = Date.now();
    const { code } = await s.finish({ timeout: 4000 });
    assert.equal(code, 0);
    assert(Date.now() - started < 4000, 'exits well before the 12-second CLI timeout');
    await until(() => !alive(pid), 2000, 'CLI termination');
  } finally { killCli(track); await s.dispose(); }
});
