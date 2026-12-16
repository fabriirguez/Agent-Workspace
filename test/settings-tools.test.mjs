// Settings tools through the official MCP client: path-free project cards,
// app-only settings, optimistic concurrency, refused sensitive fields, and
// root and vault validation (traversal, links, nesting, missing directories).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from './helpers.mjs';
import { t } from '../i18n/en.mjs';
import { EXPORT_TOOL, IMPORT_TOOL, PROJECTS_TOOL, ProjectsOutput, SETTINGS_TOOL, SETTINGS_UPDATE_TOOL, SettingsOutput } from '../shared/settings-contract.mjs';
import { builtinConfig, parseWorkspaceConfig } from '../shared/workspace-contract.mjs';
import { sampleConfig } from './fixtures/sample-projects.mjs';
import { createRegistry } from '../workspace/registry.mjs';
import { settingsTools } from '../tools/settings.mjs';
import { ConfigError, applyPanelChange, assertPanelSafe, setPolicy } from '../admin/config.mjs';

async function setup(t2, { config = sampleConfig(), rootInHome = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'aw-settings-'));
  t2.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const root = rootInHome ? join(home, '.agent-workspace') : join(dir, 'root');
  for (const d of ['Projects/woodland/sub', 'Projects/Lumen/sub', 'Projects/Other', 'Notes', 'Real/child']) await mkdir(join(home, d), { recursive: true });
  await writeFile(join(home, 'file.txt'), 'x');
  await symlink(join(home, 'Real'), join(home, 'LinkDir'));
  await symlink(join(home, 'Real'), join(home, 'LinkParent'));
  if (config) {
    await mkdir(join(root, 'config'), { recursive: true });
    await writeFile(join(root, 'config', 'workspace.json'), typeof config === 'string' ? config : JSON.stringify(config));
  }
  const registry = createRegistry({ root, home });
  const session = await connect({ registry, root, toolModules: [settingsTools], readUi: async () => 'x' });
  t2.after(() => session.close());
  const call = async (name, args) => {
    const r = await session.client.callTool({ name, arguments: args });
    return r.isError ? { error: r.content[0].text } : r.structuredContent;
  };
  const revision = async () => (await call(SETTINGS_TOOL, {})).revision;
  const update = async change => call(SETTINGS_UPDATE_TOOL, { revision: await revision(), change });
  return { ...session, call, update, revision, registry, root, home, dir };
}

const err = code => ({ error: t(`settings.errors.${code}`) });

test('settings tools: workspace_projects is model-visible, everything else app-only', async t2 => {
  const { client } = await setup(t2);
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map(x => [x.name, x]));
  assert.equal(byName[PROJECTS_TOOL]._meta?.ui?.visibility, undefined);
  assert.equal(byName[PROJECTS_TOOL].annotations.readOnlyHint, true);
  for (const name of [SETTINGS_TOOL, SETTINGS_UPDATE_TOOL, EXPORT_TOOL, IMPORT_TOOL]) {
    assert.deepEqual(byName[name]._meta.ui.visibility, ['app'], name);
    assert.equal(byName[name].inputSchema.additionalProperties, false, name);
    assert.match(byName[name].description, /^[\x20-\x7E]+$/);
  }
  assert.equal(byName[SETTINGS_UPDATE_TOOL].annotations.readOnlyHint, false);
  assert.equal(byName[IMPORT_TOOL].annotations.readOnlyHint, false);
});

