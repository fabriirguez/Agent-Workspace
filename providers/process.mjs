// Bounded child processes for provider CLIs.
//
// - No shell: a fixed executable and a fixed argument array (spawn, shell false).
// - stdin is /dev/null (Codex waits on an open stdin).
// - A minimal explicit environment (providers/env.mjs); nothing is inherited.
// - Output capture is bounded; anything beyond the bound is drained and counted.
// - The child leads its own process group, so a timeout or a cancellation
//   reaches everything it started: SIGTERM first, SIGKILL after a grace period.
// - Every running child is signalled when this process exits normally.
import { spawn } from 'node:child_process';
import { signalGroup } from '../tasks/process.mjs';

export const STDOUT_MAX = 4 * 1024 * 1024;
export const STDERR_MAX = 64 * 1024;
export const GRACE_MS = 5000;

const live = new Set();
let exitHook = false;
function trackExit() {
  if (exitHook) return;
  exitHook = true;
  process.once('exit', () => { for (const pid of live) signalGroup(pid, 'SIGTERM'); });
}

/**
 * Starts `command` with `args`. Returns `{ pid, result, cancel(reason) }`:
 * `result` resolves (never rejects) to
 * `{ code, signal, stdout, stdoutBytes, stdoutTruncated, stderr, stderrBytes, reason, error, durationMs }`
 * where `reason` is null, 'timeout' or the cancellation reason, and `error`
 * is the spawn error code (for example ENOENT) or null.
 */
export function runProcess({ command, args, cwd, env, timeoutMs, stdoutMax = STDOUT_MAX, stderrMax = STDERR_MAX, graceMs = GRACE_MS, spawnFn = spawn }) {
  if (!Array.isArray(args) || !args.every(a => typeof a === 'string')) throw new TypeError('args must be strings');
  const started = Date.now();
  let reason = null;
  let exited = false;
  let killTimer = null;
  const out = { chunks: [], bytes: 0, kept: 0 };
  const err = { chunks: [], bytes: 0, kept: 0 };
  const child = spawnFn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true, shell: false, windowsHide: true });
  const keep = (sink, max) => chunk => {
    sink.bytes += chunk.length;
    if (sink.kept < max) {
      const part = chunk.subarray(0, max - sink.kept);
      sink.chunks.push(part);
      sink.kept += part.length;
    }
  };
  child.stdout?.on('data', keep(out, stdoutMax));
  child.stderr?.on('data', keep(err, stderrMax));
  if (child.pid) { live.add(child.pid); trackExit(); }

  const terminate = why => {
    if (exited || reason) return;
    reason = why;
    if (!child.pid) return;
    signalGroup(child.pid, 'SIGTERM');
    killTimer = setTimeout(() => { if (!exited) signalGroup(child.pid, 'SIGKILL'); }, graceMs);
    killTimer.unref();
  };
  const timer = Number.isFinite(timeoutMs) && timeoutMs > 0 ? setTimeout(() => terminate('timeout'), timeoutMs) : null;
  timer?.unref();

  const result = new Promise(resolve => {
    let spawnError = null;
    child.on('error', e => {
      spawnError = e?.code ?? 'error';
      if (!child.pid) finish(null, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
    let done = false;
    function finish(code, signal) {
      if (done) return;
      done = true;
      exited = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (child.pid) live.delete(child.pid);
      // Anything the child left behind in its group is stopped as well.
      if (child.pid && reason) signalGroup(child.pid, 'SIGKILL');
      resolve({
        code: code ?? null,
        signal: signal ?? null,
        stdout: Buffer.concat(out.chunks).toString('utf8'),
        stdoutBytes: out.bytes,
        stdoutTruncated: out.bytes > out.kept,
        stderr: Buffer.concat(err.chunks).toString('utf8'),
        stderrBytes: err.bytes,
        reason,
        error: spawnError,
        durationMs: Date.now() - started
      });
    }
  });
  return { pid: child.pid ?? null, result, cancel: (why = 'cancelled') => terminate(why) };
}

/**
 * Runs a short command (version and status checks): no shell, stdin closed,
 * bounded time and output. Resolves `{ code, stdout }`; `code` is -1 when the
 * command could not run or timed out. With `captureStdout: false` the output
 * is discarded unread (status commands may print account details).
 */
export async function runQuick(command, args, { env, cwd, timeoutMs = 10_000, maxBytes = 64 * 1024, captureStdout = true, spawnFn = spawn } = {}) {
  const run = runProcess({ command, args, cwd, env, timeoutMs, stdoutMax: captureStdout ? maxBytes : 0, stderrMax: 0, graceMs: 1000, spawnFn });
  const r = await run.result;
  const code = r.error || r.reason ? -1 : (r.code ?? -1);
  return { code, stdout: captureStdout ? r.stdout : '' };
}
