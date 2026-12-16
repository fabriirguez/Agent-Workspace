// Claude Code adapter: exact argument arrays, least-privilege tool sets,
// session-scoped hooks, minimal environment and result mapping (stub CLI).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_MARKER, LIFECYCLE_EVENTS, TOOL_EVENTS } from '../deploy/hooks.mjs';
import { PolicyError } from '../providers/adapter.mjs';
import { CLAUDE_DENIED_TOOLS, claudeArgs, claudeOutcome, createClaudeCodeAdapter, HOOK_SETTINGS_FILE, parseClaudeOutput, toolSets } from '../providers/claude-code.mjs';
import { runProcess } from '../providers/process.mjs';
import { RESULT_JSON_SCHEMA } from '../tasks/results.mjs';
import { claudeResult, makeWorkspace, SAMPLE_OUTPUT, until, writeStub } from './fixtures/tasks/workspace.mjs';

const COLLECTOR = fileURLToPath(new URL('../events/collector.mjs', import.meta.url));
const task = (over = {}) => ({
  handle: 'T-AAAAAAAA', project: 'alpha', title: 'Inspect', instructions: 'Look.', kind: 'analysis', access: 'read-only', approvedAt: null,
  agent: { role: 'analyst', model: null, instructions: '', subagents: false },
  limits: { timeoutMinutes: 20, maxBudgetUsd: 1.5, maxTurns: 12 }, ...over
});
const ctx = (over = {}) => ({
  sessionId: '11111111-2222-4333-8444-555555555555', settingsFile: '/data/run/hooks-settings.json',
  systemPrompt: 'You are a code analyst.', prompt: 'Task T-AAAAAAAA', policy: { writeTasks: false }, ...over
});
const FORBIDDEN = /dangerously|bypass|skip-permissions|allow-dangerously/i;

test('read-only tasks get the exact, least-privilege argument array', () => {
  const args = claudeArgs(task(), ctx());
  assert.deepEqual(args, [
    '-p',
    '--tools', 'Read,Glob,Grep',
    '--disallowedTools', 'Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch',
    '--strict-mcp-config',
    '--restricted',
    '--permission-prompts', 'none',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(RESULT_JSON_SCHEMA),
    '--settings', '/data/run/hooks-settings.json',
    '--session-id', '11111111-2222-4333-8444-555555555555',
    '--max-turns', '12',
    '--max-budget-usd', '1.5',
    '--append-system-prompt', 'You are a code analyst.',
    'Task T-AAAAAAAA'
  ]);
  assert(!args.some(a => FORBIDDEN.test(a)), 'no permission-bypass flag');
  assert(!args[args.indexOf('--tools') + 1].split(',').includes('Bash'));
  assert(!args.includes('--permission-mode'));
});

test('the profile model and subagents are the only optional additions', () => {
  const args = claudeArgs(task({ agent: { role: 'coordinator', model: 'haiku', instructions: '', subagents: true } }), ctx());
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep,Agent');
  assert.equal(args[args.indexOf('--model') + 1], 'haiku');
  assert.equal(args.at(-1), 'Task T-AAAAAAAA', 'the prompt stays last');
  assert.equal(args.at(-3), '--append-system-prompt', 'after a single-value option, never after a variadic one');
});

