// Portable bundles: export exclusions (paths, roots, policies, secrets,
// unscoped memory), strict import validation, dry runs, and apply rules
// (revision, never overwriting roots or policies, read-only profiles, memory
// imported with source "import").
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from './helpers.mjs';
import { t } from '../i18n/en.mjs';
import { Bundle, EXPORT_TOOL, IMPORT_TOOL, ImportOutput } from '../shared/settings-contract.mjs';
import { createRegistry } from '../workspace/registry.mjs';
import { createMemoryStore } from '../memory/store.mjs';
import { settingsTools } from '../tools/settings.mjs';
import { buildBundle, bundleFileName, planImport } from '../portability/bundle.mjs';
import { TransferError, exportBundle, importBundle } from '../portability/transfer.mjs';
import { parseWorkspaceConfig } from '../shared/workspace-contract.mjs';
import { sampleConfig } from './fixtures/sample-projects.mjs';
const builtinConfig = () => parseWorkspaceConfig(sampleConfig());

const APP = { name: 'agent-workspace', version: '1.0.0' };
const NOW = new Date('2026-12-13T12:00:00.000Z');

async function setup(t2) {
  const dir = await mkdtemp(join(tmpdir(), 'aw-bundle-'));
  t2.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const root = join(dir, 'root');
  for (const d of ['Projects/woodland', 'Projects/Lumen', 'Vault']) await mkdir(join(home, d), { recursive: true });
  // A file-based registry with a vault, a write-enabled policy, Codex data
  // sharing and a profile with instructions.
  const config = builtinConfig();
  config.projects[0].knowledge.vault = 'Vault';
  config.projects[0].policy.writeTasks = true;
  config.projects[0].providers.codex = { enabled: true, dataSharing: true };
  config.projects[0].description = 'Lore engine';
  config.projects.push({ ...structuredClone(config.projects[1]), id: 'lumen', label: 'Lumen', roots: ['Projects/Lumen'] });
  config.agentProfiles.push({ id: 'docs', label: 'Docs', provider: 'claude-code', role: 'researcher', access: 'read-only', model: 'sonnet', instructions: 'Write clear docs.', projects: ['woodland'] });
  await mkdir(join(root, 'config'), { recursive: true });
  await writeFile(join(root, 'config', 'workspace.json'), JSON.stringify(config));
  const registry = createRegistry({ root, home });
  const store = createMemoryStore({ dataDir: join(root, 'data'), now: () => NOW });
  return { dir, home, root, registry, store };
}

test('export excludes roots, vault paths, policies, providers, home paths and unscoped memory', async t2 => {
  const { registry, store, dir } = await setup(t2);
  await store.add('woodland', { type: 'decision', title: 'PRIVATE-MEMORY', body: 'private', tags: [] });
  const all = await exportBundle({ registry, store, scopes: ['project-templates', 'profiles', 'preferences', 'profiles'], appMeta: APP, now: NOW });
  assert.ok(Bundle.safeParse(all.bundle).success);
  assert.deepEqual(all.bundle.scopes, ['profiles', 'preferences', 'project-templates'], 'canonical, de-duplicated scopes');
  assert.equal(all.bundle.memory, null);
  assert.equal(all.fileName, 'agent-workspace-profiles_preferences_project-templates-2026-12-13.json');
  assert.equal(all.bytes, Buffer.byteLength(JSON.stringify(all.bundle)));
  const text = JSON.stringify(all.bundle);
  for (const needle of [dir, 'Projects/', 'Vault', '"roots"', '"vault"', 'writeTasks', 'readOnlyTasks', 'dataSharing', 'providers', 'PRIVATE-MEMORY', 'Airlock-Lab']) {
    assert.ok(!text.includes(needle), `bundle contains ${needle}`);
  }
  const wl = all.bundle.projectTemplates.find(p => p.id === 'woodland');
  assert.deepEqual(Object.keys(wl).sort(), ['description', 'id', 'knowledge', 'label', 'limits', 'retentionDays']);
  assert.deepEqual(wl.knowledge, { graphify: true, vaultWriteFolder: 'Agent Workspace' });
  assert.equal(all.bundle.agentProfiles.find(p => p.id === 'docs').instructions, 'Write clear docs.');

  const prefsOnly = await exportBundle({ registry, store, scopes: ['preferences'], appMeta: APP, now: NOW });
  assert.deepEqual([prefsOnly.bundle.agentProfiles, prefsOnly.bundle.projectTemplates, prefsOnly.bundle.memory], [[], [], null]);
  assert.equal(prefsOnly.bundle.preferences.defaultProject, 'woodland');
});

