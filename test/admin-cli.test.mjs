// Local admin CLI (admin/cli.mjs), spawned with HOME and AGENT_WORKSPACE_ROOT
// pointing at temporary directories: projects, policies (confirmation and
// warnings), vaults, profiles, export, import, memory export and deletion,
// dictionary-only output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { t } from '../i18n/en.mjs';
import { createMemoryStore } from '../memory/store.mjs';

import { sampleConfig } from './fixtures/sample-projects.mjs';
const CLI = fileURLToPath(new URL('../admin/cli.mjs', import.meta.url));

async function setup(t2, { registered = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'aw-admin-'));
  t2.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const root = join(dir, 'root');
  for (const d of ['Projects/woodland', 'Projects/Lumen', 'Notes', 'Real']) await mkdir(join(home, d), { recursive: true });
  await symlink(join(home, 'Real'), join(home, 'Linked'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env: { HOME: home, AGENT_WORKSPACE_ROOT: root }, encoding: 'utf8', timeout: 30_000 });
    assert.doesNotMatch(r.stdout + r.stderr, /\{[a-zA-Z]+\}/, `unreplaced placeholder in output of ${args.join(' ')}`);
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const json = (...args) => {
    const r = run(...args, '--json');
    assert.equal(r.code, 0, r.err);
    return JSON.parse(r.out);
  };
  const file = join(root, 'config', 'workspace.json');
  if (registered) {
    // The synthetic sample projects, as registered by an owner after the first run.
    await mkdir(join(root, 'config'), { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(sampleConfig()), { mode: 0o600 });
  }
  const config = async () => JSON.parse(await readFile(file, 'utf8'));
  return { dir, home, root, run, json, file, config };
}

test('first run: read-only commands work with no project registered and create nothing', async t2 => {
  const { run, json, root } = await setup(t2, { registered: false });
  const list = run('projects', 'list');
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /^Configuration: builtin /);
  assert.match(list.out, new RegExp(t('settings.admin.messages.noProjects').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const listed = json('projects', 'list');
  assert.equal(listed.registry, 'builtin');
  assert.deepEqual([listed.projects, listed.defaultProject], [[], null], 'no project is built in');
  assert.equal(run('projects', 'check').code, 0);
  assert.equal(run('policy', 'show', '--project', 'woodland').code, 1, 'an unregistered project is unknown');
  assert.match(run('profiles', 'list').out, /implementer · Implementer · claude-code · implementer · write · projects: all/);
  await assert.rejects(stat(root), { code: 'ENOENT' }, 'reads never create the workspace root');
});

test('registered projects are listed with their roots and policies', async t2 => {
  const { run } = await setup(t2);
  const list = run('projects', 'list');
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /^Configuration: file /);
  assert.match(list.out, /woodland · Woodland · active · roots: Projects\/woodland \(present\) · write tasks: off · read-only tasks: on · Codex: off/);
  assert.match(list.out, /Projects\/Airlock-Lab \(missing\)/);
  assert.match(run('policy', 'show', '--project', 'woodland').out, /write tasks: off/);
});

test('projects add creates the registry on first write; roots must exist, be real and not nest', async t2 => {
  const { run, json, file, config, home } = await setup(t2, { registered: false });
  const refused = (args, message) => {
    const r = run('projects', 'add', ...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.err.trim(), message, args.join(' '));
  };
  const rootError = (value, code) => t('settings.admin.errors.withValue', { value, message: t(`settings.errors.${code}`) });
  refused(['--id', 'lumen', '--label', 'Lumen', '--root', 'Projects/Missing'], rootError('Projects/Missing', 'root-missing'));
  refused(['--id', 'lumen', '--label', 'Lumen', '--root', '../outside'], rootError('../outside', 'root-invalid'));
  refused(['--id', 'lumen', '--label', 'Lumen', '--root', 'Linked'], rootError('Linked', 'root-symlink'));
  refused(['--id', 'L', '--label', 'Lumen', '--root', 'Projects/Lumen'], t('settings.admin.errors.badId', { id: 'L' }));
  refused(['--id', 'lumen', '--root', 'Projects/Lumen'], t('settings.admin.errors.missingOption', { name: '--label' }));
  await assert.rejects(stat(file), { code: 'ENOENT' }, 'refused changes write nothing');
  await assert.rejects(stat(join(home, 'Projects/Missing')), { code: 'ENOENT' }, 'project directories are never created');

  const added = run('projects', 'add', '--id', 'lumen', '--label', 'Lumen', '--root', 'Projects/Lumen', '--description', 'Language project');
  assert.equal(added.code, 0, added.err);
  assert.match(added.out, /Project lumen added\./);
  assert.match(added.out, /default policy: read-only tasks on, write tasks off, Codex off/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(file, '..'))).mode & 0o777, 0o700);
  const c = await config();
  assert.deepEqual(c.projects.map(p => p.id), ['lumen'], 'the first project creates the registry');
  assert.equal(json('projects', 'list').defaultProject, 'lumen', 'the only project is the default');
  refused(['--id', 'other', '--label', 'Other', '--root', 'Projects'], rootError('Projects', 'root-overlap'));
  assert.equal(c.projects.at(-1).description, 'Language project');
  refused(['--id', 'lumen', '--label', 'Again', '--root', 'Notes'], t('settings.errors.project-exists'));
  assert.equal(json('projects', 'list').registry, 'file');
});

