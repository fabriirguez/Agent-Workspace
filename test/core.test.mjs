import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { appInfo, collect, snapshot, validateProject } from '../core.mjs';
import { fixture, home } from './helpers.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('project isolation: only sessions under the exact project root are returned', () => {
  const r = snapshot(fixture, 'woodland', home);
  assert.equal(r.sessions.length, 2);
  assert.deepEqual(r.sessions[0], { label: 'Open session 1', kind: 'interactive', status: 'idle' });
  assert.deepEqual(r.sessions[1], { label: 'Open session 2', kind: 'unknown', status: 'unknown' });
  assert.equal(snapshot(fixture, 'airlock', home).sessions.length, 1);
  assert.equal(snapshot(fixture, 'smithy', home).sessions.length, 1);
});

test('the "busy" status reported by current Claude Code CLIs is kept', () => {
  const r = snapshot([{ cwd: `${home}/Projects/woodland`, status: 'busy', kind: 'interactive' }], 'woodland', home);
  assert.equal(r.sessions[0].status, 'busy');
});

test('private fields, paths and unknown values never reach the output', () => {
  const text = JSON.stringify(snapshot(fixture, 'woodland', home));
  assert(!text.includes('PRIVATE'));
  assert(!text.includes(home));
  assert(!text.includes('arbitrary'));
  assert(!text.includes('pid'));
});

test('empty project state', () => {
  const r = snapshot([], 'smithy', home);
  assert.deepEqual(r.sessions, []);
  assert.equal(r.projectLabel, 'Smithy');
});

test('invalid project identifiers are rejected with an English message', () => {
  for (const bad of ['../../x', '', 'constructor', '__proto__', 'Woodland', 42, null, undefined, {}, ['woodland']]) {
    assert.throws(() => validateProject(bad), /Project not allowed\./);
  }
  assert.throws(() => snapshot({}, 'woodland', home), /Unrecognized session list format\./);
  assert.throws(() => snapshot('[]', 'woodland', home), /Unrecognized session list format\./);
});

test('review finding 1: a project root replaced by a link to another project yields no roots for either', async () => {
  const { mkdtemp, mkdir, writeFile, rm, symlink, realpath } = await import('node:fs/promises');
  const { createRegistry } = await import('../workspace/registry.mjs');
  const { projectForCwd } = await import('../events/layout.mjs');
  const { loadRoots } = await import('../workspace/roots.mjs');
  const fakeHome = await realpath(await mkdtemp(join(tmpdir(), 'aw-links-')));
  const root = join(fakeHome, '.agent-workspace');
  try {
    await mkdir(join(fakeHome, 'Projects', 'A'), { recursive: true });
    await mkdir(join(fakeHome, 'Projects', 'B', 'src'), { recursive: true });
    await mkdir(join(root, 'config'), { recursive: true });
    const config = { schema: 1, projects: [{ id: 'aa', label: 'A', roots: ['Projects/A'] }, { id: 'bb', label: 'B', roots: ['Projects/B'] }], preferences: { defaultProject: 'aa' } };
    await writeFile(join(root, 'config', 'workspace.json'), JSON.stringify(config));
    const registry = createRegistry({ root, home: fakeHome });
    assert.deepEqual(registry.absoluteRoots('aa'), [join(fakeHome, 'Projects', 'A')]);
    assert.deepEqual(registry.absoluteRoots('bb'), [join(fakeHome, 'Projects', 'B')]);
    const roots = loadRoots(join(root, 'config', 'workspace.json'));
    assert.equal(projectForCwd(join(fakeHome, 'Projects', 'B', 'src'), fakeHome, roots), 'bb');
    // Root A becomes a link to B.
    await rm(join(fakeHome, 'Projects', 'A'), { recursive: true });
    await symlink(join(fakeHome, 'Projects', 'B'), join(fakeHome, 'Projects', 'A'));
    assert.deepEqual(registry.absoluteRoots('aa'), [], 'a linked root is never used');
    assert.deepEqual(registry.absoluteRoots('bb'), [], 'a directory claimed by two projects belongs to none');
    assert.equal(projectForCwd(join(fakeHome, 'Projects', 'B', 'src'), fakeHome, roots), 'bb', 'the link itself is ignored by the collector');
    const rows = [{ cwd: join(fakeHome, 'Projects', 'B', 'src'), status: 'idle', kind: 'interactive' }];
    assert.equal(snapshot(rows, 'aa', fakeHome, registry).sessions.length, 0, 'the monitor does not count B sessions for A');
    // Two real roots claiming the same directory through nesting: events are dropped.
    await rm(join(fakeHome, 'Projects', 'A'));
    await mkdir(join(fakeHome, 'Projects', 'B', 'inner'), { recursive: true });
    const nested = new Map([['aa', ['Projects/B/inner']], ['bb', ['Projects/B']]]);
    assert.equal(projectForCwd(join(fakeHome, 'Projects', 'B', 'inner'), fakeHome, nested), null);
  } finally { await rm(fakeHome, { recursive: true, force: true }); }
});

