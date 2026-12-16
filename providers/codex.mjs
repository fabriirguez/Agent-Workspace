// Codex execution adapter: `codex exec` with fixed arguments (ADR-005).
//
// - Runs only when the project's policy enables Codex AND allows sharing the
//   project's data with it (providers.codex.enabled && dataSharing).
// - Always `-s read-only`; Codex never receives write tasks.
// - `-C <primary root>`, `--skip-git-repo-check`, `--ephemeral` (no session
//   files), `--ignore-user-config` (no user MCP servers or profiles, so the
//   workspace never calls itself; authentication still uses the CLI login),
//   `approval_policy="never"` (exec cannot ask anyone; nothing may request to
//   leave the sandbox), `--output-schema` with the result schema and `-o` for
//   the last message. stdout carries only the final message; stderr carries a
//   banner, the transcript and the Codex session id, and is never stored.
// - Codex reads files through shell commands inside the read-only sandbox, so
//   its prompt allows read-only commands (tasks/prompt.mjs).
// - stdin is /dev/null (Codex waits on an open stdin), no shell, minimal
//   environment, bounded output, timeouts.
import { join } from 'node:path';
import { RESULT_JSON_SCHEMA } from '../tasks/results.mjs';
import { createExclusive, readJson, removeFile } from '../tasks/fsafe.mjs';
import { emptyUsage, executable, failedOutcome, PolicyError, runHandle, versionOf } from './adapter.mjs';
import { codexEnv } from './env.mjs';
import { runProcess, runQuick } from './process.mjs';

export const CODEX_CANDIDATES = Object.freeze(['/opt/homebrew/bin/codex', '/usr/local/bin/codex']);
export const SCHEMA_FILE = 'result-schema.json';
export const LAST_MESSAGE_FILE = 'last-message.json';
export const LAST_MESSAGE_MAX = 512 * 1024;
export const CAPABILITIES = Object.freeze(['execute', 'review', 'cancel', 'structured-output']);

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Codex may run for this project: enabled and data sharing allowed by local policy. */
export function codexAllowed(projectConfig) {
  const p = projectConfig?.providers?.codex;
  return p?.enabled === true && p?.dataSharing === true;
}

/** The exact argument array. `ctx`: { root, schemaFile, outputFile, prompt, projectConfig }. */
export function codexArgs(task, ctx) {
  if (!codexAllowed(ctx.projectConfig)) throw new PolicyError('data-sharing-disabled');
  if (task.access !== 'read-only') throw new PolicyError('write-not-allowed');
  return [
    'exec',
    '-s', 'read-only',
    '-C', ctx.root,
    '--skip-git-repo-check',
    '--ephemeral',
    '--ignore-user-config',
    '-c', 'approval_policy="never"',
    '--color', 'never',
    '--output-schema', ctx.schemaFile,
    '-o', ctx.outputFile,
    ...(task.agent?.model ? ['-m', task.agent.model] : []),
    ctx.prompt
  ];
}

/** Reads and removes the last-message file; the parsed object or null. */
export function readLastMessage(file) {
  let value = null;
  try {
    value = readJson(file, LAST_MESSAGE_MAX);
  } catch {
    value = null;
  }
  try { removeFile(file); } catch { /* best effort */ }
  if (isObject(value)) return value;
  return null;
}

export function codexOutcome(raw, outputFile) {
  const meta = { exitCode: raw.code, signal: raw.signal, durationMs: raw.durationMs, stdoutBytes: raw.stdoutBytes, stderrBytes: raw.stderrBytes, spawnError: raw.error };
  const usage = { ...emptyUsage(), durationMs: raw.durationMs ?? null };
  const output = readLastMessage(outputFile);
  if (raw.reason) return failedOutcome(raw, 'provider-error', { usage, meta });
  if (raw.error) return { status: 'failed', reason: 'provider-unavailable', output: null, usage, meta };
  if (raw.code !== 0) return { status: 'failed', reason: 'provider-error', output: null, usage, meta };
  if (!output) return { status: 'failed', reason: 'invalid-output', output: null, usage, meta };
  return { status: 'completed', reason: 'none', output, usage, meta };
}

export function createCodexAdapter({ home, binary = CODEX_CANDIDATES.find(executable) ?? CODEX_CANDIDATES[0], spawnFn, graceMs } = {}) {
  if (typeof home !== 'string' || !home.startsWith('/')) throw new Error('home must be absolute');
  return {
    id: 'codex',
    capabilities: CAPABILITIES,
    binary,
    installed: () => executable(binary),
    /**
     * `{ installed, version, login }`: login is true (the CLI reports a
     * login), false (it reports none) or null (unknown). The status output is
     * discarded unread.
     */
    async detect() {
      if (!executable(binary)) return { installed: false, version: null, login: null };
      const env = codexEnv(home);
      const v = await runQuick(binary, ['--version'], { env, cwd: home, timeoutMs: 15_000, spawnFn });
      const s = await runQuick(binary, ['login', 'status'], { env, cwd: home, timeoutMs: 15_000, captureStdout: false, spawnFn });
      return { installed: true, version: v.code === 0 ? versionOf(v.stdout) : null, login: s.code === 0 ? true : s.code > 0 ? false : null };
    },
    /** `ctx`: { root, schemaFile, outputFile, prompt, projectConfig }. */
    buildInvocation(task, ctx) {
      return { command: binary, args: codexArgs(task, ctx), cwd: ctx.root, env: codexEnv(home) };
    },
    /** `ctx`: { root, runDir, prompt, projectConfig, timeoutMs }. */
    submit(task, ctx) {
      const schemaFile = join(ctx.runDir, SCHEMA_FILE);
      const outputFile = join(ctx.runDir, LAST_MESSAGE_FILE);
      const invocation = this.buildInvocation(task, { ...ctx, schemaFile, outputFile });
      if (!createExclusive(schemaFile, JSON.stringify(RESULT_JSON_SCHEMA, null, 2) + '\n')) throw new Error('schema file exists');
      const run = runProcess({ ...invocation, timeoutMs: ctx.timeoutMs, spawnFn, ...(graceMs ? { graceMs } : {}) });
      return runHandle(run, raw => {
        const outcome = codexOutcome(raw, outputFile);
        try { removeFile(schemaFile); } catch { /* best effort */ }
        return outcome;
      });
    }
  };
}