test('policy set: widening needs --confirm and prints a warning; narrowing does not', async t2 => {
  const { run, json, file, config } = await setup(t2);
  const denied = run('policy', 'set', '--project', 'woodland', '--write-tasks', 'on');
  assert.equal(denied.code, 1);
  assert.match(denied.err, /^WARNING: write tasks let agents edit files in the roots of Woodland/m);
  assert.match(denied.err, /Re-run with --confirm woodland/);
  assert.deepEqual(await config(), sampleConfig(), 'nothing written without confirmation');
  assert.equal(run('policy', 'set', '--project', 'woodland', '--write-tasks', 'on', '--confirm', 'airlock').code, 1, 'the confirmation must name the project');

  const ok = run('policy', 'set', '--project', 'woodland', '--write-tasks', 'on', '--codex', 'on', '--codex-data-sharing', 'on', '--confirm', 'woodland');
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /WARNING: write tasks/);
  assert.match(ok.out, /WARNING: the code and task content of Woodland may be sent to the Codex service/);
  assert.match(ok.out, /Policy of woodland updated: write tasks, Codex, Codex data sharing\./);
  let wl = (await config()).projects[0];
  assert.deepEqual([wl.policy.writeTasks, wl.providers.codex], [true, { enabled: true, dataSharing: true }]);

  const narrowed = json('policy', 'set', '--project', 'woodland', '--write-tasks', 'off', '--codex-data-sharing', 'off');
  assert.deepEqual([narrowed.changed, narrowed.widened, narrowed.warnings], [['writeTasks', 'codexDataSharing'], [], []]);
  wl = (await config()).projects[0];
  assert.deepEqual([wl.policy.writeTasks, wl.providers.codex], [false, { enabled: true, dataSharing: false }]);
  assert.match(run('policy', 'set', '--project', 'woodland', '--write-tasks', 'off').out, /already has these values/);
  assert.equal(run('policy', 'set', '--project', 'woodland', '--write-tasks', 'yes').err.trim(), t('settings.admin.errors.badSwitch', { name: '--write-tasks' }));
  assert.equal(run('policy', 'set', '--project', 'woodland').err.trim(), t('settings.admin.errors.nothingToChange'));
  assert.equal(run('policy', 'set', '--project', 'nope', '--write-tasks', 'off').err.trim(), t('settings.admin.errors.unknownProject', { project: 'nope' }));
  const readOnlyOff = json('policy', 'set', '--project', 'airlock', '--read-only-tasks', 'off');
  assert.deepEqual(readOnlyOff.widened, []);
  assert.equal(run('policy', 'set', '--project', 'airlock', '--read-only-tasks', 'on').code, 1, 'turning read-only tasks back on also widens');
});

