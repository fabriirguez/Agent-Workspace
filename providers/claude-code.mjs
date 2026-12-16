// Claude Code execution adapter: `claude -p` with fixed arguments (ADR-005).
//
// Every launched session:
// - runs in the project's primary root, with stdin closed and a minimal
//   environment, without a shell;
// - uses --strict-mcp-config (no MCP servers, so the workspace never calls
//   itself) and --restricted (no command-running tools, user, project and
//   local settings files ignored, file tools confined to the working
//   directory, bypassPermissions refused);
// - gets --session-id, --max-turns, --max-budget-usd and the structured
//   result schema (--json-schema, --output-format json);
// - read-only: --tools Read,Glob,Grep (+Agent when the profile allows
//   subagents) and --disallowedTools for everything with side effects;
//   anything that would ask for a permission is denied (--permission-prompts none);
// - write (only with the project policy AND the owner's approval): Edit and
//   Write are added, edits inside the working directory are accepted;
// - loads a session-scoped settings file holding only the event collector
//   hooks of this release (deploy/hooks.mjs hookGroups), so the session is
//   observed by the agent event engine (ADR-004).
// Bash is never enabled and no permission-bypass flag is ever passed.
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { hookGroups } from '../deploy/hooks.mjs';
import { RESULT_JSON_SCHEMA } from '../tasks/results.mjs';
import { createExclusive } from '../tasks/fsafe.mjs';
import { emptyUsage, executable, failedOutcome, PolicyError, runHandle, versionOf } from './adapter.mjs';
import { claudeEnv } from './env.mjs';
import { runProcess, runQuick } from './process.mjs';

export const CLAUDE_READ_TOOLS = Object.freeze(['Read', 'Glob', 'Grep']);
export const CLAUDE_WRITE_TOOLS = Object.freeze(['Edit', 'Write']);
export const CLAUDE_DENIED_TOOLS = Object.freeze(['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch']);
export const COLLECTOR = fileURLToPath(new URL('../events/collector.mjs', import.meta.url));
export const HOOK_SETTINGS_FILE = 'hooks-settings.json';
export const CAPABILITIES = Object.freeze(['execute', 'review', 'observe', 'cancel', 'structured-output']);

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10_000 ? v : null);
const int = v => (Number.isInteger(v) && v >= 0 && v <= 1e12 ? v : null);

/** True when this task may use the write tools: write access, project policy and owner approval. */
export function writeAllowed(task, policy) {
  return task.access === 'write' && policy?.writeTasks === true && typeof task.approvedAt === 'string';
}

/** The built-in tool set and the denied tool list for a task. */
export function toolSets(task, policy) {
  if (task.access === 'write' && !writeAllowed(task, policy)) throw new PolicyError('write-not-allowed');
  const write = task.access === 'write';
  const tools = [...CLAUDE_READ_TOOLS, ...(task.agent?.subagents ? ['Agent'] : []), ...(write ? CLAUDE_WRITE_TOOLS : [])];
  const denied = write ? CLAUDE_DENIED_TOOLS.filter(t => !CLAUDE_WRITE_TOOLS.includes(t)) : [...CLAUDE_DENIED_TOOLS];
  return { tools, denied, write };
}

/**
 * The exact argument array. `ctx`: { sessionId, settingsFile, systemPrompt, prompt, policy }.
 * Variadic options come first and the prompt last, after a single-value option.
 */
export function claudeArgs(task, ctx) {
  const { tools, denied, write } = toolSets(task, ctx.policy);
  const args = [
    '-p',
    '--tools', tools.join(','),
    '--disallowedTools', denied.join(','),
    '--strict-mcp-config',
    '--restricted',
    '--permission-prompts', 'none',
    ...(write ? ['--permission-mode', 'acceptEdits'] : []),
    '--output-format', 'json',
    '--json-schema', JSON.stringify(RESULT_JSON_SCHEMA),
    '--settings', ctx.settingsFile,
    '--session-id', ctx.sessionId,
    '--max-turns', String(task.limits.maxTurns),
    '--max-budget-usd', String(task.limits.maxBudgetUsd),
    ...(task.agent?.model ? ['--model', task.agent.model] : []),
    '--append-system-prompt', ctx.systemPrompt,
    ctx.prompt
  ];
  return args;
}

/** Session settings: only the collector hooks of this release. */
export function hookSettings({ dataDir, configFile, node = process.execPath, collector = COLLECTOR }) {
  return { hooks: hookGroups({ node, collector, dataDir, configFile }) };
}

/**
 * Parses `claude -p --output-format json` output (Claude Code 2.1.x, observed
 * in the lab: type, subtype, is_error, api_error_status, duration_ms,
 * duration_api_ms, num_turns, result, structured_output, stop_reason,
 * terminal_reason, session_id, total_cost_usd, usage, modelUsage,
 * permission_denials, subagent_stats, safety_stops, uuid and timing fields).
 * Only the result, the usage figures and the ending are read; the session id
 * and every other field are ignored. Returns
 * `{ ok, output, usage, subtype, isError, denials }`; `ok` is false when the
 * output is not a JSON result object.
 */
