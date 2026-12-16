// Graphify CLI adapter (v1.0): detection and the graph refresh runner.
//
// The MCP server runs with Claude Desktop's environment, whose PATH may not
// include Graphify, so the executable is looked up in a fixed candidate list
// (plus an optional absolute GRAPHIFY_BIN) and never through PATH.
//
// Refresh runs exactly `graphify update <primary root>`:
// - no shell, fixed arguments, cwd = the project's canonical primary root;
// - an environment allowlist (HOME, a minimal PATH, LANG, TMPDIR), so no API
//   key or backend setting reaches the process and no LLM backend can be used;
// - bounded time: SIGTERM to the process group at the timeout, SIGKILL after a
//   grace period; a server that exits terminates its running refreshes;
// - single flight per project (createRefresher).
//
// Why `update` (verified against Graphify 0.9.69 in a scratch lab): it
// re-extracts code structure with the AST extractors ("no LLM needed"),
// re-clusters locally (Louvain) and names communities from the saved labels
// or deterministically by their hub node, never through an LLM. It refuses
// to overwrite an unreadable graph or one that would shrink (no --force is
// passed), backs up curated graphs before replacing them, and regenerates
// graph.html instead of deleting it (it is removed only when
// GRAPHIFY_VIZ_NODE_LIMIT <= 0, which the allowlist never passes). It wrote
// nothing to HOME or TMPDIR. `--no-cluster` is not used: it would replace a
// clustered graph with a raw one without communities. `cluster-only` is not
// used: it may call an LLM for labels and `--no-viz` deletes graph.html.
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const MINIMAL_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
export const REFRESH_TIMEOUT_MS = 5 * 60_000;
export const KILL_GRACE_MS = 3000;
export const VERSION_TIMEOUT_MS = 8000;
export const DETECT_TTL_MS = 5 * 60_000;

/** Fixed executable candidates, in order. GRAPHIFY_BIN (absolute) goes first. */
export function graphifyCandidates(home, env = process.env) {
  const out = [];
  const override = env.GRAPHIFY_BIN;
  if (typeof override === 'string' && isAbsolute(override) && !/[\u0000-\u001f]/.test(override)) out.push(override);
  out.push(join(home, '.graphify-venv/bin/graphify'), join(home, '.local/bin/graphify'), '/opt/homebrew/bin/graphify', '/usr/local/bin/graphify');
  return out;
}

/** The environment allowlist for every Graphify process: nothing else is inherited. */
export function graphifyEnv(home, env = process.env) {
  const lang = typeof env.LANG === 'string' && /^[A-Za-z0-9_.@-]{1,40}$/.test(env.LANG) ? env.LANG : 'en_US.UTF-8';
  let tmp = tmpdir();
  if (!isAbsolute(tmp) || /[\u0000-\u001f]/.test(tmp)) tmp = '/tmp';
  return { HOME: home, PATH: MINIMAL_PATH, LANG: lang, TMPDIR: tmp };
}

const isExecutableFile = path => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const runVersion = (bin, env, timeoutMs, cwd) => new Promise(resolve => {
  execFile(bin, ['--version'], { env, cwd, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, encoding: 'utf8' }, (error, stdout) => {
    if (error) return resolve(null);
    const m = /^graphify\s+v?([0-9][0-9A-Za-z.+-]{0,38})\s*$/m.exec(stdout ?? '');
    resolve(m ? m[1] : null);
  });
});

/**
 * Detects the Graphify CLI. Returns { installed, path, version }: `path` is
 * the first executable candidate (internal, never returned by a tool) and
 * `version` the output of `graphify --version`, or null when it could not be
 * verified within the timeout.
 */
export async function detectGraphify({ home, env = process.env, candidates = graphifyCandidates(home, env), timeoutMs = VERSION_TIMEOUT_MS } = {}) {
  const path = candidates.find(isExecutableFile) ?? null;
  if (!path) return { installed: false, path: null, version: null };
  const version = await runVersion(path, graphifyEnv(home, env), timeoutMs, home);
  return { installed: true, path, version };
}

/** Caches detection for DETECT_TTL_MS; `refresh` forces a new check. */
export function createDetector(options = {}, { ttlMs = DETECT_TTL_MS, now = () => Date.now() } = {}) {
  let cached = null; // { at, promise }
  return (refresh = false) => {
    if (!refresh && cached && now() - cached.at < ttlMs) return cached.promise;
    const promise = detectGraphify(typeof options === 'function' ? options() : options);
    cached = { at: now(), promise };
    return promise;
  };
}

// Process groups of running refreshes. They run detached (own group), so a
// server that exits normally stops them instead of leaving them unbounded.
const activeGroups = new Set();
let exitHook = false;
function track(pid) {
  activeGroups.add(pid);
  if (!exitHook) {
    exitHook = true;
    process.once('exit', () => {
      for (const group of activeGroups) { try { process.kill(-group, 'SIGTERM'); } catch { /* gone */ } }
    });
  }
}

/** Number of refresh processes this server is running (for tests and diagnostics). */
export const activeRefreshes = () => activeGroups.size;

/**
 * Runs `graphify update <root>` with fixed arguments and the environment
 * allowlist. Resolves { ok, code, signal, timedOut, durationMs }; never
 * rejects. Output is discarded (it contains absolute paths).
 */
export function runGraphifyUpdate({ bin, root, home, env = process.env, timeoutMs = REFRESH_TIMEOUT_MS, killGraceMs = KILL_GRACE_MS, now = () => Date.now() }) {
  const started = now();
  return new Promise(resolve => {
    let child;
    let settled = false;
    let timedOut = false;
    let term = null;
    let kill = null;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      if (child?.pid) activeGroups.delete(child.pid);
      clearTimeout(term);
      clearTimeout(kill);
      resolve({ ok: !timedOut && code === 0, code: code ?? null, signal: signal ?? null, timedOut, durationMs: Math.max(0, Math.round(now() - started)) });
    };
    try {
      child = spawn(bin, ['update', root], {
        cwd: root,
        env: graphifyEnv(home, env),
        stdio: 'ignore',
        shell: false,
        detached: true // own process group, so the timeout also stops its children
      });
    } catch {
      finish(null, null);
      return;
    }
    if (child.pid) track(child.pid);
    const group = sig => {
      try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
    };
    term = setTimeout(() => {
      timedOut = true;
      group('SIGTERM');
      kill = setTimeout(() => group('SIGKILL'), killGraceMs);
    }, timeoutMs);
    child.once('error', () => finish(null, null));
    child.once('exit', (code, signal) => {
      if (timedOut) group('SIGKILL');
      finish(code, signal);
    });
  });
}

/** Single flight per key: run() returns null when a run for that key is active. */
export function createRefresher() {
  const active = new Map();
  return {
    busy: key => active.has(key),
    run(key, fn) {
      if (active.has(key)) return null;
      const promise = (async () => fn())();
      active.set(key, promise);
      const clear = () => { if (active.get(key) === promise) active.delete(key); };
      promise.then(clear, clear);
      return promise;
    }
  };
}