test('the memory scope exports one chosen project, without proposals or task references', async t2 => {
  const { registry, store } = await setup(t2);
  const p = await store.propose('woodland', { type: 'decision', title: 'From a task', body: 'b', tags: [], task: 'T-ABCDEFGH' }, { source: 'task' });
  await store.approve('woodland', p.id);
  const archived = await store.add('woodland', { type: 'reference', title: 'Archived ref', body: 'r', tags: [] });
  await store.archive('woodland', archived.id);
  await store.propose('woodland', { type: 'issue', title: 'PENDING-ONLY', body: 'p', tags: [] });
  await store.add('lumen', { type: 'objective', title: 'OTHER-PROJECT', body: 'o', tags: [] });
  await assert.rejects(exportBundle({ registry, store, scopes: ['memory'], appMeta: APP, now: NOW }), e => e instanceof TransferError && e.code === 'memory-project');
  await assert.rejects(exportBundle({ registry, store, scopes: ['memory'], project: 'nope', appMeta: APP, now: NOW }), e => e.code === 'memory-project');
  const r = await exportBundle({ registry, store, scopes: ['memory'], project: 'woodland', appMeta: APP, now: NOW });
  assert.equal(r.fileName, 'agent-workspace-memory-woodland-2026-12-13.json');
  assert.deepEqual(r.bundle.memory.map(m => m.title).sort(), ['Archived ref', 'From a task']);
  assert.ok(r.bundle.memory.every(m => m.source.task === null));
  assert.doesNotMatch(JSON.stringify(r.bundle), /PENDING-ONLY|OTHER-PROJECT|T-ABCDEFGH/);
  assert.ok(store.audit('woodland').some(e => e.op === 'export' && e.source === 'panel'));
  await assert.rejects(exportBundle({ registry, store, scopes: ['memory'], project: 'woodland', appMeta: APP, now: NOW, maxBytes: 100 }), e => e.code === 'too-large');
  assert.match(bundleFileName({ scopes: ['memory', 'profiles'], project: 'lumen', now: NOW }), /^agent-workspace-profiles_memory-lumen-2026-12-13\.json$/);
});

test('import validation is strict and never echoes caller-controlled keys', async () => {
  const config = builtinConfig();
  const plan = raw => planImport(raw, { config, target: null });
  const good = buildBundle({ config, scopes: ['profiles'], appMeta: APP, now: NOW });
  assert.deepEqual(plan('nope').problems, [t('settings.import.format')]);
  assert.deepEqual(plan({ ...good, format: 'other' }).problems, [t('settings.import.format')]);
  assert.deepEqual(plan({ ...good, version: 2 }).problems, [t('settings.import.version', { version: 1 })]);
  const extra = plan({ ...good, '<script>evil': 1, agentProfiles: [{ ...good.agentProfiles[0], 'x-secret': 'token' }] });
  assert.equal(extra.valid, false);
  assert.ok(extra.problems.includes(t('settings.import.unknownField', { path: t('settings.import.root') })));
  assert.ok(extra.problems.includes(t('settings.import.unknownField', { path: 'agentProfiles.0' })));
  assert.doesNotMatch(extra.problems.join('\n'), /script|evil|secret|token/);
  assert.deepEqual(extra.changes, { profiles: 0, preferences: false, projectTemplates: 0, memory: 0 });

  const unscoped = plan({ ...good, scopes: [] });
  assert.equal(unscoped.valid, false);
  assert.equal(unscoped.problems[0], t('settings.import.scopeMissing', { scope: 'profiles' }), 'blocking problems come first');
  const dupes = plan({ ...good, agentProfiles: [{ ...good.agentProfiles[0], id: 'new-one' }, { ...good.agentProfiles[0], id: 'new-one' }] });
  assert.ok(dupes.problems.includes(t('settings.import.duplicateIds', { scope: 'profiles' })));
  const memoryBundle = { ...good, scopes: ['memory'], agentProfiles: [], memory: [{ id: 'M-AAAAAAAA', type: 'decision', title: 'x' }] };
  const memoryPlan = plan(memoryBundle);
  assert.ok(memoryPlan.problems.includes(t('settings.import.memoryTarget')));
  assert.ok(memoryPlan.problems.includes(t('settings.import.memoryRecord', { index: 0 })));
  const template = buildBundle({ config, scopes: ['project-templates'], appMeta: APP, now: NOW });
  template.projectTemplates[0].retentionDays = 99999;
  assert.ok(plan(template).problems.includes(t('settings.import.templateInvalid', { id: 'woodland' })));
});