test('vault set and clear; project update, activate and deactivate', async t2 => {
  const { run, json, config } = await setup(t2);
  assert.equal(run('vault', 'set', '--project', 'woodland', '--path', 'Linked').err.trim(), t('settings.admin.errors.withValue', { value: 'Linked', message: t('settings.errors.vault-symlink') }));
  assert.equal(run('vault', 'set', '--project', 'woodland', '--path', 'Nowhere').code, 1);
  assert.equal(json('vault', 'set', '--project', 'woodland', '--path', 'Notes').vault, 'Notes');
  assert.equal((await config()).projects[0].knowledge.vault, 'Notes');
  assert.match(run('projects', 'check').out, /woodland · active · roots: Projects\/woodland \(ok\) · vault: Notes \(ok\)/);
  assert.equal(json('vault', 'clear', '--project', 'woodland').vault, null);
  assert.equal((await config()).projects[0].knowledge.vault, null);

  assert.equal(run('projects', 'update', '--project', 'woodland', '--label', 'Woodland Lab', '--retention-days', '90', '--graphify', 'off').code, 0);
  const wl = (await config()).projects[0];
  assert.deepEqual([wl.label, wl.memory.retentionDays, wl.knowledge.graphify], ['Woodland Lab', 90, false]);
  assert.match(run('projects', 'deactivate', '--project', 'airlock').out, /Project airlock deactivated\./);
  assert.equal((await config()).projects[1].active, false);
  assert.match(run('projects', 'activate', '--project', 'airlock').out, /Project airlock activated\./);
  assert.equal((await config()).projects[1].active, true);
  assert.equal(run('projects', 'update', '--project', 'woodland').err.trim(), t('settings.admin.errors.nothingToChange'));
});

test('projects check reports an invalid registry and exits with an error', async t2 => {
  const { run, root } = await setup(t2);
  await mkdir(join(root, 'config'), { recursive: true });
  await writeFile(join(root, 'config', 'workspace.json'), JSON.stringify({ schema: 1, projects: [{ id: 'a1', label: 'A', roots: ['x'] }, { id: 'b1', label: 'B', roots: ['x/y'] }] }));
  const r = run('projects', 'check');
  assert.equal(r.code, 1);
  assert.match(r.out, /Configuration: invalid/);
  assert.match(r.out, /nested project roots/);
  assert.equal(run('projects', 'list').code, 1);
  assert.match(run('projects', 'list').err, /is invalid or unreadable/);
  await writeFile(join(root, 'config', 'workspace.json'), '{not json');
  const r2 = run('projects', 'check', '--json');
  assert.equal(r2.code, 1);
  assert.deepEqual(JSON.parse(r2.out).issues, [{ path: '', detail: 'json' }]);
});

test('export and import through files: private files, no overwrite, dry run by default', async t2 => {
  const { run, json, dir, config } = await setup(t2);
  const out = join(dir, 'bundle.json');
  const exported = run('export', '--scopes', 'profiles,project-templates', '--out', out);
  assert.equal(exported.code, 0, exported.err);
  assert.match(exported.out, /Exported profiles, project-templates to .*bundle\.json \(\d+ bytes\)\./);
  assert.equal((await stat(out)).mode & 0o777, 0o600);
  const bundle = JSON.parse(await readFile(out, 'utf8'));
  assert.doesNotMatch(JSON.stringify(bundle), /Projects\/|roots|writeTasks|dataSharing/);
  assert.equal(run('export', '--scopes', 'profiles', '--out', out).err.trim(), t('settings.admin.errors.outExists', { file: out }));
  assert.equal(run('export', '--scopes', 'secrets', '--out', join(dir, 'x.json')).code, 1);
  assert.equal(run('export', '--scopes', 'memory', '--project', 'woodland', '--out', join(dir, 'm.json')).err.trim(), t('settings.admin.errors.confirmMemoryExport', { project: 'woodland' }));

  bundle.agentProfiles.push({ id: 'builder', label: 'Builder', provider: 'claude-code', role: 'implementer', access: 'write', model: null, instructions: '', projects: null });
  bundle.projectTemplates[0].label = 'Renamed Woodland';
  const changed = join(dir, 'changed.json');
  await writeFile(changed, JSON.stringify(bundle));
  const dry = run('import', '--file', changed);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /The bundle is valid\./);
  assert.match(dry.out, /Changes: 1 profile\(s\), preferences off, 1 project template\(s\), 0 memory record\(s\)\./);
  assert.match(dry.out, /Validation only; re-run with --apply to import\./);
  assert.deepEqual(await config(), sampleConfig(), 'a dry run writes nothing');
  const applied = json('import', '--file', changed, '--apply');
  assert.equal(applied.applied, true);
  const c = await config();
  assert.equal(c.agentProfiles.find(p => p.id === 'builder').access, 'read-only');
  assert.equal(c.projects[0].label, 'Renamed Woodland');
  assert.deepEqual(c.projects[0].roots, ['Projects/woodland']);

  const invalid = join(dir, 'invalid.json');
  await writeFile(invalid, JSON.stringify({ format: 'agent-workspace-bundle', version: 7 }));
  const bad = run('import', '--file', invalid);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /The bundle is not valid; nothing was imported\./);
  assert.match(bad.out, /Unsupported bundle version/);
  await writeFile(join(dir, 'garbage.json'), 'not json');
  assert.equal(run('import', '--file', join(dir, 'garbage.json')).code, 1);
  await symlink(changed, join(dir, 'link.json'));
  assert.match(run('import', '--file', join(dir, 'link.json')).err, /not a link/);
});

