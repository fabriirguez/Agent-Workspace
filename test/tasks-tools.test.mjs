// Task tools through the official MCP client: registration, visibility,
// strict contracts, policy and profile validation, approvals, reports and
// privacy of every output. Providers are stub CLIs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { REPORT_TOOL, TASK_CANCEL_TOOL, TASK_CREATE_TOOL, TASK_DECIDE_TOOL, TASK_DETAIL_TOOL, TASK_STATES, TASKS_TOOL } from '../shared/tasks-contract.mjs';
import { providerStates, TASK_TOOLS } from '../tools/tasks.mjs';
import { claudeResult, makeWorkspace, SAMPLE_OUTPUT, until, writeStub } from './fixtures/tasks/workspace.mjs';
import { connect } from './helpers.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { VAULT_SAVE_TOOL } from '../shared/knowledge-contract.mjs';
import { MEMORY_PROPOSE_TOOL, MEMORY_TOOL, MEMORY_WRITE_TOOL } from '../shared/memory-contract.mjs';

const PROFILES = [
  { id: 'analyst', label: 'Analyst', provider: 'claude-code', role: 'analyst', access: 'read-only', model: 'haiku', instructions: 'Be brief.', projects: null },
  { id: 'reviewer', label: 'Reviewer', provider: 'codex', role: 'reviewer', access: 'read-only', model: null, instructions: '', projects: null },
  { id: 'implementer', label: 'Implementer', provider: 'claude-code', role: 'implementer', access: 'write', model: null, instructions: '', projects: null },
  { id: 'beta-only', label: 'Beta only', provider: 'claude-code', role: 'analyst', access: 'read-only', model: null, instructions: '', projects: ['beta'] }
];

async function setup({ projects, claude = { stdout: JSON.stringify(claudeResult()) }, codex = { lastMessage: JSON.stringify(SAMPLE_OUTPUT) }, deps = {} } = {}) {
  const ws = makeWorkspace({
    projects: projects ?? [
      { id: 'alpha', label: 'Alpha', policy: { writeTasks: true, maxTurns: 7, maxBudgetUsd: 0.5 }, providers: { codex: { enabled: true, dataSharing: true } } },
      { id: 'beta', label: 'Beta' }
    ],
    agentProfiles: PROFILES
  });
  const claudeStub = writeStub(ws.dir, 'claude', claude);
  const codexStub = writeStub(ws.dir, 'codex', codex);
  let services = null;
  const toolDeps = { ...deps, tasks: { providerOptions: { 'claude-code': { binary: claudeStub.file }, codex: { binary: codexStub.file } }, pollMs: 50, onServices: s => { services = s; } } };
  const conn = await connect({ registry: ws.registry, root: ws.root, toolDeps, readUi: async () => 'x' });
  const outputs = [];
  const call = async (name, args) => {
    const r = await conn.client.callTool({ name, arguments: args });
    outputs.push(JSON.stringify(r));
    return r;
  };
  const ok = async (name, args) => {
    const r = await call(name, args);
    assert.notEqual(r.isError, true, `${name}: ${r.content?.[0]?.text}`);
    return r.structuredContent;
  };
  const fails = async (name, args, pattern) => {
    const r = await call(name, args);
    assert.equal(r.isError, true, `${name} should fail`);
    if (pattern) assert.match(r.content[0].text, pattern);
    return r.content[0].text;
  };
  const settle = async (project, handle) => {
    let task;
    await until(async () => {
      task = (await ok(TASK_DETAIL_TOOL, { project, task: handle })).task;
      return !['queued', 'running', 'blocked'].includes(task.state);
    });
    return task;
  };
  // Runs finish (and release their claims) before the workspace is removed.
  const cleanup = async () => { await services?.scheduler.idle(); await conn.close(); ws.cleanup(); };
  return { ws, conn, claude: claudeStub, codex: codexStub, call, ok, fails, settle, outputs, cleanup };
}

/** No absolute path, raw session id or pseudonym in anything a tool returned. */
function assertPrivate(env) {
  const text = env.outputs.join('\n');
  assert(!text.includes(env.ws.dir), 'no temporary path');
  assert(!/\/Users\/|\/var\/folders\/|\/private\//.test(text), 'no absolute path');
  assert(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text), 'no raw session id');
  assert(!/\bs_[0-9a-f]{12}\b/.test(text), 'no session pseudonym');
  assert(!text.includes('SECRET-TOKEN-VALUE'));
}

