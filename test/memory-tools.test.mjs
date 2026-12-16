// Memory tools through the official MCP client: visibility metadata,
// annotations, strict inputs, the propose -> approve flow, panel operations,
// project validation, dictionary errors and injected task results.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from './helpers.mjs';
import { t } from '../i18n/en.mjs';
import { CONTEXT_TOOL, HANDOFF_TOOL, MEMORY_PROPOSE_TOOL, MEMORY_TOOL, MEMORY_WRITE_TOOL, MemoryOutput } from '../shared/memory-contract.mjs';
import { createRegistry } from '../workspace/registry.mjs';
import { sampleConfig } from './fixtures/sample-projects.mjs';
import { memoryTools } from '../tools/memory.mjs';

const MODEL_TOOLS = [MEMORY_TOOL, MEMORY_PROPOSE_TOOL, CONTEXT_TOOL, HANDOFF_TOOL];

async function setup(t2, { toolDeps = {}, config = sampleConfig() } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'aw-memtools-'));
  t2.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'root');
  const home = join(dir, 'home');
  await mkdir(home, { recursive: true });
  if (config) {
    await mkdir(join(root, 'config'), { recursive: true });
    await writeFile(join(root, 'config', 'workspace.json'), typeof config === 'string' ? config : JSON.stringify(config));
  }
  const registry = createRegistry({ root, home });
  const session = await connect({ registry, root, toolModules: [memoryTools], toolDeps, readUi: async () => 'x' });
  t2.after(() => session.close());
  const call = async (name, args) => {
    const r = await session.client.callTool({ name, arguments: args });
    return r.isError ? { error: r.content[0].text } : r.structuredContent;
  };
  return { ...session, call, root, home, dir };
}

test('memory tools: visibility, annotations, strict schemas and dictionary metadata', async t2 => {
  const { client } = await setup(t2);
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map(x => [x.name, x]));
  for (const name of [...MODEL_TOOLS, MEMORY_WRITE_TOOL]) {
    const tool = byName[name];
    assert.ok(tool, name);
    assert.equal(tool.inputSchema.additionalProperties, false, name);
    assert.equal(tool.outputSchema.additionalProperties, false, name);
    assert.match(tool.description, /^[\x20-\x7E]+$/, `${name}: plain ASCII description`);
  }
  for (const name of MODEL_TOOLS) assert.equal(byName[name]._meta?.ui?.visibility, undefined, `${name} is model-visible`);
  assert.deepEqual(byName[MEMORY_WRITE_TOOL]._meta.ui.visibility, ['app'], 'memory edits are panel-only');
  assert.deepEqual(byName[MEMORY_WRITE_TOOL].annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  assert.equal(byName[MEMORY_TOOL].annotations.readOnlyHint, true);
  assert.equal(byName[CONTEXT_TOOL].annotations.readOnlyHint, true);
  assert.equal(byName[HANDOFF_TOOL].annotations.readOnlyHint, true);
  assert.equal(byName[MEMORY_PROPOSE_TOOL].annotations.readOnlyHint, false);
  assert.equal(byName[MEMORY_TOOL].title, t('memory.tools.memoryTitle'));
  assert.equal(byName[MEMORY_TOOL].description, t('memory.tools.memoryDescription'));
  assert.equal(byName[MEMORY_TOOL].inputSchema.properties.project.description, t('mcp.projectArgument'));
  assert.equal(byName[CONTEXT_TOOL].inputSchema.properties.maxBytes.maximum, 64000);
  assert.equal(byName[HANDOFF_TOOL].inputSchema.properties.tasks.maxItems, 20);
  assert.ok(!('op' in byName[MEMORY_PROPOSE_TOOL].inputSchema.properties), 'the model-visible tool cannot approve');
});

