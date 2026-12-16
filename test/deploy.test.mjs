// Deployment architecture (Block B, finding F01 / R01): staging and production
// are independent, verified checkouts; rollback restores the previous approved
// deployment; unrelated connectors are never modified.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveTarget } from '../deploy/environments.mjs';
import { defaultBuild } from '../deploy/release.mjs';
import { promote, remove, rollback, stage, status } from '../deploy/operations.mjs';
import { gitIn, makeWorkspace, unrelated } from './deploy-fixture.mjs';

const opts = w => ({ root: w.root, configPath: w.configPath, source: w.source, node: process.execPath, now: () => '2026-12-12T00:00:00.000Z' });
const exists = p => access(p).then(() => true, () => false);

test('allowlist: only staging/production connectors can be targeted', () => {
  assert.deepEqual(resolveTarget({ env: 'staging' }), { env: 'staging', connector: 'agent-workspace-staging' });
  assert.deepEqual(resolveTarget({ connector: 'agent-workspace' }), { env: 'production', connector: 'agent-workspace' });
  for (const bad of [{ connector: 'agent-workspace-probe' }, { connector: 'existing' }, { env: 'development' }, { env: '__proto__' }, { env: '../x' }, {}, { env: 'staging', connector: 'agent-workspace' }]) {
    assert.throws(() => resolveTarget(bad), /not managed|Unknown environment|Specify|does not own/, JSON.stringify(bad));
  }
});