test('task tools are registered with strict schemas, annotations and app-only approval', async () => {
  const env = await setup();
  try {
    const { tools } = await env.conn.client.listTools();
    const byName = Object.fromEntries(tools.map(t => [t.name, t]));
    for (const name of TASK_TOOLS) {
      const tool = byName[name];
      assert.ok(tool, name);
      assert.equal(tool.inputSchema.additionalProperties, false, name);
      assert.equal(tool.outputSchema.additionalProperties, false, name);
      assert.match(tool.description, /^[\x20-\x7E]+$/, `${name}: plain ASCII description`);
      assert.equal(tool.annotations.openWorldHint, false);
    }
    assert.deepEqual(byName[TASK_DECIDE_TOOL]._meta, { ui: { visibility: ['app'] } }, 'approval is panel-only');
    for (const name of TASK_TOOLS.filter(n => n !== TASK_DECIDE_TOOL)) assert.equal(byName[name]._meta?.ui?.visibility, undefined, name);
    assert.equal(byName[TASKS_TOOL].annotations.readOnlyHint, true);
    assert.equal(byName[TASK_CREATE_TOOL].annotations.readOnlyHint, false);
    assert.equal(byName[TASK_CANCEL_TOOL].annotations.destructiveHint, true);
    // No input accepts a path, a command or a tool list.
    const keys = Object.keys(byName[TASK_CREATE_TOOL].inputSchema.properties).sort();
    assert.deepEqual(keys, ['access', 'contextFrom', 'dependsOn', 'includeMemory', 'instructions', 'kind', 'priority', 'profile', 'project', 'provider', 'title']);
    assert.deepEqual(byName[TASK_CREATE_TOOL].inputSchema.properties.provider.enum, ['claude-code', 'codex']);
    assert.equal(byName[TASK_CREATE_TOOL].inputSchema.properties.title.description, 'Short title of the task.');
  } finally { await env.cleanup(); }
});