test('memory export and delete require the project as confirmation', async t2 => {
  const { run, json, root, dir } = await setup(t2);
  const store = createMemoryStore({ dataDir: join(root, 'data') });
  await store.add('woodland', { type: 'decision', title: 'Keep memory local', body: 'Approved records only.', tags: [] });
  await store.propose('woodland', { type: 'issue', title: 'Pending', body: 'p', tags: [] });
  const out = join(dir, 'memory.json');
  assert.equal(run('memory', 'export', '--project', 'woodland', '--out', out).err.trim(), t('settings.admin.errors.confirmMemoryExport', { project: 'woodland' }));
  const exported = json('memory', 'export', '--project', 'woodland', '--confirm', 'woodland', '--out', out);
  assert.equal(exported.memory, 1);
  const bundle = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(bundle.scopes, ['memory']);
  assert.equal(bundle.memory[0].title, 'Keep memory local');

  assert.equal(run('memory', 'delete', '--project', 'woodland').err.trim(), t('settings.admin.errors.confirmMemoryDelete', { project: 'woodland' }));
  assert.equal(run('memory', 'delete', '--project', 'woodland', '--confirm', 'airlock').code, 1);
  const deleted = run('memory', 'delete', '--project', 'woodland', '--confirm', 'woodland');
  assert.equal(deleted.code, 0, deleted.err);
  assert.match(deleted.out, /Deleted the memory of woodland: 1 record\(s\) and 1 proposal\(s\)\. The audit log was kept\./);
  assert.equal(store.records('woodland').length, 0);
  assert.deepEqual(await readdir(join(root, 'data', 'projects', 'woodland', 'memory')), ['audit.jsonl']);
  const audit = store.audit('woodland');
  assert.deepEqual(audit.slice(-2).map(e => [e.op, e.source]), [['export', 'admin'], ['delete-all', 'admin']]);

  // Importing the exported memory into another project.
  const imported = json('import', '--file', out, '--project', 'airlock', '--apply');
  assert.deepEqual(imported.changes, { profiles: 0, preferences: false, projectTemplates: 0, memory: 1 });
  assert.equal(store.records('airlock')[0].source.kind, 'import');
});

test('usage, unknown commands and malformed arguments', async t2 => {
  const { run } = await setup(t2);
  const help = run();
  assert.equal(help.code, 0);
  assert.equal(help.out.trim(), t('settings.admin.usage'));
  assert.equal(run('help').code, 0);
  assert.equal(run('bogus').code, 1);
  assert.equal(run('projects', 'list', 'extra').code, 1);
  const bad = run('projects', 'list', '--unknown-flag');
  assert.equal(bad.code, 1);
  assert.match(bad.err, new RegExp(t('settings.admin.errors.badArguments')));
});

test('static: memory, settings and admin sources take visible text from the dictionary', async () => {
  const files = ['../tools/memory.mjs', '../tools/settings.mjs', '../admin/cli.mjs', '../admin/commands.mjs', '../admin/config.mjs', '../admin/roots.mjs', '../admin/views.mjs',
    '../memory/store.mjs', '../memory/context.mjs', '../memory/handoff.mjs', '../memory/files.mjs', '../memory/search.mjs', '../portability/bundle.mjs', '../portability/transfer.mjs'];
  for (const file of files) {
    const src = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\b(title|description|instructions):\s*['"`]/, file);
    assert.doesNotMatch(src, /console\.(log|error|warn)\(\s*['"`]/, file);
    assert.doesNotMatch(src, /new (WorkspaceError|AdminError)\(\s*'(?![a-z][\w-]*(\.[\w-]+)+')/, `${file}: error keys, not sentences`);
  }
});