export function parseClaudeOutput(stdout) {
  let j;
  try { j = JSON.parse(stdout); } catch { return { ok: false, usage: emptyUsage() }; }
  if (!isObject(j)) return { ok: false, usage: emptyUsage() };
  const usage = { costUsd: num(j.total_cost_usd), durationMs: int(j.duration_ms), turns: int(j.num_turns) };
  let output = isObject(j.structured_output) ? j.structured_output : null;
  if (!output && typeof j.result === 'string') {
    try {
      const parsed = JSON.parse(j.result.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
      if (isObject(parsed)) output = parsed;
    } catch { /* not JSON */ }
  }
  return {
    ok: true,
    output,
    usage,
    subtype: typeof j.subtype === 'string' ? j.subtype.slice(0, 60) : null,
    terminal: typeof j.terminal_reason === 'string' ? j.terminal_reason.slice(0, 60) : null,
    isError: j.is_error === true,
    denials: Array.isArray(j.permission_denials) ? j.permission_denials.length : 0
  };
}

/** Maps a finished run to an Outcome. */
export function claudeOutcome(raw) {
  const parsed = raw.stdout ? parseClaudeOutput(raw.stdout) : { ok: false, usage: emptyUsage() };
  const meta = {
    exitCode: raw.code, signal: raw.signal, durationMs: raw.durationMs, stdoutBytes: raw.stdoutBytes, stderrBytes: raw.stderrBytes,
    subtype: parsed.subtype ?? null, terminalReason: parsed.terminal ?? null, isError: parsed.isError ?? null, permissionDenials: parsed.denials ?? null, spawnError: raw.error
  };
  const usage = { ...parsed.usage, durationMs: parsed.usage.durationMs ?? raw.durationMs ?? null };
  if (raw.reason) return failedOutcome(raw, 'provider-error', { usage, meta });
  if (raw.error) return { status: 'failed', reason: 'provider-unavailable', output: null, usage, meta };
  if (!parsed.ok || raw.stdoutTruncated) return { status: 'failed', reason: 'provider-error', output: null, usage, meta };
  const ending = `${parsed.subtype ?? ''} ${parsed.terminal ?? ''}`;
  if (/max_turns/.test(ending)) return { status: 'failed', reason: 'turns', output: parsed.output, usage, meta };
  if (/budget/.test(ending)) return { status: 'failed', reason: 'budget', output: parsed.output, usage, meta };
  if (/structured_output/.test(ending)) return { status: 'failed', reason: 'invalid-output', output: null, usage, meta };
  if (parsed.isError || raw.code !== 0) return { status: 'failed', reason: 'provider-error', output: parsed.output, usage, meta };
  if (!parsed.output) return { status: 'failed', reason: 'invalid-output', output: null, usage, meta };
  return { status: 'completed', reason: 'none', output: parsed.output, usage, meta };
}

export function createClaudeCodeAdapter({ home, binary = join(home, '.local/bin/claude'), spawnFn, graceMs } = {}) {
  if (typeof home !== 'string' || !home.startsWith('/')) throw new Error('home must be absolute');
  return {
    id: 'claude-code',
    capabilities: CAPABILITIES,
    binary,
    installed: () => executable(binary),
    async detect() {
      if (!executable(binary)) return { installed: false, version: null };
      const r = await runQuick(binary, ['--version'], { env: claudeEnv(home), cwd: home, timeoutMs: 15_000, spawnFn });
      return { installed: true, version: r.code === 0 ? versionOf(r.stdout) : null };
    },
    /** `ctx`: { root, sessionId, settingsFile, systemPrompt, prompt, policy }. */
    buildInvocation(task, ctx) {
      return { command: binary, args: claudeArgs(task, ctx), cwd: ctx.root, env: claudeEnv(home) };
    },
    /**
     * `ctx`: { root, runDir, dataDir, configFile, sessionId, systemPrompt, prompt, policy, timeoutMs }.
     * Writes the session settings file (0600) into the run directory first.
     */
    submit(task, ctx) {
      const settingsFile = join(ctx.runDir, HOOK_SETTINGS_FILE);
      const invocation = this.buildInvocation(task, { ...ctx, settingsFile });
      if (!createExclusive(settingsFile, JSON.stringify(hookSettings(ctx), null, 2) + '\n')) throw new Error('session settings file exists');
      const run = runProcess({ ...invocation, timeoutMs: ctx.timeoutMs, spawnFn, ...(graceMs ? { graceMs } : {}) });
      return runHandle(run, claudeOutcome);
    }
  };
}