test('create, run, detail, list and report a read-only Claude Code task', async () => {
  const env = await setup();
  try {
    const created = await env.ok(TASK_CREATE_TOOL, { project: 'alpha', title: 'Inspect main', instructions: 'Describe src/main.js.', profile: 'analyst' });
    assert.equal(created.project, 'alpha');
    assert.equal(created.projectLabel, 'Alpha');
    assert.ok(created.app.name && created.app.version);
    assert.ok(created.observedAt);
    const t = created.task;
    assert.match(t.handle, /^T-[A-Z2-7]{8}$/);
    assert.deepEqual([t.provider, t.profile, t.access, t.createdBy, t.session], ['claude-code', 'analyst', 'read-only', 'model', null]);
    assert.deepEqual(t.limits, { timeoutMinutes: 20, maxBudgetUsd: 0.5, maxTurns: 7 }, 'limits come from the project policy');
    const done = await env.settle('alpha', t.handle);
    assert.equal(done.state, 'completed');
    assert.equal(done.result.findings[0].evidence[0].verified, true);
    assert.equal(done.result.findings[1].evidence[0].verified, false);
    const argv = env.claude.calls()[0].argv;
    assert.equal(argv[argv.indexOf('--max-turns') + 1], '7');
    assert.equal(argv[argv.indexOf('--max-budget-usd') + 1], '0.5');
    assert.equal(argv[argv.indexOf('--model') + 1], 'haiku');
    assert(argv.includes('--strict-mcp-config'));
    assert.match(argv[argv.indexOf('--append-system-prompt') + 1], /Profile instructions from the owner:\nBe brief\./);
    const list = await env.ok(TASKS_TOOL, { project: 'alpha' });
    assert.deepEqual(Object.keys(list.counts).sort(), [...TASK_STATES].sort());
    assert.equal(list.counts.completed, 1);
    assert.deepEqual(list.tasks.map(x => x.handle), [t.handle]);
    assert.deepEqual(list.scheduler, { running: 0, queued: 0, slots: 2, executionAvailable: true });
    assert.equal(list.tasks[0].resultStatus, 'succeeded');
    const report = await env.ok(REPORT_TOOL, { project: 'alpha', tasks: [t.handle, t.handle], title: 'Weekly <b>review</b>' });
    assert.equal(report.report.sections.length, 1, 'duplicates are merged');
    assert.equal(report.report.sections[0].result.status, 'succeeded');
    assert.match(report.report.markdown, /^# Weekly &lt;b&gt;review&lt;\/b&gt;/);
    assert.match(report.report.markdown, /`src\/main\.js` L1-L3 \(verified\)/);
    assert.match(report.report.markdown, /`src\/missing\.js` \(not verified\)/);
    assert(report.report.markdown.indexOf('[Medium]') < report.report.markdown.indexOf('[Info]'), 'findings by severity');
    await env.fails(REPORT_TOOL, { project: 'alpha', tasks: ['T-ZZZZZZZZ'] }, /Task not found/);
    await env.fails(TASK_DETAIL_TOOL, { project: 'beta', task: t.handle }, /Task not found/);
    assertPrivate(env);
  } finally { await env.cleanup(); }
});

test('providers, kinds, profiles and access are validated against the project policy', async () => {
  const env = await setup();
  try {
    await env.fails(TASK_CREATE_TOOL, { project: 'nope', title: 'x', instructions: 'y' }, /Project not allowed/);
    await env.fails(TASK_CREATE_TOOL, { project: 'beta', title: 'x', instructions: 'y', provider: 'codex' }, /not enabled for this project/);
    await env.fails(TASK_CREATE_TOOL, { project: 'beta', title: 'x', instructions: 'y', access: 'write' }, /Write tasks are not enabled/);
    await env.fails(TASK_CREATE_TOOL, { project: 'alpha', title: 'x', instructions: 'y', provider: 'codex', access: 'write' }, /Codex runs read-only/);
    await env.fails(TASK_CREATE_TOOL, { project: 'alpha', title: 'x', instructions: 'y', profile: 'ghost' }, /Unknown agent profile/);
    await env.fails(TASK_CREATE_TOOL, { project: 'alpha', title: 'x', instructions: 'y', profile: 'beta-only' }, /not available for this project/);
    await env.fails(TASK_CREATE_TOOL, { project: 'alpha', title: 'x', instructions: 'y', profile: 'reviewer', provider: 'claude-code' }, /different provider/);
    await env.fails(TASK_CREATE_TOOL, { project: 'alpha', title: 'x', instructions: 'y', profile: 'analyst', access: 'write' }, /does not allow write access/);
    await env.fails(TASK_CREATE_TOOL, { project: 'alpha', title: 'x', instructions: 'y', dependsOn: ['T-ZZZZZZZZ'] }, /does not exist in this project/);
    // Strict inputs: no extra keys, no arbitrary providers, no paths or commands.
    for (const args of [
      { project: 'alpha', title: 'x', instructions: 'y', cwd: '/etc' },
      { project: 'alpha', title: 'x', instructions: 'y', command: 'rm -rf /' },
      { project: 'alpha', title: 'x', instructions: 'y', provider: 'bash' },
      { project: 'alpha', title: 'x', instructions: 'y', tools: ['Bash'] },
      { project: 'alpha', title: 'x', instructions: '' },
      { project: 'alpha', title: 'x\ny', instructions: 'y' },
      { project: 'alpha', title: 'x', instructions: 'y', dependsOn: ['../T'] }
    ]) await env.fails(TASK_CREATE_TOOL, args);
    await env.fails(TASK_DETAIL_TOOL, { project: 'alpha', task: 'T-../../x' });
    // Reviews default to Codex where the project allows it, and to Claude Code elsewhere.
    const review = await env.ok(TASK_CREATE_TOOL, { project: 'alpha', title: 'Review', instructions: 'Review it.', kind: 'review' });
    assert.equal(review.task.provider, 'codex');
    const done = await env.settle('alpha', review.task.handle);
    assert.equal(done.state, 'completed');
    const codexArgs = env.codex.calls()[0].argv;
    assert.deepEqual(codexArgs.slice(0, 3), ['exec', '-s', 'read-only']);
    const elsewhere = await env.ok(TASK_CREATE_TOOL, { project: 'beta', title: 'Review', instructions: 'Review it.', kind: 'review' });
    assert.equal(elsewhere.task.provider, 'claude-code');
    assertPrivate(env);
  } finally { await env.cleanup(); }
});

test('write tasks need the policy and an approval given through the app-only tool', async () => {
  const env = await setup();
  try {
    const created = await env.ok(TASK_CREATE_TOOL, { project: 'alpha', title: 'Fix typo', instructions: 'Fix the typo.', kind: 'implementation', access: 'write', profile: 'implementer' });
    assert.deepEqual([created.task.state, created.task.stateReason, created.task.approvedAt], ['awaiting-approval', 'approval-required', null]);
    assert.equal(env.claude.calls().length, 0);
    await env.fails(TASK_DECIDE_TOOL, { project: 'alpha', task: created.task.handle, decision: 'maybe' });
    const approved = await env.ok(TASK_DECIDE_TOOL, { project: 'alpha', task: created.task.handle, decision: 'approve' });
    assert.ok(approved.task.approvedAt);
    const done = await env.settle('alpha', created.task.handle);
    assert.equal(done.state, 'completed');
    const argv = env.claude.calls()[0].argv;
    assert.equal(argv[argv.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
    assert(!argv[argv.indexOf('--tools') + 1].includes('Bash'));
    await env.fails(TASK_DECIDE_TOOL, { project: 'alpha', task: created.task.handle, decision: 'approve' }, /Only tasks awaiting approval/);
    const other = await env.ok(TASK_CREATE_TOOL, { project: 'alpha', title: 'Other', instructions: 'Change it.', access: 'write', profile: 'implementer' });
    const rejected = await env.ok(TASK_DECIDE_TOOL, { project: 'alpha', task: other.task.handle, decision: 'reject' });
    assert.deepEqual([rejected.task.state, rejected.task.stateReason], ['rejected', 'rejected-by-owner']);
    assert.equal(env.claude.calls().length, 1);
    assertPrivate(env);
  } finally { await env.cleanup(); }
});

test('cancel, list filters and bounds, and session handles only through the injected resolver', async () => {
  const resolved = [];
  const env = await setup({
    claude: { stdout: JSON.stringify(claudeResult()), byTitle: { slow: { sleepMs: 30_000 } } },
    deps: { sessionHandle: async (project, pseudonym) => { resolved.push([project, pseudonym]); return 'S-ABCDEF'; } }
  });
  try {
    const slow = await env.ok(TASK_CREATE_TOOL, { project: 'alpha', title: 'slow', instructions: 'Wait.' });
    await until(() => env.claude.calls().length === 1);
    const running = await env.ok(TASK_DETAIL_TOOL, { project: 'alpha', task: slow.task.handle });
    assert.equal(running.task.state, 'running');
    assert.equal(running.task.session, 'S-ABCDEF');
    assert.match(resolved[0][1], /^s_[0-9a-f]{12}$/, 'the resolver receives the pseudonym, never the raw id');
    const cancelled = await env.ok(TASK_CANCEL_TOOL, { project: 'alpha', task: slow.task.handle });
    assert.deepEqual([cancelled.task.state, cancelled.task.stateReason], ['cancelled', 'cancelled-by-request']);
    await env.fails(TASK_CANCEL_TOOL, { project: 'alpha', task: 'T-ZZZZZZZZ' }, /Task not found/);
    for (let i = 0; i < 3; i++) await env.ok(TASK_CREATE_TOOL, { project: 'alpha', title: `quick ${i}`, instructions: 'Go.' });
    await until(async () => (await env.ok(TASKS_TOOL, { project: 'alpha', state: 'completed' })).tasks.length === 3);
    const page = await env.ok(TASKS_TOOL, { project: 'alpha', limit: 2 });
    assert.equal(page.tasks.length, 2);
    assert.equal(page.truncated, true);
    assert.equal(page.counts.cancelled, 1);
    const onlyCancelled = await env.ok(TASKS_TOOL, { project: 'alpha', state: 'cancelled' });
    assert.deepEqual(onlyCancelled.tasks.map(x => x.handle), [slow.task.handle]);
    const done = await env.ok(TASK_CREATE_TOOL, { project: 'alpha', title: 'done', instructions: 'Go.' });
    await env.settle('alpha', done.task.handle);
    await env.fails(TASK_CANCEL_TOOL, { project: 'alpha', task: done.task.handle }, /already finished/);
    assertPrivate(env);
  } finally { await env.cleanup(); }
});

test('a project without an existing root cannot receive tasks', async () => {
  const env = await setup({ projects: [{ id: 'alpha' }] });
  try {
    const { rmSync } = await import('node:fs');
    rmSync(env.ws.projectRoot('alpha'), { recursive: true, force: true });
    await env.fails(TASK_CREATE_TOOL, { project: 'alpha', title: 'x', instructions: 'y' }, /None of the project roots exists/);
    const list = await env.ok(TASKS_TOOL, { project: 'alpha' });
    assert.equal(list.tasks.length, 0);
  } finally { await env.cleanup(); }
});

test('providerStates returns integration entries for the four providers', async () => {
  const ws = makeWorkspace();
  try {
    const claude = writeStub(ws.dir, 'claude', { version: '2.1.346 (Claude Code)' });
    const context = {
      registry: ws.registry, root: ws.root, dataDir: ws.dataDir, appMeta: { name: 'agent-workspace', version: '0.0.0' },
      deps: { tasks: { providerOptions: { 'claude-code': { binary: claude.file }, codex: { binary: `${ws.dir}/none` }, trae: { app: `${ws.dir}/none` } } } }
    };
    const states = await providerStates(context);
    assert.deepEqual(states.map(p => [p.id, p.state]), [['claude-code', 'available'], ['codex', 'unavailable'], ['trae', 'unavailable'], ['chatgpt', 'limited']]);
    assert.deepEqual(await providerStates(context), states, 'stable');
    assert.equal(claude.calls().length, 1, 'detection is cached per context');
    await providerStates(context, { refresh: true });
    assert.equal(claude.calls().length, 2);
  } finally { ws.cleanup(); }
});

test('Codex enabled without data sharing is refused when the task is created', async () => {
  const env = await setup({ projects: [{ id: 'gamma', label: 'Gamma', providers: { codex: { enabled: true, dataSharing: false } } }] });
  try {
    await env.fails(TASK_CREATE_TOOL, { project: 'gamma', title: 'x', instructions: 'y', provider: 'codex' }, /not enabled for this project/);
    const review = await env.ok(TASK_CREATE_TOOL, { project: 'gamma', title: 'Review', instructions: 'Review it.', kind: 'review' });
    assert.equal(review.task.provider, 'claude-code', 'reviews fall back to Claude Code when Codex may not receive the data');
  } finally { await env.cleanup(); }
});

test('v1.0 host acceptance: a task records the analyzed revision and reports name it', async () => {
  const SHA = '0123456789abcdef0123456789abcdef01234567';
  const env = await setup({ projects: [
    { id: 'alpha', label: 'Alpha', files: { 'src/main.js': 'export function main() {}\n', '.git/HEAD': 'ref: refs/heads/main\n', '.git/refs/heads/main': `${SHA}\n` } },
    { id: 'beta', label: 'Beta' }
  ] });
  try {
    const a = (await env.ok(TASK_CREATE_TOOL, { project: 'alpha', title: 'Inspect main', instructions: 'Describe src/main.js.' })).task;
    const b = (await env.ok(TASK_CREATE_TOOL, { project: 'beta', title: 'Inspect main', instructions: 'Describe src/main.js.' })).task;
    assert.deepEqual((await env.settle('alpha', a.handle)).revision, { commit: SHA, branch: 'main' });
    assert.equal((await env.settle('beta', b.handle)).revision, null, 'not a Git checkout');
    const withRev = await env.ok(REPORT_TOOL, { project: 'alpha', tasks: [a.handle] });
    assert.deepEqual(withRev.report.sections[0].revision, { commit: SHA, branch: 'main' });
    assert.match(withRev.report.markdown, /Analyzed revision: `0123456789ab` \(main\)/);
    const without = await env.ok(REPORT_TOOL, { project: 'beta', tasks: [b.handle] });
    assert.equal(without.report.sections[0].revision, null);
    assert.match(without.report.markdown, /Analyzed revision: not recorded/);
  } finally { await env.cleanup(); }
});

test('v1.0 host acceptance: a real task report is saved to the vault and proposed to memory; the approval is a separate panel step', async () => {
  const env = await setup({ projects: [{ id: 'alpha', label: 'Alpha', knowledge: { vault: 'Vaults/alpha', vaultWriteFolder: 'Agent Workspace' } }] });
  try {
    const { task } = await env.ok(TASK_CREATE_TOOL, { project: 'alpha', title: 'Inspect main', instructions: 'Describe src/main.js.' });
    await env.settle('alpha', task.handle);
    const { report } = await env.ok(REPORT_TOOL, { project: 'alpha', tasks: [task.handle], title: 'Main review' });
    // Save to vault (app-only, panel): a new note with the report and its source task.
    const { saved } = await env.ok(VAULT_SAVE_TOOL, { project: 'alpha', kind: 'report', title: report.title, content: report.markdown, source: task.handle });
    const note = readFileSync(join(env.ws.home, 'Vaults/alpha', saved.path), 'utf8');
    assert.match(note, new RegExp(`source_task: ${task.handle}`));
    assert.ok(note.includes('## ' + task.handle + ': Inspect main'), 'the report body is in the note');
    // Propose to memory (model-visible): pending until the panel approves it.
    const { proposal } = await env.ok(MEMORY_PROPOSE_TOOL, { project: 'alpha', type: 'review', title: 'Main review', body: report.markdown.slice(0, 4000), task: task.handle });
    assert.deepEqual(proposal.source, { kind: 'model', task: task.handle });
    assert.equal((await env.ok(MEMORY_TOOL, { project: 'alpha' })).records.length, 0, 'nothing is approved by proposing');
    const approved = await env.ok(MEMORY_WRITE_TOOL, { project: 'alpha', op: 'approve', proposal: proposal.id });
    assert.equal(approved.record.source.task, task.handle);
    assert.deepEqual((await env.ok(MEMORY_TOOL, { project: 'alpha' })).records.map(r => r.id), [approved.record.id]);
  } finally { await env.cleanup(); }
});
