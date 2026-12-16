// Codex adapter: data-sharing policy, read-only sandbox, exact arguments,
// stdin closed and last-message parsing (stub CLI).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PolicyError } from '../providers/adapter.mjs';
import { codexAllowed, codexArgs, createCodexAdapter, LAST_MESSAGE_FILE, SCHEMA_FILE } from '../providers/codex.mjs';
import { makeWorkspace, SAMPLE_OUTPUT, writeStub } from './fixtures/tasks/workspace.mjs';

const task = (over = {}) => ({
  handle: 'T-AAAAAAAA', project: 'alpha', title: 'Review', instructions: 'Review.', kind: 'review', access: 'read-only', approvedAt: null,
  agent: { role: 'reviewer', model: null, instructions: '', subagents: false },
  limits: { timeoutMinutes: 20, maxBudgetUsd: 2, maxTurns: 40 }, ...over
});
const allowed = { providers: { codex: { enabled: true, dataSharing: true } } };
const FORBIDDEN = /dangerously|bypass|workspace-write|danger-full-access|approve-for-me|--trust|--add-dir/;

test('Codex runs only with the project policy enabling it and allowing data sharing', () => {
  assert.equal(codexAllowed(allowed), true);
  for (const config of [
    { providers: { codex: { enabled: false, dataSharing: true } } },
    { providers: { codex: { enabled: true, dataSharing: false } } },
    { providers: {} },
    {},
    null
  ]) {
    assert.equal(codexAllowed(config), false, JSON.stringify(config));
    assert.throws(() => codexArgs(task(), { root: '/r', schemaFile: '/s', outputFile: '/o', prompt: 'p', projectConfig: config }),
      e => e instanceof PolicyError && e.code === 'data-sharing-disabled');
  }
  assert.throws(() => codexArgs(task({ access: 'write', approvedAt: 'x' }), { root: '/r', schemaFile: '/s', outputFile: '/o', prompt: 'p', projectConfig: allowed }),
    e => e.code === 'write-not-allowed', 'Codex never receives write tasks');
});

test('the argument array is fixed and always read-only', () => {
  const args = codexArgs(task(), { root: '/p/root', schemaFile: '/run/schema.json', outputFile: '/run/last.json', prompt: 'PROMPT', projectConfig: allowed });
  assert.deepEqual(args, [
    'exec', '-s', 'read-only', '-C', '/p/root', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config',
    '-c', 'approval_policy="never"', '--color', 'never', '--output-schema', '/run/schema.json', '-o', '/run/last.json', 'PROMPT'
  ]);
  assert(!args.some(a => FORBIDDEN.test(a)));
  const withModel = codexArgs(task({ agent: { role: 'reviewer', model: 'gpt-x', instructions: '', subagents: false } }), { root: '/p', schemaFile: '/s', outputFile: '/o', prompt: 'P', projectConfig: allowed });
  assert.deepEqual(withModel.slice(-3), ['-m', 'gpt-x', 'P']);
});

test('a run reads the last message, removes its files and never inherits the environment', async () => {
  const ws = makeWorkspace();
  process.env.AW_TEST_SECRET = 'MUST-NOT-LEAK';
  try {
    const stub = writeStub(ws.dir, 'codex', { lastMessage: JSON.stringify(SAMPLE_OUTPUT), stdout: JSON.stringify(SAMPLE_OUTPUT) });
    const adapter = createCodexAdapter({ home: ws.home, binary: stub.file });
    const runDir = join(ws.dataDir, 'run');
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const root = ws.projectRoot('alpha');
    const outcome = await adapter.submit(task(), { root, runDir, prompt: 'PROMPT', projectConfig: allowed, timeoutMs: 10_000 }).result;
    assert.equal(outcome.status, 'completed');
    assert.deepEqual(outcome.output, SAMPLE_OUTPUT);
    assert.deepEqual(outcome.usage.costUsd, null, 'Codex reports no cost');
    const [call] = stub.calls();
    assert.equal(call.stdin, 'char-device', 'stdin is /dev/null');
    assert.equal(call.cwd, root);
    assert.equal(call.argv[call.argv.indexOf('-C') + 1], root);
    assert.equal(call.argv[call.argv.indexOf('--output-schema') + 1], join(runDir, SCHEMA_FILE));
    assert.equal(call.argv[call.argv.indexOf('-o') + 1], join(runDir, LAST_MESSAGE_FILE));
    assert.equal(call.env.PATH.split(':')[0], dirname(process.execPath), 'the launcher finds this Node first');
    assert(!JSON.stringify(call.env).includes('MUST-NOT-LEAK'));
    assert(!existsSync(join(runDir, SCHEMA_FILE)) && !existsSync(join(runDir, LAST_MESSAGE_FILE)), 'run files are removed');
  } finally {
    delete process.env.AW_TEST_SECRET;
    ws.cleanup();
  }
});

test('missing, invalid or failed answers are not results', async () => {
  const ws = makeWorkspace();
  try {
    const cases = [
      [{ lastMessage: 'not json' }, 'invalid-output'],
      [{ lastMessage: '[1,2]' }, 'invalid-output'],
      [{}, 'invalid-output'],
      [{ lastMessage: JSON.stringify(SAMPLE_OUTPUT), exitCode: 2 }, 'provider-error']
    ];
    for (const [i, [behaviour, reason]] of cases.entries()) {
      const stub = writeStub(ws.dir, `codex${i}`, behaviour);
      const runDir = join(ws.dataDir, `run${i}`);
      mkdirSync(runDir, { recursive: true });
      const outcome = await createCodexAdapter({ home: ws.home, binary: stub.file })
        .submit(task(), { root: ws.projectRoot('alpha'), runDir, prompt: 'P', projectConfig: allowed, timeoutMs: 10_000 }).result;
      assert.deepEqual([outcome.status, outcome.reason], ['failed', reason], JSON.stringify(behaviour));
    }
  } finally { ws.cleanup(); }
});