test('import apply: revision required, profiles read-only, roots and policies untouched, memory as "import" records', async t2 => {
  const { registry, store } = await setup(t2);
  await store.add('lumen', { type: 'decision', title: 'Already here', body: 'same', tags: [] });
  const foreign = builtinConfig();
  foreign.projects[0].label = 'Woodland Renamed';
  foreign.projects[0].description = 'Imported description';
  foreign.projects[0].memory.retentionDays = 30;
  foreign.projects[0].policy.maxConcurrent = 4;
  foreign.projects[0].policy.writeTasks = false;
  foreign.preferences.theme = 'dark';
  foreign.preferences.defaultProject = 'smithy';
  foreign.agentProfiles = [
    { id: 'implementer', label: 'Replaced?', provider: 'codex', role: 'reviewer', access: 'read-only', model: null, instructions: '', projects: null },
    { id: 'builder', label: 'Builder', provider: 'claude-code', role: 'implementer', access: 'write', model: null, instructions: 'Build.', projects: ['woodland', 'unknown-project'] }
  ];
  const bundle = buildBundle({ config: foreign, scopes: ['profiles', 'preferences', 'project-templates', 'memory'], appMeta: APP, now: NOW, memory: [
    { id: 'M-AAAAAAAA', type: 'decision', title: 'Already here', body: 'same', tags: [], source: { kind: 'panel', task: null }, status: 'active', createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() },
    { id: 'M-BBBBBBBB', type: 'requirement', title: 'Imported requirement', body: 'Must import.', tags: ['portability'], source: { kind: 'model', task: null }, status: 'active', createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() }
  ] });
  const before = registry.load();
  const dry = await importBundle({ registry, store, bundle, mode: 'validate', project: 'lumen' });
  assert.equal(dry.valid, true);
  assert.equal(dry.applied, false);
  assert.equal(dry.revision, before.revision);
  assert.deepEqual(dry.changes, { profiles: 1, preferences: true, projectTemplates: 1, memory: 1 });
  assert.ok(dry.problems.includes(t('settings.import.profileExists', { id: 'implementer' })));
  assert.ok(dry.problems.includes(t('settings.import.memoryDuplicates', { count: 1 })));
  assert.equal(registry.load().revision, before.revision, 'validation writes nothing');
  assert.equal(store.records('lumen').length, 1);

  await assert.rejects(importBundle({ registry, store, bundle, mode: 'apply', project: 'lumen' }), e => e instanceof TransferError && e.code === 'revision-required');
  await assert.rejects(importBundle({ registry, store, bundle, mode: 'apply', project: 'lumen', revision: 'stale' }), e => e.code === 'conflict');
  const applied = await importBundle({ registry, store, bundle, mode: 'apply', project: 'lumen', revision: before.revision });
  assert.equal(applied.applied, true);
  assert.notEqual(applied.revision, before.revision);

  const config = registry.load().config;
  const wl = config.projects.find(p => p.id === 'woodland');
  assert.deepEqual([wl.label, wl.description, wl.memory.retentionDays], ['Woodland Renamed', 'Imported description', 30]);
  assert.deepEqual(wl.roots, ['Projects/woodland'], 'roots are never overwritten');
  assert.equal(wl.knowledge.vault, 'Vault', 'vault paths are never overwritten');
  assert.deepEqual([wl.policy.writeTasks, wl.policy.maxConcurrent], [true, 2], 'policies are never overwritten');
  assert.deepEqual(wl.providers.codex, { enabled: true, dataSharing: true });
  assert.equal(config.preferences.theme, 'dark');
  assert.equal(config.agentProfiles.find(p => p.id === 'implementer').label, 'Implementer', 'existing profiles are never replaced');
  const builder = config.agentProfiles.find(p => p.id === 'builder');
  assert.equal(builder.access, 'read-only', 'profiles are imported read-only');
  assert.deepEqual(builder.projects, ['woodland'], 'unknown project references are dropped');

  const records = store.records('lumen');
  assert.equal(records.length, 2);
  const imported = records.find(r => r.title === 'Imported requirement');
  assert.deepEqual(imported.source, { kind: 'import', task: null });
  assert.notEqual(imported.id, 'M-BBBBBBBB', 'imported records get new identifiers');
  assert.ok(store.audit('lumen').some(e => e.op === 'import' && e.id === imported.id));
});