test('the model proposes; only the panel tool approves, and memory then feeds context and handoff', async t2 => {
  const { call } = await setup(t2);
  const proposed = await call(MEMORY_PROPOSE_TOOL, { type: 'decision', title: 'Registry is the source of projects', body: 'Projects come from config/workspace.json.', tags: ['registry'] });
  assert.equal(proposed.project, 'woodland', 'default project applies');
  assert.equal(proposed.projectLabel, 'Woodland');
  assert.equal(proposed.app.name, 'agent-workspace');
  assert.deepEqual(proposed.proposal.source, { kind: 'model', task: null });

  let memory = await call(MEMORY_TOOL, {});
  assert.ok(MemoryOutput.safeParse(memory).success);
  assert.equal(memory.records.length, 0);
  assert.equal(memory.pending.length, 1);
  assert.equal(memory.retentionDays, 365);

  const approved = await call(MEMORY_WRITE_TOOL, { op: 'approve', proposal: proposed.proposal.id });
  assert.equal(approved.op, 'approve');
  assert.equal(approved.record.title, 'Registry is the source of projects');
  memory = await call(MEMORY_TOOL, { query: 'registry' });
  assert.deepEqual(memory.records.map(r => r.id), [approved.record.id]);
  assert.equal(memory.pending.length, 0);
  assert.equal(memory.totals.decision, 1);

  const context = await call(CONTEXT_TOOL, { purpose: 'project registry', maxBytes: 2000 });
  assert.deepEqual(context.context.sources, [{ kind: 'memory', ref: approved.record.id }]);
  assert.ok(context.context.bytes <= 2000);
  const handoff = await call(HANDOFF_TOOL, { target: 'chatgpt', tasks: ['T-ABCDEFGH'] });
  assert.match(handoff.handoff.markdown, /Registry is the source of projects/);
  assert.match(handoff.handoff.markdown, /Not available \(unknown task, another project, or not readable\): T-ABCDEFGH/);
  assert.match(handoff.handoff.fileName, /^agent-workspace-handoff-woodland-chatgpt-\d{8}-\d{6}\.md$/);

  const second = await call(MEMORY_PROPOSE_TOOL, { project: 'airlock', type: 'issue', title: 'Flaky sensor', body: 'Sensor 3 drops frames.' });
  assert.equal((await call(MEMORY_WRITE_TOOL, { project: 'airlock', op: 'reject', proposal: second.proposal.id })).record, null);
  assert.equal((await call(MEMORY_TOOL, { project: 'airlock' })).pending.length, 0);
  assert.equal((await call(MEMORY_TOOL, { project: 'woodland' })).records.length, 1, 'projects stay isolated');
});

test('panel operations: add, update, archive, restore, delete and their field rules', async t2 => {
  const { call } = await setup(t2);
  const added = await call(MEMORY_WRITE_TOOL, { op: 'add', type: 'objective', title: 'Ship v1.0' });
  assert.equal(added.record.source.kind, 'panel');
  assert.equal(added.record.body, '');
  const id = added.record.id;
  assert.equal((await call(MEMORY_WRITE_TOOL, { op: 'update', record: id, body: 'With memory.' })).record.body, 'With memory.');
  assert.equal((await call(MEMORY_WRITE_TOOL, { op: 'archive', record: id })).record.status, 'archived');
  assert.equal((await call(MEMORY_TOOL, {})).records.length, 0);
  assert.equal((await call(MEMORY_TOOL, { includeArchived: true })).records.length, 1);
  assert.equal((await call(MEMORY_WRITE_TOOL, { op: 'restore', record: id })).record.status, 'active');
  assert.equal((await call(MEMORY_WRITE_TOOL, { op: 'delete', record: id })).record, null);

  const operation = (op, needs) => t('memory.errors.operation', { op, needs });
  assert.deepEqual(await call(MEMORY_WRITE_TOOL, { op: 'archive', proposal: 'P-AAAAAAAA' }), { error: operation('archive', 'record') });
  assert.deepEqual(await call(MEMORY_WRITE_TOOL, { op: 'archive', record: id, title: 'x' }), { error: operation('archive', 'record') });
  assert.deepEqual(await call(MEMORY_WRITE_TOOL, { op: 'add', type: 'objective' }), { error: operation('add', 'type, title') });
  assert.deepEqual(await call(MEMORY_WRITE_TOOL, { op: 'update', record: id }), { error: t('memory.errors.emptyUpdate') });
  assert.deepEqual(await call(MEMORY_WRITE_TOOL, { op: 'restore', record: id }), { error: t('memory.errors.not-found') });
  assert.deepEqual(await call(MEMORY_WRITE_TOOL, { op: 'approve', proposal: 'P-AAAAAAAA' }), { error: t('memory.errors.proposal-not-found') });
  await call(MEMORY_WRITE_TOOL, { op: 'add', type: 'objective', title: 'Same' });
  assert.deepEqual(await call(MEMORY_WRITE_TOOL, { op: 'add', type: 'decision', title: 'same' }), { error: t('memory.errors.duplicate') });
});