test('stage builds an isolated checkout, records version and commit, and touches nothing else', async () => {
  const w = await makeWorkspace();
  try {
    const r = await stage({ ...opts(w), commit: w.A });
    assert.equal(r.changed, true);
    const cfg = await w.readConfigFile();
    const dir = join(w.root, 'staging', w.A);
    assert.deepEqual(cfg.mcpServers['agent-workspace-staging'], { command: process.execPath, args: [join(dir, 'server.mjs')] });
    assert.deepEqual(unrelated(cfg), unrelated(w.original), 'unrelated connectors and keys preserved');
    assert.deepEqual(cfg.mcpServers['agent-workspace'], w.legacy, 'production entry untouched by staging');
    assert.equal(await exists(join(dir, '.git')), false, 'releases carry no git metadata (S3-01)');
    assert.equal(await readFile(join(dir, 'server.mjs'), 'utf8'), await gitIn(w.source, 'show', `${w.A}:server.mjs`) + '\n');
    const ledger = JSON.parse(await readFile(join(w.root, 'deployments.json'), 'utf8'));
    const cur = ledger.environments.staging.current;
    assert.equal(cur.commit, w.A);
    assert.equal(cur.version, '1.0.0');
    assert.match(cur.bundleSha256, /^[0-9a-f]{64}$/);
    assert.match(cur.nodeVersion, /^v22\./);
    assert.match(cur.manifestDigest, /^[0-9a-f]{64}$/);
    assert.equal(ledger.releases[`staging/${w.A}`].manifest.digest, cur.manifestDigest);
    assert.equal(ledger.environments.production.current, null);
    const again = await stage({ ...opts(w), commit: w.A });
    assert.equal(again.changed, false, 'idempotent');
    assert.equal(JSON.parse(await readFile(join(w.root, 'deployments.json'), 'utf8')).environments.staging.history.length, 0);
    assert.equal(await exists(join(w.root, '.deploy.lock')), false, 'lock released');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('R01: branch switches, new commits and edits in the development tree do not affect a release', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await gitIn(w.source, 'checkout', '-q', '-b', 'experiment', w.A);
    await writeFile(join(w.source, 'server.mjs'), '// uncommitted experiment\n');
    await w.commitVersion('9.9.9', 'experimental');
    const dir = join(w.root, 'staging', w.A);
    assert.equal(await readFile(join(dir, 'server.mjs'), 'utf8'), "import 'fixture-dep';\nimport 'fixture-dep/extra';\n// fixture server 1.0.0\n");
    await rename(w.source, `${w.source}-moved`);
    const s = await status(opts(w));
    assert.deepEqual(s.staging.problems, [], 'release still verifies without the development repository');
    assert.equal(s.staging.configMatches, true);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('promotion requires the staged commit, an explicit adoption of the legacy entry and an identical bundle', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.B });
    await assert.rejects(promote({ ...opts(w), commit: w.A }), /not the current staging deployment/);
    const before = await readFile(w.configPath, 'utf8');
    await assert.rejects(promote({ ...opts(w), commit: w.B }), /unmanaged agent-workspace entry/);
    assert.equal(await readFile(w.configPath, 'utf8'), before, 'refusal leaves the configuration byte-identical');
    const r = await promote({ ...opts(w), commit: w.B, adoptExisting: true });
    assert.equal(r.changed, true);
    const cfg = await w.readConfigFile();
    assert.deepEqual(cfg.mcpServers['agent-workspace'], { command: process.execPath, args: [join(w.root, 'production', w.B, 'server.mjs')] });
    assert.deepEqual(unrelated(cfg), unrelated(w.original));
    const ledger = JSON.parse(await readFile(join(w.root, 'deployments.json'), 'utf8'));
    assert.deepEqual(ledger.environments.production.history[0], { kind: 'unmanaged', environment: 'production', connector: 'agent-workspace', entry: w.legacy, adoptedAt: '2026-12-12T00:00:00.000Z' });
    assert.notEqual(ledger.environments.production.current.directory, ledger.environments.staging.current.directory, 'production has its own checkout');
    assert.equal(ledger.environments.production.current.bundleSha256, ledger.environments.staging.current.bundleSha256);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('promotion aborts when the production build differs from the staged bundle', async () => {
  const w = await makeWorkspace();
  try {
    const build = async (dir, ctx) => {
      await defaultBuild(dir, ctx);
      await writeFile(join(dir, 'dist', 'monitor.html'), `<html>${ctx.env}</html>`);
    };
    await stage({ ...opts(w), commit: w.A, build });
    await assert.rejects(promote({ ...opts(w), commit: w.A, adoptExisting: true, build }), /differs from the approved staging release/);
    assert.deepEqual((await w.readConfigFile()).mcpServers['agent-workspace'], w.legacy);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('rollback restores the previous approved deployment, including the legacy entry verbatim', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await promote({ ...opts(w), commit: w.A, adoptExisting: true });
    await stage({ ...opts(w), commit: w.B });
    await promote({ ...opts(w), commit: w.B });
    let cfg = await w.readConfigFile();
    assert.deepEqual(cfg.mcpServers['agent-workspace'].args, [join(w.root, 'production', w.B, 'server.mjs')]);
    await rollback({ ...opts(w), env: 'production' });
    cfg = await w.readConfigFile();
    assert.deepEqual(cfg.mcpServers['agent-workspace'].args, [join(w.root, 'production', w.A, 'server.mjs')], 'back to release A');
    const beforeLegacy = await readFile(w.configPath, 'utf8');
    await assert.rejects(rollback({ ...opts(w), env: 'production' }), /unmanaged entry that may point at a mutable checkout/);
    assert.equal(await readFile(w.configPath, 'utf8'), beforeLegacy, 'no implicit rollback to the mutable entry');
    await rollback({ ...opts(w), env: 'production', allowUnmanaged: true });
    cfg = await w.readConfigFile();
    assert.deepEqual(cfg.mcpServers['agent-workspace'], w.legacy, 'legacy entry restored byte-for-byte');
    await assert.rejects(rollback({ ...opts(w), env: 'production' }), /No previous approved deployment/);
    await rollback({ ...opts(w), connector: 'agent-workspace-staging' });
    assert.deepEqual((await w.readConfigFile()).mcpServers['agent-workspace-staging'].args, [join(w.root, 'staging', w.A, 'server.mjs')]);
    assert.deepEqual(unrelated(await w.readConfigFile()), unrelated(w.original));
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('rollback refuses a tampered release and leaves the configuration unchanged', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await stage({ ...opts(w), commit: w.B });
    await writeFile(join(w.root, 'staging', w.A, 'server.mjs'), '// tampered\n');
    const before = await readFile(w.configPath, 'utf8');
    await assert.rejects(rollback({ ...opts(w), env: 'staging' }), /failed verification: source-modified/);
    assert.equal(await readFile(w.configPath, 'utf8'), before);
    await writeFile(join(w.root, 'staging', w.B, 'dist', 'monitor.html'), '<html>tampered</html>');
    assert.deepEqual((await status(opts(w))).staging.problems, ['bundle-changed']);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('remove deletes only the environment entry and rollback re-installs it', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    const installed = (await w.readConfigFile()).mcpServers['agent-workspace-staging'];
    await remove({ ...opts(w), env: 'staging' });
    let cfg = await w.readConfigFile();
    assert.equal(cfg.mcpServers['agent-workspace-staging'], undefined);
    assert.deepEqual(unrelated(cfg), unrelated(w.original));
    assert.deepEqual(cfg.mcpServers['agent-workspace'], w.legacy);
    await assert.rejects(remove({ ...opts(w), env: 'staging' }), /No deployment is recorded/);
    await rollback({ ...opts(w), env: 'staging' });
    cfg = await w.readConfigFile();
    assert.deepEqual(cfg.mcpServers['agent-workspace-staging'], installed);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('manual edits to a managed entry are detected as drift and block every change', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await stage({ ...opts(w), commit: w.B });
    const cfg = await w.readConfigFile();
    cfg.mcpServers['agent-workspace-staging'].args = ['/somewhere/else/server.mjs'];
    await writeFile(w.configPath, JSON.stringify(cfg));
    const before = await readFile(w.configPath, 'utf8');
    await assert.rejects(stage({ ...opts(w), commit: w.A }), /no longer matches the deployment ledger/);
    await assert.rejects(remove({ ...opts(w), env: 'staging' }), /no longer matches/);
    await assert.rejects(rollback({ ...opts(w), env: 'staging' }), /no longer matches/);
    delete cfg.mcpServers['agent-workspace-staging'];
    await writeFile(w.configPath, JSON.stringify(cfg));
    await assert.rejects(rollback({ ...opts(w), env: 'staging' }), /no longer matches/, 'a deleted managed entry is drift too');
    await writeFile(w.configPath, before);
    assert.equal(await readFile(w.configPath, 'utf8'), before);
    assert.equal((await status(opts(w))).staging.configMatches, false);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('the lock serializes operations and is released after failures', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await writeFile(join(w.root, '.deploy.lock'), '{"pid":1}\n');
    await assert.rejects(stage({ ...opts(w), commit: w.B }), /holds the lock/);
    await rm(join(w.root, '.deploy.lock'));
    await assert.rejects(stage({ ...opts(w), commit: 'does-not-exist' }), /was not found/);
    assert.equal(await exists(join(w.root, '.deploy.lock')), false);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('inputs are validated: commit references and the Node.js 22 requirement', async () => {
  const w = await makeWorkspace();
  try {
    await assert.rejects(stage({ ...opts(w), commit: '--upload-pack=touch /tmp/x' }), /Invalid commit reference/);
    await assert.rejects(stage({ ...opts(w), commit: '' }), /Invalid commit reference/);
    const fakeNode = join(w.base, 'node23');
    await writeFile(fakeNode, '#!/bin/sh\necho v23.7.0\n');
    await chmod(fakeNode, 0o700);
    await assert.rejects(stage({ ...opts(w), commit: w.A, node: fakeNode }), /requires Node\.js 22/);
    assert.equal((await w.readConfigFile()).mcpServers['agent-workspace-staging'], undefined);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('CLI: stage, status and allowlist errors through the command line', async () => {
  const w = await makeWorkspace();
  const cli = async (...args) => {
    const p = spawn(process.execPath, ['deploy/cli.mjs', ...args, '--root', w.root, '--config', w.configPath, '--source', w.source], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => p.kill(), 20000);
    const [code] = await once(p, 'close');
    clearTimeout(timer);
    return { code, out };
  };
  try {
    let r = await cli('stage', '--commit', w.A);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Staged [0-9a-f]{40} as staging\./);
    assert.match(r.out, /Restart Claude Desktop/);
    r = await cli('status', '--json');
    assert.equal(r.code, 0, r.out);
    const s = JSON.parse(r.out);
    assert.equal(s.staging.current.commit, w.A);
    assert.equal(s.production.unmanagedEntryPresent, true);
    r = await cli('remove', '--connector', 'agent-workspace-probe');
    assert.equal(r.code, 1);
    assert.match(r.out, /not managed by this tool/);
    r = await cli('rollback', '--env', 'development');
    assert.equal(r.code, 1);
    assert.match(r.out, /Unknown environment/);
    r = await cli('status', '--unknown-flag');
    assert.equal(r.code, 1);
    assert.match(r.out, /Unrecognized or malformed command-line arguments/);
    assert.doesNotMatch(r.out, /at parseArgs|node:internal/, 'no stack trace');
    r = await cli('bogus');
    assert.equal(r.code, 1);
    assert.match(r.out, /Usage:/);
    assert.deepEqual(unrelated(await w.readConfigFile()), unrelated(w.original));
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('F07: a configuration change during an operation aborts it without writing', async () => {
  const w = await makeWorkspace();
  try {
    const concurrent = async () => {
      const cfg = await w.readConfigFile();
      cfg.mcpServers['added-by-someone-else'] = { command: 'x', args: [] };
      await writeFile(w.configPath, JSON.stringify(cfg, null, 2));
    };
    await assert.rejects(stage({ ...opts(w), commit: w.A, hooks: { beforeCommit: concurrent } }), /configuration changed while this operation was running/);
    const cfg = await w.readConfigFile();
    assert.ok(cfg.mcpServers['added-by-someone-else'], 'the concurrent change is preserved');
    assert.equal(cfg.mcpServers['agent-workspace-staging'], undefined, 'nothing was written');
    const ledger = JSON.parse(await readFile(join(w.root, 'deployments.json'), 'utf8'));
    assert.equal(ledger.environments.staging.current, null, 'no deployment recorded');
    assert.ok(ledger.releases[`staging/${w.A}`], 'the freshly built release is registered as trusted');
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual((await readdir(join(w.base, 'Claude'))).filter(f => f.includes('.aw-')), [], 'no temporary or backup files left');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('F07: the backup is the exact snapshot the change was computed from', async () => {
  const w = await makeWorkspace();
  try {
    const original = '{"theme":"dark","mcpServers":{"agent-workspace-probe":{"command":"old","args":[]}}}';
    await writeFile(w.configPath, original);
    const r = await stage({ ...opts(w), commit: w.A });
    assert.equal(await readFile(r.backup, 'utf8'), original, 'byte-identical backup');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('F07: a failed ledger write restores the configuration, unless someone else changed it', async () => {
  const w = await makeWorkspace();
  try {
    const before = await readFile(w.configPath, 'utf8');
    await assert.rejects(stage({ ...opts(w), commit: w.A, hooks: { writeLedger: async () => { throw new Error('disk full'); } } }), /configuration was restored/);
    assert.equal(await readFile(w.configPath, 'utf8'), before);
    const meanwhile = async () => { await writeFile(w.configPath, '{"mcpServers":{"other":{"command":"y","args":[]}}}'); throw new Error('disk full'); };
    await assert.rejects(stage({ ...opts(w), commit: w.A, hooks: { writeLedger: meanwhile } }), /was not restored/);
    assert.equal(await readFile(w.configPath, 'utf8'), '{"mcpServers":{"other":{"command":"y","args":[]}}}', 'concurrent content not overwritten');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

// ---- Block E: deployment integrity (S2-01 to S2-06) ----

const ledgerOf = async w => JSON.parse(await readFile(join(w.root, 'deployments.json'), 'utf8'));

test('S2-01: re-staging a tampered historical release is rejected and no new hash is approved', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    const trustedHash = (await ledgerOf(w)).releases[`staging/${w.A}`].bundleSha256;
    await stage({ ...opts(w), commit: w.B });
    await writeFile(join(w.root, 'staging', w.A, 'dist', 'monitor.html'), '<html>tampered</html>');
    const before = await readFile(w.configPath, 'utf8');
    await assert.rejects(stage({ ...opts(w), commit: w.A }), /failed verification: bundle-changed/);
    assert.equal(await readFile(w.configPath, 'utf8'), before, 'staging still runs B');
    const ledger = await ledgerOf(w);
    assert.equal(ledger.releases[`staging/${w.A}`].bundleSha256, trustedHash, 'trusted hash unchanged');
    assert.equal(ledger.environments.staging.current.commit, w.B);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S2-01: an existing release directory without trusted metadata is unverified', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    const { cp } = await import('node:fs/promises');
    const otherRoot = join(w.base, 'other-root');
    await cp(join(w.root, 'staging', w.A), join(otherRoot, 'staging', w.A), { recursive: true });
    await assert.rejects(stage({ ...opts(w), root: otherRoot, commit: w.A }), /has no trusted deployment record/);
    assert.equal((await w.readConfigFile()).mcpServers['agent-workspace-staging'].args[0], join(w.root, 'staging', w.A, 'server.mjs'));
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S2-01: repeated staging of an intact release keeps the single trusted record', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await stage({ ...opts(w), commit: w.B });
    const r = await stage({ ...opts(w), commit: w.A });
    assert.equal(r.changed, true);
    const ledger = await ledgerOf(w);
    assert.deepEqual(Object.keys(ledger.releases).sort(), [`staging/${w.A}`, `staging/${w.B}`].sort());
    assert.equal(ledger.environments.staging.current.bundleSha256, ledger.releases[`staging/${w.A}`].bundleSha256);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S2-01: a deleted release is rebuilt only if it reproduces the trusted hash', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await stage({ ...opts(w), commit: w.B });
    await rm(join(w.root, 'staging', w.A), { recursive: true, force: true });
    const drifting = async (dir, ctx) => { await defaultBuild(dir, ctx); await writeFile(join(dir, 'dist', 'monitor.html'), `<html>${Math.random()}</html>`); };
    await assert.rejects(stage({ ...opts(w), commit: w.A, build: drifting }), /differs from the trusted record/);
    assert.equal(await exists(join(w.root, 'staging', w.A)), false, 'rejected rebuild is not kept');
    const r = await stage({ ...opts(w), commit: w.A });
    assert.equal(r.changed, true, 'deterministic rebuild accepted');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S2-01: conflicting ledger records block staging, promotion and rollback', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    const ledger = await ledgerOf(w);
    ledger.releases[`staging/${w.A}`].bundleSha256 = '0'.repeat(64);
    await writeFile(join(w.root, 'deployments.json'), JSON.stringify(ledger));
    await assert.rejects(stage({ ...opts(w), commit: w.A }), /conflicting records/);
    await assert.rejects(promote({ ...opts(w), commit: w.A, adoptExisting: true }), /conflicting records/);
    assert.deepEqual((await status(opts(w))).staging.problems, ['inconsistent-records']);
    assert.deepEqual((await w.readConfigFile()).mcpServers['agent-workspace'], w.legacy);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S2-01: promotion cannot bypass integrity checks of an existing production release', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await promote({ ...opts(w), commit: w.A, adoptExisting: true });
    await stage({ ...opts(w), commit: w.B });
    await promote({ ...opts(w), commit: w.B });
    await rollback({ ...opts(w), env: 'production' });
    await writeFile(join(w.root, 'production', w.B, 'dist', 'monitor.html'), '<html>tampered</html>');
    await assert.rejects(promote({ ...opts(w), commit: w.B }), /failed verification: bundle-changed/);
    assert.equal((await w.readConfigFile()).mcpServers['agent-workspace'].args[0], join(w.root, 'production', w.A, 'server.mjs'));
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S2-02: inherited GIT_DIR and GIT_WORK_TREE cannot redirect verification', async () => {
  const w = await makeWorkspace();
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
  try {
    process.env.GIT_DIR = join(w.source, '.git');
    process.env.GIT_WORK_TREE = w.source;
    process.env.GIT_INDEX_FILE = join(w.source, '.git', 'index');
    await stage({ ...opts(w), commit: w.A });
    const s = await status(opts(w));
    assert.equal(s.staging.current.commit, w.A);
    assert.deepEqual(s.staging.problems, []);
    const { gitEnv } = await import('../deploy/git.mjs');
    assert.deepEqual(Object.keys(gitEnv()).filter(k => k.startsWith('GIT_')).sort(), ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT']);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rm(w.base, { recursive: true, force: true });
  }
});

test('S2-03: a failed first deployment restores the absence of the configuration file', async () => {
  const w = await makeWorkspace();
  try {
    await rm(w.configPath);
    await assert.rejects(stage({ ...opts(w), commit: w.A, hooks: { writeLedger: async () => { throw new Error('disk full'); } } }), /configuration was restored/);
    assert.equal(await exists(w.configPath), false);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S2-04: promotion is refused when the staging connector drifted', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    const cfg = await w.readConfigFile();
    for (const mutate of [c => { delete c.mcpServers['agent-workspace-staging']; }, c => { c.mcpServers['agent-workspace-staging'].args = ['/elsewhere/server.mjs']; }]) {
      const copy = structuredClone(cfg);
      mutate(copy);
      await writeFile(w.configPath, JSON.stringify(copy));
      await assert.rejects(promote({ ...opts(w), commit: w.A, adoptExisting: true }), /agent-workspace-staging entry no longer matches/);
      assert.deepEqual((await w.readConfigFile()).mcpServers['agent-workspace'], w.legacy);
    }
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S2-05: relative paths are normalized; bare Node names and overlapping roots are rejected', async () => {
  const w = await makeWorkspace();
  const cwd = process.cwd();
  try {
    process.chdir(w.base);
    await stage({ root: 'deployments', configPath: join('Claude', 'claude_desktop_config.json'), source: 'dev repo', node: process.execPath, commit: w.A });
    const entry = (await w.readConfigFile()).mcpServers['agent-workspace-staging'];
    const { realpathSync } = await import('node:fs');
    assert.equal(entry.args[0], join(realpathSync(w.root), 'staging', w.A, 'server.mjs'));
    assert.ok(entry.args[0].startsWith('/') && entry.command.startsWith('/'));
    const ledger = await ledgerOf(w);
    assert.ok(ledger.environments.staging.current.directory.startsWith('/'));
    await assert.rejects(stage({ ...opts(w), node: 'node', commit: w.B }), /must be given as a path/);
    await assert.rejects(stage({ ...opts(w), root: join(w.source, 'deployments'), commit: w.B }), /must not contain each other/);
  } finally { process.chdir(cwd); await rm(w.base, { recursive: true, force: true }); }
});

test('S2-06: missing runtime dependencies are detected by status, re-staging and rollback', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await stage({ ...opts(w), commit: w.B });
    await rm(join(w.root, 'staging', w.A, 'node_modules'), { recursive: true, force: true });
    await assert.rejects(rollback({ ...opts(w), env: 'staging' }), /dependencies-missing/);
    await assert.rejects(stage({ ...opts(w), commit: w.A }), /dependencies-missing/);
    await rm(join(w.root, 'staging', w.B, 'node_modules'), { recursive: true, force: true });
    assert.deepEqual((await status(opts(w))).staging.problems.sort(), ['dependencies-invalid', 'dependencies-missing']);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S2-06: a release whose engines range excludes the connector Node is rejected', async () => {
  const w = await makeWorkspace();
  try {
    const C = await w.commitVersion('2.0.0', 'needs node 24', { engines: '>=24.0.0 <25' });
    await assert.rejects(stage({ ...opts(w), commit: C }), /node-incompatible/);
    const D = await w.commitVersion('2.1.0', 'odd engines', { engines: '^22 || ^24' });
    await assert.rejects(stage({ ...opts(w), commit: D }), /engines-unsupported/);
    assert.equal((await w.readConfigFile()).mcpServers['agent-workspace-staging'], undefined);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S2-06: engines comparison', async () => {
  const { satisfiesEngines } = await import('../deploy/release.mjs');
  assert.equal(satisfiesEngines('v22.23.3', '>=22.22.2 <23'), true);
  assert.equal(satisfiesEngines('v22.22.2', '>=22.22.2 <23'), true);
  assert.equal(satisfiesEngines('v22.21.9', '>=22.22.2 <23'), false);
  assert.equal(satisfiesEngines('v23.0.0', '>=22 <23'), false);
  assert.equal(satisfiesEngines('v22.0.0', '>=22 <23'), true);
  assert.equal(satisfiesEngines('v22.0.0', '^22'), null);
  assert.equal(satisfiesEngines('v22.0.0', undefined), true);
});

test('S2-04: staging drift introduced while production builds is caught before the write', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    const build = async (dir, ctx) => {
      await defaultBuild(dir, ctx);
      if (ctx.env === 'production') {
        const cfg = await w.readConfigFile();
        cfg.mcpServers['agent-workspace-staging'].args = ['/elsewhere/server.mjs'];
        await writeFile(w.configPath, JSON.stringify(cfg));
      }
    };
    await assert.rejects(promote({ ...opts(w), commit: w.A, adoptExisting: true, build }), /agent-workspace-staging entry no longer matches/);
    assert.deepEqual((await w.readConfigFile()).mcpServers['agent-workspace'], w.legacy);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

// ---- Release closure: S3-01 to S3-03 ----

const marker = w => join(w.base, 'EXECUTED');

test('S3-01: a recreated .git with skip-worktree and core.fsmonitor neither hides tampering nor runs', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await stage({ ...opts(w), commit: w.B });
    const dir = join(w.root, 'staging', w.A);
    // Reproduce the third-review scenario inside the release directory.
    const hook = join(w.base, 'fsmonitor.sh');
    await writeFile(hook, `#!/bin/sh\necho yes > '${marker(w)}'\nexit 1\n`);
    await chmod(hook, 0o700);
    await gitIn(dir, 'init', '-q');
    await gitIn(dir, 'add', 'server.mjs', 'package.json', 'build.mjs', '.gitignore');
    await gitIn(dir, 'commit', '-q', '-m', 'fake');
    await gitIn(dir, 'update-index', '--skip-worktree', 'server.mjs');
    await gitIn(dir, 'config', 'core.fsmonitor', hook); // last git call of the setup
    await rm(marker(w), { force: true });
    await writeFile(join(dir, 'server.mjs'), '// TAMPERED\n');
    await assert.rejects(rollback({ ...opts(w), env: 'staging' }), /failed verification: .*source-modified/);
    await assert.rejects(rollback({ ...opts(w), env: 'staging' }), /unexpected-file/, 'the planted .git is itself unexpected');
    await assert.rejects(stage({ ...opts(w), commit: w.A }), /source-modified/);
    assert.deepEqual((await status(opts(w))).staging.problems, [], 'the current release is unaffected');
    assert.equal(await exists(marker(w)), false, 'no git command ran inside the release');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S3-01: modified, missing, unexpected and mode-changed files and unsafe links are detected', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    const dir = join(w.root, 'staging', w.A);
    const problems = async () => (await status(opts(w))).staging.problems;
    const { symlink, unlink } = await import('node:fs/promises');
    const pkg = await readFile(join(dir, 'package.json'), 'utf8');
    const server = await readFile(join(dir, 'server.mjs'), 'utf8');
    const cases = [
      ['source-modified', () => writeFile(join(dir, 'package.json'), pkg.replace('1.0.0', '1.0.1')), () => writeFile(join(dir, 'package.json'), pkg)],
      ['source-missing', () => rm(join(dir, 'build.mjs')), async () => writeFile(join(dir, 'build.mjs'), await gitIn(w.source, 'show', `${w.A}:build.mjs`) + '\n')],
      ['unexpected-file', async () => { await writeFile(join(dir, 'evil.sh'), '#!/bin/sh\n'); await chmod(join(dir, 'evil.sh'), 0o755); }, () => rm(join(dir, 'evil.sh'))],
      ['unexpected-file', () => writeFile(join(dir, 'dist', 'extra.js'), 'x'), () => rm(join(dir, 'dist', 'extra.js'))],
      ['mode-changed', () => chmod(join(dir, 'server.mjs'), 0o755), () => chmod(join(dir, 'server.mjs'), 0o644)],
      ['unsafe-symlink', async () => { await writeFile(join(w.base, 'outside.mjs'), server); await unlink(join(dir, 'server.mjs')); await symlink(join(w.base, 'outside.mjs'), join(dir, 'server.mjs')); }, async () => { await unlink(join(dir, 'server.mjs')); await writeFile(join(dir, 'server.mjs'), server); }],
      ['unsafe-symlink', () => symlink('/etc/hosts', join(dir, 'link')), () => unlink(join(dir, 'link'))]
    ];
    for (const [code, mutate, restore] of cases) {
      await mutate();
      assert.ok((await problems()).includes(code), `${code} detected`);
      await restore();
      assert.deepEqual(await problems(), [], `restored after ${code}`);
    }
    await writeFile(join(dir, '.DS_Store'), 'finder');
    assert.deepEqual(await problems(), [], '.DS_Store is tolerated');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S3-01: inconsistent or missing manifests are rejected', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    const original = await readFile(join(w.root, 'deployments.json'), 'utf8');
    const variants = [
      [l => { const f = l.releases[`staging/${w.A}`].manifest.files; f['server.mjs'].sha256 = '0'.repeat(64); }, /conflicting records/, 'inconsistent-records'],
      [l => { l.environments.staging.current.manifestDigest = '1'.repeat(64); }, /conflicting records/, 'inconsistent-records'],
      [l => { delete l.releases[`staging/${w.A}`].manifest; }, /no integrity manifest/, 'no-manifest']
    ];
    for (const [mutate, error, code] of variants) {
      const ledger = JSON.parse(original);
      mutate(ledger);
      await writeFile(join(w.root, 'deployments.json'), JSON.stringify(ledger));
      await assert.rejects(stage({ ...opts(w), commit: w.A }), error);
      assert.deepEqual((await status(opts(w))).staging.problems, [code]);
    }
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S3-01: executable git configuration in the source repository or environment is not honored', async () => {
  const w = await makeWorkspace();
  const saved = process.env.GIT_CONFIG_GLOBAL;
  try {
    const hook = join(w.base, 'fsmonitor.sh');
    await writeFile(hook, `#!/bin/sh\necho yes > '${marker(w)}'\nexit 1\n`);
    await chmod(hook, 0o700);
    await gitIn(w.source, 'config', 'core.fsmonitor', hook);
    const globalConfig = join(w.base, 'global.gitconfig');
    await writeFile(globalConfig, `[core]\n\tfsmonitor = ${hook}\n`);
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    await stage({ ...opts(w), commit: w.A });
    assert.equal(await exists(marker(w)), false);
    assert.deepEqual((await status(opts(w))).staging.problems, []);
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved;
    await rm(w.base, { recursive: true, force: true });
  }
});

test('S3-02: a rejected production build leaves no trace and a correct retry succeeds', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await promote({ ...opts(w), commit: w.A, adoptExisting: true });
    await stage({ ...opts(w), commit: w.B });
    const configBefore = await readFile(w.configPath, 'utf8');
    const ledgerBefore = await ledgerOf(w);
    let first = true;
    const flaky = async (dir, ctx) => {
      await defaultBuild(dir, ctx);
      if (ctx.env === 'production' && first) { first = false; await writeFile(join(dir, 'dist', 'monitor.html'), '<html>bad</html>'); }
    };
    await assert.rejects(promote({ ...opts(w), commit: w.B, build: flaky }), /differs from the approved staging release/);
    assert.equal(await readFile(w.configPath, 'utf8'), configBefore, 'production connector unchanged');
    const ledgerAfter = await ledgerOf(w);
    assert.deepEqual(ledgerAfter.environments.production, ledgerBefore.environments.production, 'production current and history preserved');
    assert.equal(ledgerAfter.releases[`production/${w.B}`], undefined, 'rejected build not recorded');
    assert.equal(await exists(join(w.root, 'production', w.B)), false, 'rejected build deleted');
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual((await readdir(join(w.root, 'production'))).filter(n => n.startsWith('.tmp-')), [], 'no temporary build left');
    const r = await promote({ ...opts(w), commit: w.B, build: flaky });
    assert.equal(r.changed, true, 'retry with a correct build succeeds');
    assert.equal((await ledgerOf(w)).environments.production.current.commit, w.B);
    await rollback({ ...opts(w), env: 'production' });
    assert.equal((await ledgerOf(w)).environments.production.current.commit, w.A, 'rollback history intact');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S3-03: a missing transitive package is detected by status and rollback', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    await stage({ ...opts(w), commit: w.B });
    await rm(join(w.root, 'staging', w.A, 'node_modules', 'fixture-sub'), { recursive: true });
    await assert.rejects(rollback({ ...opts(w), env: 'staging' }), /dependencies-invalid/);
    await rm(join(w.root, 'staging', w.B, 'node_modules', 'fixture-sub'), { recursive: true });
    assert.ok((await status(opts(w))).staging.problems.includes('dependencies-invalid'));
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S3-03: missing export and subpath entry files are detected even when package.json remains', async () => {
  const w = await makeWorkspace();
  try {
    await stage({ ...opts(w), commit: w.A });
    const dep = join(w.root, 'staging', w.A, 'node_modules', 'fixture-dep');
    for (const file of ['extra.js', 'index.js']) {
      const text = await readFile(join(dep, file), 'utf8');
      await rm(join(dep, file));
      assert.ok((await status(opts(w))).staging.problems.includes('dependencies-missing'), `${file} detected`);
      await writeFile(join(dep, file), text);
      assert.deepEqual((await status(opts(w))).staging.problems, []);
    }
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S3-03: a fresh build whose module graph cannot load is rejected and not kept', async () => {
  const w = await makeWorkspace();
  try {
    const broken = async (dir, ctx) => {
      await defaultBuild(dir, ctx);
      await writeFile(join(dir, 'node_modules', 'fixture-dep', 'index.js'), "import './not-installed.js';\n");
    };
    await assert.rejects(stage({ ...opts(w), commit: w.A, build: broken }), /failed verification \(startup-failed\)/);
    assert.equal(await exists(join(w.root, 'staging', w.A)), false);
    assert.equal(await exists(join(w.root, 'deployments.json')), false, 'nothing recorded');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S3-03: a dependency-free release in the v0.1.0 layout stages, verifies and rolls back', async () => {
  const w = await makeWorkspace();
  try {
    const L = await w.commitLegacy('0.1.0', 'legacy layout');
    await stage({ ...opts(w), commit: L });
    const dir = join(w.root, 'staging', L);
    assert.equal(await exists(join(dir, 'node_modules')), false);
    assert.deepEqual((await status(opts(w))).staging.problems, []);
    await stage({ ...opts(w), commit: w.B });
    await rollback({ ...opts(w), env: 'staging' });
    assert.equal((await ledgerOf(w)).environments.staging.current.commit, L);
    await mkdir(join(dir, 'node_modules'));
    await writeFile(join(dir, 'node_modules', 'x.js'), 'x');
    assert.ok((await status(opts(w))).staging.problems.includes('unexpected-file'), 'no node_modules expected without dependencies');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S3-05 condition: the scanner finds values JSON rewriting cannot preserve', async () => {
  const { unpreservableValues } = await import('../deploy/config-store.mjs');
  assert.deepEqual(unpreservableValues('{"a":1,"b":[0.5,-2,3e-7,"x"],"c":{"d":true,"e":null,"f":"\\u0041"}}'), []);
  assert.deepEqual(unpreservableValues('{"mcpServers":{"x":{"timeout":9007199254740993}}}'), [{ kind: 'number', path: 'mcpServers.x.timeout' }]);
  assert.deepEqual(unpreservableValues('{"n":[1.0, 1e3, 10]}'), [{ kind: 'number', path: 'n.0' }, { kind: 'number', path: 'n.1' }]);
  assert.deepEqual(unpreservableValues('{"mcpServers":{"a":{},"a":{"command":"x"}}}'), [{ kind: 'duplicate-key', path: 'mcpServers.a' }]);
  assert.deepEqual(unpreservableValues(' { "s" : "a\\"b\\\\" , "k" : [ ] } '), []);
});

test('S3-05 condition: deployment fails closed on unpreservable values and reports paths, not values', async () => {
  const w = await makeWorkspace();
  try {
    for (const text of [
      '{"mcpServers":{"other":{"command":"x","args":[],"env":{"PORT":9007199254740993}}}}',
      '{"mcpServers":{"other":{"command":"x","args":[]},"other":{"command":"y","args":[]}}}'
    ]) {
      await writeFile(w.configPath, text);
      await assert.rejects(stage({ ...opts(w), commit: w.A }), /cannot preserve exactly .* at mcpServers\.other/);
      assert.equal(await readFile(w.configPath, 'utf8'), text, 'nothing written');
      const s = await status(opts(w));
      assert.equal(s.configPreservable, false);
      assert.ok(s.unpreservablePaths[0].startsWith('mcpServers.other'));
      assert(!JSON.stringify(s).includes('9007199254740993'), 'values are never reported');
    }
    await writeFile(w.configPath, JSON.stringify(w.original, null, 2));
    assert.equal((await status(opts(w))).configPreservable, true);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});