test('write tools need both the project policy and the owner approval', () => {
  const write = task({ access: 'write' });
  assert.throws(() => claudeArgs(write, ctx()), e => e instanceof PolicyError && e.code === 'write-not-allowed', 'no policy, no approval');
  assert.throws(() => claudeArgs(write, ctx({ policy: { writeTasks: true } })), PolicyError, 'policy without approval');
  assert.throws(() => claudeArgs({ ...write, approvedAt: '2026-12-13T10:00:00.000Z' }, ctx()), PolicyError, 'approval without policy');
  const args = claudeArgs({ ...write, approvedAt: '2026-12-13T10:00:00.000Z' }, ctx({ policy: { writeTasks: true } }));
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
  assert.equal(args[args.indexOf('--disallowedTools') + 1], 'Bash,NotebookEdit,WebFetch,WebSearch');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert(!args.some(a => FORBIDDEN.test(a)));
  // Bash is denied in every combination.
  for (const t of [task(), { ...write, approvedAt: 'x' }]) {
    const sets = toolSets(t, { writeTasks: true });
    assert(!sets.tools.includes('Bash') && sets.denied.includes('Bash'));
  }
  assert.deepEqual(CLAUDE_DENIED_TOOLS, ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch']);
});

test('a run uses a stub CLI with stdin closed, a minimal environment and a 0600 session hook file', async () => {
  const ws = makeWorkspace();
  process.env.AW_TEST_SECRET = 'MUST-NOT-LEAK';
  try {
    const stub = writeStub(ws.dir, 'claude', { stdout: JSON.stringify(claudeResult()) });
    const adapter = createClaudeCodeAdapter({ home: ws.home, binary: stub.file });
    assert.equal(adapter.installed(), true);
    const runDir = join(ws.dataDir, 'run');
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const root = ws.projectRoot('alpha');
    const configFile = join(ws.root, 'config', 'workspace.json');
    const handle = adapter.submit(task(), { ...ctx(), root, runDir, dataDir: ws.dataDir, configFile, timeoutMs: 10_000 });
    const outcome = await handle.result;
    assert.equal(outcome.status, 'completed');
    assert.deepEqual(outcome.output, SAMPLE_OUTPUT);
    assert.deepEqual(outcome.usage, { costUsd: 0.0123, durationMs: 1234, turns: 3 });
    const [call] = stub.calls();
    assert.equal(call.cwd, root);
    assert.equal(call.stdin, 'char-device', 'stdin is /dev/null');
    assert.deepEqual(Object.keys(call.env).filter(k => k !== '__CF_USER_TEXT_ENCODING').sort(),
      ['DISABLE_AUTOUPDATER', 'HOME', 'LANG', 'LOGNAME', 'NO_COLOR', 'PATH', 'TERM', 'TMPDIR', 'USER']);
    assert.equal(call.env.HOME, ws.home);
    assert(!JSON.stringify(call.env).includes('MUST-NOT-LEAK'));
    const settingsFile = join(runDir, HOOK_SETTINGS_FILE);
    assert.equal(call.argv[call.argv.indexOf('--settings') + 1], settingsFile);
    assert.equal(statSync(settingsFile).mode & 0o777, 0o600);
    const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
    assert.deepEqual(Object.keys(settings), ['hooks']);
    assert.deepEqual(Object.keys(settings.hooks).sort(), [...LIFECYCLE_EVENTS, ...TOOL_EVENTS].sort());
    const hook = settings.hooks.SessionStart[0].hooks[0];
    assert.equal(hook.command, process.execPath);
    assert.deepEqual(hook.args, [COLLECTOR, '--data', ws.dataDir, '--config', configFile, HOOK_MARKER, '1']);
    assert.equal(hook.async, true);
  } finally {
    delete process.env.AW_TEST_SECRET;
    ws.cleanup();
  }
});

test('results map to outcomes: success, turns, budget, errors and invalid output', () => {
  const raw = (stdout, over = {}) => ({ code: 0, signal: null, stdout, stdoutBytes: stdout.length, stdoutTruncated: false, stderr: '', stderrBytes: 0, reason: null, error: null, durationMs: 50, ...over });
  assert.equal(claudeOutcome(raw(JSON.stringify(claudeResult()))).status, 'completed');
  const viaText = claudeOutcome(raw(JSON.stringify(claudeResult(SAMPLE_OUTPUT, { structured_output: undefined }))));
  assert.deepEqual([viaText.status, viaText.output], ['completed', SAMPLE_OUTPUT], 'a JSON result text is accepted');
  assert.deepEqual(claudeOutcome(raw(JSON.stringify(claudeResult(null, { subtype: 'error_max_turns', is_error: true, structured_output: null, result: '' })))).reason, 'turns');
  assert.deepEqual(claudeOutcome(raw(JSON.stringify(claudeResult(null, { subtype: 'error_max_budget_usd', is_error: true, structured_output: null, result: '' })))).reason, 'budget');
  assert.deepEqual(claudeOutcome(raw(JSON.stringify(claudeResult(null, { subtype: 'error_during_execution', is_error: true, structured_output: null, result: '' })))).reason, 'provider-error');
  assert.deepEqual(claudeOutcome(raw(JSON.stringify(claudeResult(null, { structured_output: null, result: 'plain words' })))).reason, 'invalid-output');
  assert.deepEqual(claudeOutcome(raw('not json at all')).reason, 'provider-error');
  assert.deepEqual(claudeOutcome(raw(JSON.stringify(claudeResult()), { code: 1 })).reason, 'provider-error');
  assert.deepEqual(claudeOutcome(raw(JSON.stringify(claudeResult()), { stdoutTruncated: true })).reason, 'provider-error', 'oversized output is not parsed');
  assert.deepEqual(claudeOutcome(raw('', { error: 'ENOENT', code: null })).reason, 'provider-unavailable');
  assert.deepEqual(claudeOutcome(raw('', { reason: 'timeout', code: null, signal: 'SIGTERM' })).reason, 'timeout');
  const cancelled = claudeOutcome(raw('', { reason: 'cancelled', code: null, signal: 'SIGTERM' }));
  assert.deepEqual([cancelled.status, cancelled.reason], ['cancelled', 'cancelled-by-request']);
  const parsed = parseClaudeOutput(JSON.stringify(claudeResult()));
  assert(!JSON.stringify(parsed).includes('00000000-0000-4000-8000-000000000000'), 'the session id is not kept');
  assert(!JSON.stringify(claudeOutcome(raw(JSON.stringify(claudeResult()))).meta).includes('credential'));
});

test('output capture is bounded and timeouts escalate from SIGTERM to SIGKILL', async () => {
  const ws = makeWorkspace();
  try {
    const big = writeStub(ws.dir, 'big', { stdout: 'x'.repeat(200_000) });
    const r = await runProcess({ command: big.file, args: [], cwd: ws.dir, env: { PATH: '/usr/bin:/bin' }, timeoutMs: 10_000, stdoutMax: 1000 }).result;
    assert.equal(r.stdout.length, 1000);
    assert.equal(r.stdoutTruncated, true);
    assert.equal(r.stdoutBytes, 200_000);
    const slow = writeStub(ws.dir, 'slow', { sleepMs: 30_000 });
    const t0 = Date.now();
    const timed = await runProcess({ command: slow.file, args: [], cwd: ws.dir, env: {}, timeoutMs: 300 }).result;
    assert.deepEqual([timed.reason, timed.signal], ['timeout', 'SIGTERM']);
    assert(Date.now() - t0 < 5000);
    const stubborn = writeStub(ws.dir, 'stubborn', { sleepMs: 30_000, ignoreTerm: true });
    const run = runProcess({ command: stubborn.file, args: [], cwd: ws.dir, env: {}, timeoutMs: 60_000, graceMs: 300 });
    await until(() => stubborn.calls().length === 1);   // its SIGTERM handler is installed
    run.cancel('timeout');
    const killed = await run.result;
    assert.deepEqual([killed.reason, killed.signal], ['timeout', 'SIGKILL']);
    const cancelled = runProcess({ command: slow.file, args: [], cwd: ws.dir, env: {}, timeoutMs: 10_000 });
    setTimeout(() => cancelled.cancel('cancelled'), 200);
    assert.equal((await cancelled.result).reason, 'cancelled');
    const missing = await runProcess({ command: join(ws.dir, 'nope'), args: [], cwd: ws.dir, env: {}, timeoutMs: 1000 }).result;
    assert.equal(missing.error, 'ENOENT');
    assert.throws(() => runProcess({ command: big.file, args: [1], cwd: ws.dir, env: {} }), TypeError, 'arguments are strings only');
  } finally { ws.cleanup(); }
});