test('templates for unknown projects are skipped; templates never create projects', async () => {
  const config = builtinConfig();
  const foreign = structuredClone(config);
  foreign.projects.push({ ...structuredClone(foreign.projects[0]), id: 'elsewhere', label: 'Elsewhere', roots: ['Elsewhere'] });
  const bundle = buildBundle({ config: foreign, scopes: ['project-templates'], appMeta: APP, now: NOW });
  const plan = planImport(bundle, { config, target: null });
  assert.equal(plan.valid, true);
  assert.deepEqual(plan.problems, [t('settings.import.templateNoProject', { id: 'elsewhere' })]);
  assert.equal(plan.changes.projectTemplates, 0, 'identical templates change nothing');
});

test('workspace_export and workspace_import round-trip through the client', async t2 => {
  const { registry, store, root } = await setup(t2);
  await store.add('woodland', { type: 'objective', title: 'Round trip', body: 'r', tags: [] });
  const session = await connect({ registry, root, toolModules: [settingsTools], toolDeps: { memoryStore: store }, readUi: async () => 'x' });
  t2.after(() => session.close());
  const call = async (name, args) => {
    const r = await session.client.callTool({ name, arguments: args });
    return r.isError ? { error: r.content[0].text } : r.structuredContent;
  };
  assert.deepEqual(await call(EXPORT_TOOL, { scopes: ['memory'] }), { error: t('settings.errors.memory-project') });
  assert.deepEqual(await call(EXPORT_TOOL, { scopes: [] }), { error: t('errors.invalidArguments') });
  const exported = await call(EXPORT_TOOL, { scopes: ['memory', 'profiles'], project: 'woodland' });
  assert.equal(exported.fileName, `agent-workspace-profiles_memory-woodland-${new Date().toISOString().slice(0, 10)}.json`);
  assert.equal(exported.bundle.memory.length, 1);
  const validated = await call(IMPORT_TOOL, { bundle: exported.bundle, mode: 'validate', project: 'lumen' });
  assert.ok(ImportOutput.safeParse(validated).success);
  assert.deepEqual(validated.changes, { profiles: 0, preferences: false, projectTemplates: 0, memory: 1 });
  assert.deepEqual(await call(IMPORT_TOOL, { bundle: exported.bundle, mode: 'apply', project: 'lumen' }), { error: t('settings.errors.revision-required') });
  const applied = await call(IMPORT_TOOL, { bundle: exported.bundle, mode: 'apply', project: 'lumen', revision: validated.revision });
  assert.equal(applied.applied, true);
  assert.equal(store.records('lumen')[0].title, 'Round trip');
  const bad = await call(IMPORT_TOOL, { bundle: { format: 'agent-workspace-bundle', version: 1 }, mode: 'validate' });
  assert.equal(bad.valid, false);
  assert.ok(bad.problems.length > 0);
});
