// Bounded stdio harness for protocol tests (F16, S2-09, S2-10):
// - every request has a deadline and responses are correlated by id;
// - the child is considered finished on 'close' (all stdio streams drained),
//   not on 'exit', so buffered responses are never lost to a race;
// - pending requests are rejected when the child finishes or the harness is
//   disposed, never left unsettled;
// - dispose() always kills the child and removes the temporary home, and a
//   failure during setup cleans up before rethrowing.
import { spawn as nodeSpawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SAMPLE_PROJECTS as BUILTIN_PROJECTS, sampleConfig } from './fixtures/sample-projects.mjs';

const REPO = new URL('..', import.meta.url);

export async function startStdioServer({
  rows,
  cliScript,
  command = process.execPath,
  args = ['server.mjs'],
  requestTimeout = 5000,
  exitTimeout = 5000,
  spawn = nodeSpawn
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'aw-stdio-'));
  let child;
  try {
    await mkdir(join(dir, '.local/bin'), { recursive: true });
    // Like a real home after the first run: the sample projects are registered
    // and their roots exist (the monitor counts sessions only in existing,
    // vetted roots).
    for (const p of BUILTIN_PROJECTS) for (const r of p.roots) await mkdir(join(dir, r), { recursive: true });
    await mkdir(join(dir, '.agent-workspace', 'config'), { recursive: true });
    await writeFile(join(dir, '.agent-workspace', 'config', 'workspace.json'), JSON.stringify(sampleConfig()));
    const bin = join(dir, '.local/bin/claude');
    const script = cliScript ? cliScript(dir) : `#!/bin/sh\nprintf "%s\\n" '${JSON.stringify(rows ? rows(dir) : [])}'\n`;
    await writeFile(bin, script);
    await chmod(bin, 0o700);
    child = spawn(command, args, { cwd: REPO, env: { ...process.env, HOME: dir, AGENT_WORKSPACE_ROOT: join(dir, '.agent-workspace') }, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    try { child?.kill('SIGKILL'); } catch {}
    await rm(dir, { recursive: true, force: true });
    throw e;
  }

  const responses = [];
  const pending = new Map();
  let stderr = '';
  let buffer = '';
  let finished = null;

  const rejectAll = reason => {
    for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(`${reason} before answering request ${id}`)); }
    pending.clear();
  };
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    finished = { code, signal };
    rejectAll(`server exited (code ${code}, signal ${signal})`);
    resolve(finished);
  }));
  child.stdin.on('error', () => {});
  child.stderr.on('data', d => { stderr += d; });
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      responses.push(msg);
      const waiter = msg.id !== undefined ? pending.get(msg.id) : undefined;
      if (waiter) { pending.delete(msg.id); clearTimeout(waiter.timer); waiter.resolve(msg); }
    }
  });

  function awaitResponse(id, timeout) {
    if (finished) return Promise.reject(new Error(`server already exited (code ${finished.code})`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`request ${id} timed out after ${timeout} ms`)); }, timeout);
      pending.set(id, { resolve, reject, timer });
    });
  }

  const write = line => { if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(line + '\n'); };
  const waitClosed = timeout => Promise.race([closed, new Promise(r => setTimeout(() => r(null), timeout))]);

  return {
    dir,
    child,
    responses,
    stderr: () => stderr,
    request(msg, { timeout = requestTimeout } = {}) {
      const p = awaitResponse(msg.id, timeout);
      write(JSON.stringify({ jsonrpc: '2.0', ...msg }));
      return p;
    },
    raw(line, { id, timeout = requestTimeout } = {}) {
      const p = id === undefined ? Promise.resolve() : awaitResponse(id, timeout);
      write(line);
      return p;
    },
    notify(msg) { write(JSON.stringify({ jsonrpc: '2.0', ...msg })); },
    writeAll(lines) { child.stdin.end(lines.join('\n') + '\n'); },
    async finish({ timeout = exitTimeout } = {}) {
      if (!child.stdin.writableEnded) child.stdin.end();
      const result = await waitClosed(timeout);
      if (!result) { child.kill('SIGKILL'); throw new Error(`server did not exit within ${timeout} ms after stdin closed`); }
      return { code: result.code, stderr };
    },
    async dispose() {
      rejectAll('harness disposed');
      if (!finished) { try { child.kill('SIGKILL'); } catch {} await waitClosed(2000); }
      await rm(dir, { recursive: true, force: true });
    }
  };
}