test('projects come from the workspace registry; an invalid registry fails closed', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { createRegistry } = await import('../workspace/registry.mjs');
  const root = await mkdtemp(join(tmpdir(), 'aw-registry-'));
  try {
    const registry = createRegistry({ root, home });
    assert.equal(registry.load().source, 'builtin');
    assert.deepEqual([registry.projects(), registry.defaultProject()], [[], null], 'first run: no project is built in');
    assert.throws(() => validateProject('woodland', registry), /No project is registered yet/);
    await mkdir(join(root, 'config'), { recursive: true });
    await writeFile(join(root, 'config', 'workspace.json'), JSON.stringify({ schema: 1, projects: [
      { id: 'lumen', label: 'Lumen', roots: ['Projects/Lumen'] },
      { id: 'woodland', label: 'Woodland', roots: ['Projects/woodland'], active: false }
    ], preferences: { defaultProject: 'lumen' } }));
    assert.equal(registry.load().source, 'file');
    assert.deepEqual(registry.projects().map(p => p.id), ['lumen']);
    assert.equal(registry.defaultProject(), 'lumen');
    assert.throws(() => validateProject('woodland', registry), /Project not allowed./, 'inactive projects are refused');
    assert.equal(validateProject('lumen', registry).label, 'Lumen');
    // Saves: optimistic concurrency, many saves in a row, bounded backups.
    const { readdir } = await import('node:fs/promises');
    let revision = registry.load().revision;
    for (let i = 0; i < 14; i++) {
      const next = structuredClone(registry.load().config);
      next.projects[0].description = `edit ${i}`;
      revision = registry.save(next, revision);
    }
    assert.throws(() => registry.save(registry.load().config, 'stale'), e => e.code === 'conflict');
    assert.equal((await readdir(join(root, 'config'))).filter(n => n.includes('.backup-')).length, 10, 'backups are pruned to the newest ten');
    assert.equal(registry.projects()[0].description, 'edit 13');
    await writeFile(join(root, 'config', 'workspace.json'), '{"schema":1,"projects":[{"id":"x","label":"X","roots":["/etc"]}]}');
    assert.equal(registry.load().source, 'invalid');
    assert.deepEqual(registry.projects(), []);
    assert.throws(() => validateProject('lumen', registry), /workspace configuration is invalid/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('collect runs the fixed CLI command without a shell and strips data', async () => {
  const r = await collect('smithy', {
    home,
    runner: async (cmd, args, opts) => {
      assert.equal(cmd, `${home}/.local/bin/claude`);
      assert.deepEqual(args, ['agents', '--json', '--all']);
      assert.equal(opts.shell, undefined);
      assert.equal(opts.cwd, home);
      return { stdout: JSON.stringify(fixture) };
    }
  });
  assert.equal(r.sessions.length, 1);
  assert.deepEqual(r.app, { name: pkg.name, version: pkg.version });
});

test('CLI failures are redacted and translated', async () => {
  await assert.rejects(collect('woodland', { home, runner: async () => { throw new Error('PRIVATE /secret/path'); } }), e => !e.message.includes('PRIVATE') && /Could not query Claude Code/.test(e.message));
  await assert.rejects(collect('woodland', { home, runner: async () => { const e = new Error('x'); e.killed = true; throw e; } }), /time limit/);
  await assert.rejects(collect('woodland', { home, runner: async () => ({ stdout: 'bad' }) }), /valid JSON/);
  await assert.rejects(collect('nope', { home, runner: async () => ({ stdout: '[]' }) }), /Project not allowed/);
});

test('knowledge presence checks are scoped per project and omit file contents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-knowledge-'));
  try {
    await mkdir(join(dir, 'Projects/woodland/graphify-out'), { recursive: true });
    await writeFile(join(dir, 'Projects/woodland/graphify-out/graph.json'), 'SECRET');
    await mkdir(join(dir, 'Smithy/graphify-out'), { recursive: true });
    await writeFile(join(dir, 'Smithy/graphify-out/GRAPH_REPORT.md'), 'SECRET');
    const runner = async () => ({ stdout: '[]' });
    const r = await collect('woodland', { home: dir, runner });
    assert.deepEqual(r.knowledge, { graph: true, report: false, viewer: false });
    assert(!JSON.stringify(r).includes('SECRET'));
    assert(!JSON.stringify(r).includes(dir));
    assert.deepEqual((await collect('smithy', { home: dir, runner })).knowledge, { graph: false, report: true, viewer: false });
    assert.deepEqual((await collect('airlock', { home: dir, runner })).knowledge, { graph: false, report: false, viewer: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('application metadata is explicit and matches package.json', () => {
  assert.equal(appInfo.version, pkg.version);
  assert.equal(appInfo.name, pkg.name);
  assert.equal(appInfo.locale, 'en');
  assert.equal(appInfo.capabilities.readOnly, false, 'v1.0 runs tasks');
  assert.equal(appInfo.capabilities.taskDelegation, true);
  assert.equal(appInfo.capabilities.readOnlyByDefault, true);
  assert.equal(appInfo.capabilities.writeTasksRequireApproval, true);
  assert.equal(appInfo.capabilities.shellExecution, false);
  assert.equal(appInfo.capabilities.transcriptAccess, false);
  assert.equal(appInfo.capabilities.agentHierarchy, true, 'v0.2.0 observes the agent hierarchy (read-only)');
  assert.equal(appInfo.capabilities.shellExecution, false);
  assert.equal(appInfo.capabilities.transcriptAccess, false);
  assert(Object.isFrozen(appInfo) && Object.isFrozen(appInfo.capabilities));
});

test('F08: artifact links that escape the canonical project root are reported as not verified', async () => {
  const { symlink } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'aw-symlink-'));
  try {
    await mkdir(join(dir, 'Projects/Airlock-Lab/graphify-out'), { recursive: true });
    await writeFile(join(dir, 'Projects/Airlock-Lab/graphify-out/graph.json'), 'AIRLOCK');
    await mkdir(join(dir, 'Projects/woodland'), { recursive: true });
    // Directory link into another project.
    await symlink(join(dir, 'Projects/Airlock-Lab/graphify-out'), join(dir, 'Projects/woodland/graphify-out'), 'dir');
    const runner = async () => ({ stdout: '[]' });
    assert.deepEqual((await collect('woodland', { home: dir, runner })).knowledge, { graph: null, report: false, viewer: false });
    // File link outside the project; a link inside the project is fine.
    await rm(join(dir, 'Projects/woodland/graphify-out'));
    await mkdir(join(dir, 'Projects/woodland/graphify-out'));
    await writeFile(join(dir, 'outside.html'), 'OUTSIDE');
    await symlink(join(dir, 'outside.html'), join(dir, 'Projects/woodland/graphify-out/graph.html'));
    await writeFile(join(dir, 'Projects/woodland/real-report.md'), 'INSIDE');
    await symlink(join(dir, 'Projects/woodland/real-report.md'), join(dir, 'Projects/woodland/graphify-out/GRAPH_REPORT.md'));
    const r = await collect('woodland', { home: dir, runner });
    assert.deepEqual(r.knowledge, { graph: false, report: true, viewer: null });
    assert(!JSON.stringify(r).includes(dir));
    // A project root that is itself a link is resolved first and still works.
    await symlink(join(dir, 'Projects/woodland'), join(dir, 'Smithy'), 'dir');
    assert.equal((await collect('smithy', { home: dir, runner })).knowledge.report, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('F17: collect forwards the abort signal to the CLI runner and reports cancellation', async () => {
  const controller = new AbortController();
  let seen;
  const pending = collect('airlock', { home, signal: controller.signal, runner: (cmd, args, opts) => { seen = opts.signal; return new Promise((_, reject) => opts.signal.addEventListener('abort', () => { const e = new Error('The operation was aborted'); e.name = 'AbortError'; reject(e); })); } });
  controller.abort();
  await assert.rejects(pending, /The query was cancelled\./);
  assert.equal(seen, controller.signal);
  let ran = false;
  await assert.rejects(collect('airlock', { home, signal: AbortSignal.abort(), runner: async () => { ran = true; return { stdout: '[]' }; } }), /cancelled/);
  assert.equal(ran, false, 'an already-aborted request never starts the CLI');
});

test('F03: core errors are WorkspaceError instances with dictionary messages', async () => {
  const { WorkspaceError } = await import('../core.mjs');
  await assert.rejects(collect('woodland', { home, runner: async () => { throw new Error('/Users/private'); } }), e => e instanceof WorkspaceError && !e.message.includes('/Users'));
  assert.throws(() => validateProject('x'), WorkspaceError);
});

test('S2-11: a path that changes between resolution and inspection is reported as not verified', async () => {
  const { artifactPresence } = await import('../core.mjs');
  const root = '/project';
  const file = { isFile: () => true };
  let calls = 0;
  const swapped = { realpath: async () => (++calls === 1 ? '/project/graphify-out/graph.json' : '/elsewhere/graph.json'), lstat: async () => file };
  assert.equal(await artifactPresence(root, 'graphify-out/graph.json', swapped), null);
  const stable = { realpath: async () => '/project/graphify-out/graph.json', lstat: async () => file };
  assert.equal(await artifactPresence(root, 'graphify-out/graph.json', stable), true);
  const linkAppeared = { realpath: async () => '/project/graphify-out/graph.json', lstat: async () => ({ isFile: () => false }) };
  assert.equal(await artifactPresence(root, 'graphify-out/graph.json', linkAppeared), false, 'lstat never follows a final-component link');
  const vanished = { realpath: async p => { if (++calls > 10) { const e = new Error('gone'); e.code = 'ENOENT'; throw e; } return '/project/graphify-out/graph.json'; }, lstat: async () => { const e = new Error('gone'); e.code = 'ENOENT'; throw e; } };
  assert.equal(await artifactPresence(root, 'graphify-out/graph.json', vanished), null);
});

test('review findings 7-9: registry size bound, stale-lock recovery, linked data and config directories', async () => {
  const { mkdtemp, mkdir, writeFile, rm, symlink } = await import('node:fs/promises');
  const { createRegistry, RegistryError } = await import('../workspace/registry.mjs');
  const { createTaskStore } = await import('../tasks/store.mjs');
  const { createMemoryStore } = await import('../memory/store.mjs');
  const root = await mkdtemp(join(tmpdir(), 'aw-reg2-'));
  try {
    const registry = createRegistry({ root, home });
    const base = registry.load().config;
    // 7: a configuration larger than the reader accepts is never written.
    const big = structuredClone(base);
    big.agentProfiles = Array.from({ length: 64 }, (_, i) => ({ id: `p${i}x`, label: `P${i}`, provider: 'claude-code', role: 'analyst', access: 'read-only', model: null, instructions: '漢'.repeat(4000), projects: null }));
    assert.throws(() => registry.save(big, 'builtin'), e => e instanceof RegistryError && e.code === 'too-large');
    assert.equal(registry.load().source, 'builtin', 'nothing was written');
    // 8: a lock left by a dead process is recovered.
    await mkdir(join(root, 'config'), { recursive: true });
    await writeFile(join(root, 'config', '.workspace.lock'), JSON.stringify({ pid: 999_999, at: new Date().toISOString() }));
    const revision = registry.save(base, 'builtin');
    assert.equal(typeof revision, 'string');
    // A lock held by a live process is respected.
    await writeFile(join(root, 'config', '.workspace.lock'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    assert.throws(() => registry.save(base, revision), e => e.code === 'locked');
    // A fresh unreadable (for example still empty) lock is respected; an old one is recovered.
    await writeFile(join(root, 'config', '.workspace.lock'), '');
    assert.throws(() => registry.save(base, revision), e => e.code === 'locked');
    const { utimes } = await import('node:fs/promises');
    await utimes(join(root, 'config', '.workspace.lock'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const after = registry.save(base, revision);
    assert.equal(typeof after, 'string');
    await writeFile(join(root, 'config', '.workspace.lock'), JSON.stringify({ pid: process.pid }));
    await rm(join(root, 'config', '.workspace.lock'));
    // 9: linked config and data directories are refused.
    const elsewhere = await mkdtemp(join(tmpdir(), 'aw-elsewhere-'));
    await rm(join(root, 'config'), { recursive: true });
    await mkdir(join(elsewhere, 'config'));
    await symlink(join(elsewhere, 'config'), join(root, 'config'));
    assert.equal(createRegistry({ root, home }).load().source, 'invalid');
    assert.throws(() => createRegistry({ root, home }).save(base, 'builtin'), e => e.code === 'unsafe');
    await mkdir(join(elsewhere, 'data'));
    await symlink(join(elsewhere, 'data'), join(root, 'data'));
    assert.throws(() => createTaskStore({ dataDir: join(root, 'data') }).list('woodland'), /not a plain directory|unsafe|Unsafe/i);
    await assert.rejects(createMemoryStore({ dataDir: join(root, 'data') }).propose('woodland', { type: 'issue', title: 'x', body: 'y', tags: [] }, { source: 'model' }), e => e.code === 'unsafe');
    await rm(elsewhere, { recursive: true, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});