test('projects are validated against the registry; unknown arguments and invalid values are refused', async t2 => {
  const config = { schema: 1, projects: [
    { id: 'lumen', label: 'Lumen', roots: ['Projects/Lumen'], memory: { retentionDays: 30 } },
    { id: 'woodland', label: 'Woodland', roots: ['Projects/woodland'], active: false }
  ], preferences: { defaultProject: 'lumen' } };
  const { call } = await setup(t2, { config });
  const notAllowed = { error: t('errors.projectNotAllowed') };
  assert.deepEqual(await call(MEMORY_TOOL, { project: 'woodland' }), notAllowed, 'inactive projects are refused');
  assert.deepEqual(await call(MEMORY_PROPOSE_TOOL, { project: 'airlock', type: 'issue', title: 'x', body: 'y' }), notAllowed);
  assert.deepEqual(await call(MEMORY_WRITE_TOOL, { project: 'airlock', op: 'add', type: 'issue', title: 'x' }), notAllowed);
  const lumen = await call(MEMORY_TOOL, {});
  assert.equal(lumen.project, 'lumen');
  assert.equal(lumen.retentionDays, 30, 'retention comes from the project configuration');
  const invalid = { error: t('errors.invalidArguments') };
  assert.deepEqual(await call(MEMORY_TOOL, { project: 'lumen', evil: 1 }), invalid);
  assert.deepEqual(await call(MEMORY_PROPOSE_TOOL, { type: 'decision', title: 'x', body: '' }), invalid, 'empty bodies are refused');
  assert.deepEqual(await call(MEMORY_PROPOSE_TOOL, { type: 'decision', title: 'x', body: 'y', op: 'approve' }), invalid);
  assert.deepEqual(await call(MEMORY_PROPOSE_TOOL, { type: 'transcript', title: 'x', body: 'y' }), invalid);
  assert.deepEqual(await call(CONTEXT_TOOL, { maxBytes: 100 }), invalid);
  assert.deepEqual(await call(HANDOFF_TOOL, { target: 'email' }), invalid);
  assert.deepEqual(await call(HANDOFF_TOOL, { tasks: ['not-a-handle'] }), invalid);
});

test('an invalid registry and unsafe storage fail closed with dictionary messages and no paths', async t2 => {
  const broken = await setup(t2, { config: '{"schema":1,"projects":"none"}' });
  assert.deepEqual(await broken.call(MEMORY_TOOL, { project: 'woodland' }), { error: t('errors.registryInvalid') });
  const empty = await setup(t2, { config: { schema: 1, projects: [] } });
  assert.deepEqual(await empty.call(MEMORY_TOOL, {}), { error: t('errors.noProjects') }, 'first run: how to register a project');

  const { call, root, dir } = await setup(t2);
  await mkdir(join(root, 'data', 'projects', 'woodland'), { recursive: true });
  await mkdir(join(dir, 'elsewhere'));
  await symlink(join(dir, 'elsewhere'), join(root, 'data', 'projects', 'woodland', 'memory'));
  for (const [name, args] of [[MEMORY_TOOL, {}], [MEMORY_PROPOSE_TOOL, { type: 'issue', title: 'x', body: 'y' }], [CONTEXT_TOOL, {}], [HANDOFF_TOOL, {}]]) {
    const r = await call(name, args);
    assert.deepEqual(r, { error: t('memory.errors.unsafe') }, name);
    assert.ok(!r.error.includes(dir));
  }
});

test('handoff uses the injected task results for the selected tasks only', async t2 => {
  const calls = [];
  const taskResults = async (project, handles) => {
    calls.push({ project, handles });
    return [
      { handle: 'T-AAAAAAAA', title: 'Audit the registry', kind: 'review', state: 'completed', result: { status: 'partial', summary: 'Two issues found.', findings: [{ title: 'Backup names collide', detail: 'Same millisecond.', severity: 'medium', evidence: [{ file: 'workspace/registry.mjs', lines: 'L140', verified: true }] }], truncated: false } },
      { handle: 'T-BBBBBBBB', title: 'Other project task', kind: 'analysis', state: 'completed', result: null }
    ];
  };
  const { call } = await setup(t2, { toolDeps: { taskResults } });
  const r = await call(HANDOFF_TOOL, { project: 'airlock', target: 'claude', tasks: ['T-AAAAAAAA'], includeMemory: false, purpose: 'Second opinion' });
  assert.deepEqual(calls, [{ project: 'airlock', handles: ['T-AAAAAAAA'] }]);
  assert.deepEqual(r.handoff.sources, [{ kind: 'task', ref: 'T-AAAAAAAA' }]);
  assert.match(r.handoff.markdown, /Two issues found\./);
  assert.match(r.handoff.markdown, /\*\*medium\*\* Backup names collide/);
  assert.doesNotMatch(r.handoff.markdown, /Other project task/);
  assert.match(r.handoff.markdown, /Purpose: Second opinion/);
  assert.equal(r.project, 'airlock');
});