test('workspace_projects returns capabilities and counts, never paths', async t2 => {
  const { call, home, dir } = await setup(t2);
  await mkdir(join(home, 'Projects/woodland/graphify-out'));
  await writeFile(join(home, 'Projects/woodland/graphify-out/graph.json'), '{}');
  const r = await call(PROJECTS_TOOL, {});
  assert.ok(ProjectsOutput.safeParse(r).success);
  assert.equal(r.registry, 'file');
  assert.equal(r.defaultProject, 'woodland');
  const wl = r.projects.find(p => p.id === 'woodland');
  assert.deepEqual(wl, {
    id: 'woodland', label: 'Woodland', active: true, description: '', roots: 1, rootsPresent: 1, graphify: true, vault: false,
    readOnlyTasks: true, writeTasks: false, providers: { 'claude-code': true, codex: false }
  });
  assert.equal(r.projects.find(p => p.id === 'airlock').rootsPresent, 0);
  const text = JSON.stringify(r);
  for (const needle of [dir, 'Projects/', 'Airlock-Lab', 'graphify-out', '/']) assert.ok(!text.replace(/"observedAt":"[^"]+"/, '').includes(needle), `no ${needle}`);
});

test('workspace_projects includes inactive projects on request and fails closed on an invalid registry', async t2 => {
  const config = { schema: 1, projects: [
    { id: 'lumen', label: 'Lumen', roots: ['Projects/Lumen'], policy: { writeTasks: true }, providers: { codex: { enabled: true, dataSharing: true } } },
    { id: 'woodland', label: 'Woodland', roots: ['Projects/woodland'], active: false }
  ], preferences: { defaultProject: 'lumen' } };
  const { call } = await setup(t2, { config });
  const active = await call(PROJECTS_TOOL, {});
  assert.deepEqual(active.projects.map(p => p.id), ['lumen']);
  assert.equal(active.projects[0].writeTasks, true);
  assert.equal(active.projects[0].providers.codex, true);
  assert.deepEqual((await call(PROJECTS_TOOL, { includeInactive: true })).projects.map(p => [p.id, p.active]), [['lumen', true], ['woodland', false]]);

  const broken = await setup(t2, { config: '{"schema":1,"projects":[{"id":"x","label":"X","roots":["/etc"]}]}' });
  const r = await broken.call(PROJECTS_TOOL, {});
  assert.deepEqual([r.registry, r.defaultProject, r.projects], ['invalid', null, []]);
  const s = await broken.call(SETTINGS_TOOL, {});
  assert.deepEqual([s.registry, s.projects, s.preferences], ['invalid', [], null]);
  assert.deepEqual(await broken.call(SETTINGS_UPDATE_TOOL, { revision: s.revision, change: { kind: 'preferences', preferences: { theme: 'dark' } } }), err('registry-invalid'));
});

test('workspace_settings returns relative roots, presence and the revision', async t2 => {
  const { call } = await setup(t2);
  const s = await call(SETTINGS_TOOL, {});
  assert.ok(SettingsOutput.safeParse(s).success);
  assert.equal(s.registry, 'file');
  assert.match(s.revision, /^[0-9a-f]{16}$/);
  assert.deepEqual(s.projects.find(p => p.id === 'woodland').roots, ['Projects/woodland']);
  assert.deepEqual(s.projects.find(p => p.id === 'woodland').rootsPresent, [true]);
  assert.deepEqual(s.projects.find(p => p.id === 'agent-workspace').rootsPresent, [false, false]);
  assert.equal(s.adminCommand, t('settings.adminCommand'));
  assert.equal(s.agentProfiles.length, 4);
});

test('updates need the current revision; the first write creates a private registry file', async t2 => {
  const { call, registry } = await setup(t2, { config: null });
  const before = await call(SETTINGS_TOOL, {});
  assert.deepEqual([before.registry, before.revision, before.projects, before.preferences.defaultProject], ['builtin', 'builtin', [], null], 'first run: nothing registered');
  const added = await call(SETTINGS_UPDATE_TOOL, { revision: before.revision, change: { kind: 'project-add', project: { id: 'lumen', label: 'Lumen', roots: ['Projects/Lumen'], description: 'New project', retentionDays: 90, limits: { maxTurns: 10 } } } });
  assert.equal(added.registry, 'file');
  assert.notEqual(added.revision, before.revision);
  const lumen = added.projects.find(p => p.id === 'lumen');
  assert.deepEqual([lumen.label, lumen.description, lumen.memory.retentionDays, lumen.policy.maxTurns, lumen.active], ['Lumen', 'New project', 90, 10, true]);
  assert.deepEqual([lumen.policy.writeTasks, lumen.policy.readOnlyTasks, lumen.providers.codex.enabled], [false, true, false], 'new projects get the default policy');
  assert.equal((await stat(registry.file)).mode & 0o777, 0o600);
  const saved = await readFile(registry.file, 'utf8');
  const stale = await call(SETTINGS_UPDATE_TOOL, { revision: before.revision, change: { kind: 'preferences', preferences: { theme: 'dark' } } });
  assert.deepEqual(stale, err('conflict'));
  assert.equal(await readFile(registry.file, 'utf8'), saved, 'a stale change writes nothing');
  const dark = await call(SETTINGS_UPDATE_TOOL, { revision: added.revision, change: { kind: 'preferences', preferences: { theme: 'dark' } } });
  assert.equal(dark.preferences.theme, 'dark');
});

test('policies, providers and write profiles cannot be changed through the panel', async t2 => {
  const { call, update, revision } = await setup(t2);
  const invalid = { error: t('errors.invalidArguments') };
  const rev = await revision();
  for (const project of [
    { id: 'woodland', policy: { writeTasks: true } },
    { id: 'woodland', writeTasks: true },
    { id: 'woodland', readOnlyTasks: false },
    { id: 'woodland', providers: { codex: { enabled: true, dataSharing: true } } },
    { id: 'woodland', limits: { writeTasks: true } },
    { id: 'woodland', memory: { retentionDays: 1 } }
  ]) {
    assert.deepEqual(await call(SETTINGS_UPDATE_TOOL, { revision: rev, change: { kind: 'project-update', project } }), invalid, JSON.stringify(project));
  }
  assert.deepEqual(await update({ kind: 'profile-upsert', profile: { id: 'writer', label: 'Writer', provider: 'claude-code', role: 'implementer', access: 'write' } }), invalid);
  assert.deepEqual(await update({ kind: 'policy', project: 'woodland', writeTasks: true }), invalid);
  assert.deepEqual(await call(SETTINGS_UPDATE_TOOL, { revision: rev, change: { kind: 'preferences', preferences: { theme: 'dark' } }, policy: {} }), invalid);

  const upserted = await update({ kind: 'profile-upsert', profile: { id: 'implementer', label: 'Implementer', provider: 'claude-code', role: 'implementer', access: 'read-only' } });
  assert.equal(upserted.agentProfiles.find(p => p.id === 'implementer').access, 'read-only', 'the panel can only narrow a profile');
  const added = await update({ kind: 'profile-upsert', profile: { id: 'docs', label: 'Docs writer', provider: 'claude-code', role: 'researcher', access: 'read-only', projects: ['woodland'] } });
  assert.deepEqual(added.agentProfiles.find(p => p.id === 'docs').projects, ['woodland']);
  assert.deepEqual(await update({ kind: 'profile-upsert', profile: { id: 'ghost', label: 'Ghost', provider: 'codex', role: 'reviewer', access: 'read-only', projects: ['nope'] } }), err('project-unknown'));
  assert.equal((await update({ kind: 'profile-remove', id: 'docs' })).agentProfiles.some(p => p.id === 'docs'), false);
  assert.deepEqual(await update({ kind: 'profile-remove', id: 'docs' }), err('profile-unknown'));

  // Second line of defense on the computed result.
  const base = parseWorkspaceConfig(sampleConfig());
  for (const mutate of [
    c => { c.projects[0].policy.writeTasks = true; },
    c => { c.projects[0].policy.readOnlyTasks = false; },
    c => { c.projects[0].providers.codex.dataSharing = true; },
    c => { c.projects.pop(); },
    c => { c.agentProfiles.push({ ...c.agentProfiles[3], id: 'writer2' }); }
  ]) {
    const next = structuredClone(base);
    mutate(next);
    assert.throws(() => assertPanelSafe(base, next), e => e instanceof ConfigError && e.code === 'sensitive');
  }
  assert.doesNotThrow(() => assertPanelSafe(base, structuredClone(base)));
  assert.equal(setPolicy(base, 'woodland', { writeTasks: true }).widened[0], 'writeTasks', 'policy changes exist only for the admin CLI');
});

test('root validation: traversal, absolute paths, missing directories, files, links and nesting are refused', async t2 => {
  const { update, home } = await setup(t2);
  const add = roots => update({ kind: 'project-add', project: { id: 'newp', label: 'New', roots } });
  // A root that differs only in letter case is the same folder on a
  // case-insensitive filesystem (macOS default: an overlap) and a missing
  // folder on a case-sensitive one (Linux). Both are refused.
  const { existsSync } = await import('node:fs');
  const caseInsensitive = existsSync(join(home, 'projects', 'WOODLAND'));
  const sameFolderOtherCase = caseInsensitive ? 'root-overlap' : 'root-missing';
  const cases = [
    [['../escape'], 'root-invalid'],
    [['Projects/../Projects/Lumen'], 'root-invalid'],
    [['./Projects/Lumen'], 'root-invalid'],
    [['Projects//Lumen'], 'root-invalid'],
    [['/etc'], 'root-invalid'],
    [['~/Projects/Lumen'], 'root-invalid'],
    [['Projects\\Lumen'], 'root-invalid'],
    [['Projects/Missing'], 'root-missing'],
    [['file.txt'], 'root-not-directory'],
    [['LinkDir'], 'root-symlink'],
    [['LinkParent/child'], 'root-symlink'],
    [['Projects/woodland/sub'], 'root-overlap'],
    [['Projects'], 'root-overlap'],
    [['projects/WOODLAND'], sameFolderOtherCase],
    [['Projects/Lumen', 'Projects/Lumen/sub'], 'root-overlap'],
    [['Projects/Lumen', 'projects/lumen'], 'root-overlap']   // compared case-insensitively within one request
  ];
  for (const [roots, code] of cases) assert.deepEqual(await add(roots), err(code), JSON.stringify(roots));
  await assert.rejects(stat(join(home, 'Projects/Missing')), { code: 'ENOENT' }, 'project directories are never created');
  const ok = await add(['Projects/Lumen', 'Projects/Other']);
  assert.deepEqual(ok.projects.find(p => p.id === 'newp').roots, ['Projects/Lumen', 'Projects/Other']);
  assert.deepEqual(await update({ kind: 'project-add', project: { id: 'newp', label: 'Again', roots: ['Notes'] } }), err('project-exists'));
  assert.deepEqual(await update({ kind: 'project-add', project: { id: 'third', label: 'Third', roots: ['Projects/Lumen/sub'] } }), err('root-overlap'));
  assert.deepEqual(await update({ kind: 'project-add', project: { id: 'fourth', label: '<b>Bold</b>', roots: ['Notes'] } }), err('invalid'));
});

test('the Agent Workspace data folder cannot become a project root', async t2 => {
  const { update, root } = await setup(t2, { rootInHome: true });
  await mkdir(root, { recursive: true });
  assert.deepEqual(await update({ kind: 'project-add', project: { id: 'self', label: 'Self', roots: ['.agent-workspace'] } }), err('root-workspace'));
});

test('vault validation and project updates keep existing roots that are missing on this machine', async t2 => {
  const { update } = await setup(t2);
  const edit = project => update({ kind: 'project-update', project });
  for (const [vault, code] of [['Missing', 'vault-missing'], ['file.txt', 'vault-not-directory'], ['LinkDir', 'vault-symlink'], ['../x', 'vault-invalid'], ['/Users', 'vault-invalid']]) {
    assert.deepEqual(await edit({ id: 'woodland', vault }), err(code), vault);
  }
  let r = await edit({ id: 'woodland', vault: 'Notes', label: 'Woodland Lab', graphify: false, limits: { maxConcurrent: 3, maxBudgetUsd: 1.5 }, retentionDays: 120 });
  let wl = r.projects.find(p => p.id === 'woodland');
  assert.deepEqual([wl.knowledge.vault, wl.label, wl.knowledge.graphify, wl.policy.maxConcurrent, wl.policy.maxBudgetUsd, wl.memory.retentionDays], ['Notes', 'Woodland Lab', false, 3, 1.5, 120]);
  r = await edit({ id: 'woodland', vault: null });
  assert.equal(r.projects.find(p => p.id === 'woodland').knowledge.vault, null);

  // airlock's built-in root does not exist here: other edits still work, and
  // the missing root may be kept while a new, present root is added.
  r = await edit({ id: 'airlock', label: 'Airlock' });
  assert.equal(r.projects.find(p => p.id === 'airlock').label, 'Airlock');
  r = await edit({ id: 'airlock', roots: ['Projects/Airlock-Lab', 'Projects/Other'] });
  assert.deepEqual(r.projects.find(p => p.id === 'airlock').roots, ['Projects/Airlock-Lab', 'Projects/Other']);
  assert.deepEqual(await edit({ id: 'airlock', roots: ['Projects/Airlock-Lab', 'Projects/Gone'] }), err('root-missing'));
  assert.deepEqual(await edit({ id: 'nope', label: 'x' }), err('project-unknown'));

  for (const id of ['woodland', 'airlock', 'smithy']) await edit({ id, active: false });
  assert.deepEqual(await edit({ id: 'agent-workspace', active: false }), err('last-active'));
  assert.deepEqual(await update({ kind: 'preferences', preferences: { defaultProject: 'woodland' } }), err('default-project'), 'inactive default refused');
  assert.deepEqual(await update({ kind: 'preferences', preferences: { defaultProject: 'unknown' } }), err('default-project'));
  assert.equal((await update({ kind: 'preferences', preferences: { defaultProject: 'agent-workspace', refreshSeconds: 30 } })).preferences.refreshSeconds, 30);
});

test('a change to one preference keeps the others', async t2 => {
  const { call } = await setup(t2);
  const { revision } = await call(SETTINGS_TOOL, {});
  const tuned = await call(SETTINGS_UPDATE_TOOL, { revision, change: { kind: 'preferences', preferences: { autoRefresh: false, refreshSeconds: 60, defaultProject: 'airlock' } } });
  const dark = await call(SETTINGS_UPDATE_TOOL, { revision: tuned.revision, change: { kind: 'preferences', preferences: { theme: 'dark' } } });
  assert.deepEqual(dark.preferences, { theme: 'dark', autoRefresh: false, refreshSeconds: 60, defaultProject: 'airlock' });
});

test('applyPanelChange is pure: the input configuration is never mutated', () => {
  const base = builtinConfig();
  const snapshot = JSON.stringify(base);
  const next = applyPanelChange(base, { kind: 'preferences', preferences: { theme: 'light' } }, { home: '/nonexistent-home', workspaceRoot: null });
  assert.equal(next.preferences.theme, 'light');
  assert.equal(JSON.stringify(base), snapshot);
});
