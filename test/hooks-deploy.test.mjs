// Block F: deployment-managed Claude Code hook configuration. Every test uses
// temporary deployment roots and settings files (deploy-fixture.mjs); nothing
// reads or writes the real home directory, Claude Code settings or Claude
// Desktop configuration. CLI spawns run with HOME set to a temporary directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { stage } from '../deploy/operations.mjs';
import {
  HOOK_EVENTS, HOOK_MARKER, LIFECYCLE_EVENTS, TOOL_EVENTS, createSessionSettings, hookGroups,
  installUserHooks, removeUserHooks, rollbackUserHooks, userHooksStatus, writeSessionSettings
} from '../deploy/hooks.mjs';
import { makeWorkspace } from './deploy-fixture.mjs';

const NOW = '2026-12-13T00:00:00.000Z';
const node = process.execPath;
const exists = p => access(p).then(() => true, () => false);
const readJson = async p => JSON.parse(await readFile(p, 'utf8'));
const deployOpts = w => ({ root: w.root, configPath: w.configPath, source: w.source, node, now: () => NOW });
const hookOpts = (w, extra = {}) => ({ root: w.root, node, settingsPath: w.settingsPath, now: () => NOW, ...extra });
const install = (w, extra = {}) => installUserHooks(hookOpts(w, { env: 'staging', approved: true, ...extra }));

// Settings of the user and of other tools that must survive every operation.
const FOREIGN = Object.freeze({
  model: 'opus',
  permissions: { allow: ['Bash(npm test)'], deny: [] },
  env: { OTHER_TOOL_TOKEN: 'do-not-touch' },
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/guard', timeout: 5 }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }],
    Notification: [{ matcher: '', hooks: [{ type: 'command', command: '/usr/bin/true' }] }]
  },
  statusLine: { type: 'command', command: 'echo status' }
});

/**
 * A deployment workspace (temporary source repository, root and Claude
 * Desktop configuration) with two releases that contain the event collector.
 * C1 is the current staging release; A and B (v0.1.x layout) have none.
 */
async function hooksWorkspace() {
  const w = await makeWorkspace();
  await mkdir(join(w.source, 'events'), { recursive: true });
  await writeFile(join(w.source, 'events', 'collector.mjs'), '// fixture collector 2.0.0\n');
  w.C1 = await w.commitVersion('2.0.0', 'release with collector');
  await writeFile(join(w.source, 'events', 'collector.mjs'), '// fixture collector 2.1.0\n');
  w.C2 = await w.commitVersion('2.1.0', 'second release with collector');
  await stage({ ...deployOpts(w), commit: w.C1 });
  w.settingsPath = join(w.base, 'home', '.claude', 'settings.json');
  w.ledgerPath = join(w.root, 'hooks.json');
  w.ours = commit => hookGroups({ node, collector: join(w.root, 'staging', commit, 'events', 'collector.mjs'), dataDir: join(w.root, 'data'), configFile: join(w.root, 'config', 'workspace.json') });
  w.writeSettings = async value => {
    await mkdir(dirname(w.settingsPath), { recursive: true });
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    await writeFile(w.settingsPath, text);
    return text;
  };
  return w;
}

const markedCount = settings => Object.values(settings.hooks ?? {}).flat()
  .filter(g => g.hooks?.some(h => h.args?.includes(HOOK_MARKER))).length;

test('hookGroups: exec form, asynchronous, bounded, agent-tool matchers, absolute paths only', () => {
  const paths = { node: '/opt/homebrew/opt/node@22/bin/node', collector: '/r/production/abc/events/collector.mjs', dataDir: '/u/.agent-workspace/data' };
  const groups = hookGroups(paths);
  assert.deepEqual(Object.keys(groups), [...LIFECYCLE_EVENTS, ...TOOL_EVENTS]);
  assert.deepEqual(Object.keys(groups), ['SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure', 'Interrupt', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
  const hook = { type: 'command', command: paths.node, args: [paths.collector, '--data', paths.dataDir, '--agent-workspace-hook', '1'], timeout: 10, async: true };
  for (const event of LIFECYCLE_EVENTS) assert.deepEqual(groups[event], [{ hooks: [hook] }], event);
  for (const event of TOOL_EVENTS) assert.deepEqual(groups[event], [{ matcher: 'Agent|Task|SendMessage', hooks: [hook] }], event);
  groups.Stop[0].hooks[0].args.push('mutated');
  assert.deepEqual(groups.SessionStart[0].hooks[0], hook, 'groups do not share hook objects');
  for (const bad of [{ node: 'node' }, { collector: 'events/collector.mjs' }, { dataDir: './data' }, { node: undefined }, { dataDir: '' }]) {
    assert.throws(() => hookGroups({ ...paths, ...bad }), /must be absolute/, JSON.stringify(bad));
  }
});

test('session settings hold only the verified collector hooks, mode 0600, and never overwrite a file', async () => {
  const w = await hooksWorkspace();
  try {
    const out = join(w.base, 'session', 'hooks.json');
    const r = await createSessionSettings({ root: w.root, node, env: 'staging', out });
    assert.equal(r.release.commit, w.C1);
    assert.equal(r.release.collector, join(w.root, 'staging', w.C1, 'events', 'collector.mjs'));
    const written = await readJson(out);
    assert.deepEqual(Object.keys(written), ['hooks'], 'nothing but hooks');
    assert.deepEqual(written.hooks, w.ours(w.C1), 'default data directory is <root>/data');
    assert.equal((await stat(out)).mode & 0o777, 0o600);
    for (const [event, list] of Object.entries(written.hooks)) {
      for (const group of list) {
        assert.equal(group.matcher, TOOL_EVENTS.includes(event) ? 'Agent|Task|SendMessage' : undefined, event);
        for (const h of group.hooks) {
          assert.equal(h.type, 'command');
          assert.equal(h.async, true);
          assert.equal(h.timeout, 10);
          assert.ok(isAbsolute(h.command) && isAbsolute(h.args[0]) && isAbsolute(h.args[2]), 'absolute paths');
          assert.deepEqual(h.args.slice(1), ['--data', join(w.root, 'data'), '--config', join(w.root, 'config', 'workspace.json'), '--agent-workspace-hook', '1']);
        }
      }
    }
    const before = await readFile(out, 'utf8');
    await assert.rejects(createSessionSettings({ root: w.root, node, env: 'staging', out }), /already exists/);
    assert.equal(await readFile(out, 'utf8'), before, 'an existing file is never overwritten');
    const custom = join(w.base, 'custom data');
    const other = join(w.base, 'session', 'other.json');
    await createSessionSettings({ root: w.root, node, env: 'staging', out: other, dataDir: custom });
    assert.equal((await readJson(other)).hooks.Stop[0].hooks[0].args[2], custom);
    assert.deepEqual((await readdir(join(w.base, 'session'))).sort(), ['hooks.json', 'other.json'], 'no temporary files left');
    await assert.rejects(writeSessionSettings({ file: 'relative.json', node, collector: r.release.collector, dataDir: custom }), /must be absolute/);
    assert.equal(await exists(w.settingsPath), false, 'no user settings were created');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('hook configuration is refused without a release, for a release without a collector and for a tampered release', async () => {
  const w = await hooksWorkspace();
  try {
    const out = join(w.base, 'session.json');
    await assert.rejects(createSessionSettings({ root: w.root, node, env: 'production', out }), /No production release is recorded/);
    await assert.rejects(createSessionSettings({ root: join(w.base, 'empty-root'), node, env: 'staging', out }), /No staging release is recorded/);
    await stage({ ...deployOpts(w), commit: w.A }); // v0.1.x layout: no events/collector.mjs
    await assert.rejects(createSessionSettings({ root: w.root, node, env: 'staging', out }), /has no events\/collector\.mjs/);
    await assert.rejects(install(w), /has no events\/collector\.mjs/);
    await stage({ ...deployOpts(w), commit: w.C1 });
    await writeFile(join(w.root, 'staging', w.C1, 'events', 'collector.mjs'), '// tampered\n');
    await assert.rejects(createSessionSettings({ root: w.root, node, env: 'staging', out }), /failed verification: source-modified/);
    await assert.rejects(install(w), /failed verification: source-modified/);
    await assert.rejects(createSessionSettings({ root: w.root, node, env: 'staging', out: join(w.root, 'staging', w.C1, 'hooks.json') }), /inside a release directory/);
    await assert.rejects(createSessionSettings({ root: w.root, node, env: 'staging', out, dataDir: join(w.root, 'production', 'data') }), /inside a release directory/);
    await assert.rejects(createSessionSettings({ root: w.root, node: 'node', env: 'staging', out }), /must be given as a path/);
    await assert.rejects(createSessionSettings({ root: w.root, node, env: 'development', out }), /Unknown environment/);
    assert.equal(await exists(out), false, 'no session file written');
    assert.equal(await exists(w.settingsPath), false, 'no user settings written');
    assert.equal(await exists(w.ledgerPath), false, 'no registration recorded');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('install appends only its own groups and preserves foreign hooks and every other setting', async () => {
  const w = await hooksWorkspace();
  try {
    const original = await w.writeSettings(FOREIGN);
    const r = await install(w);
    assert.equal(r.changed, true);
    const ours = w.ours(w.C1);
    const s = await readJson(w.settingsPath);
    const { hooks, ...rest } = s;
    const { hooks: foreignHooks, ...foreignRest } = FOREIGN;
    assert.deepEqual(rest, foreignRest, 'unrelated settings unchanged');
    assert.deepEqual(Object.keys(s), Object.keys(FOREIGN), 'top-level key order unchanged');
    assert.deepEqual(hooks.PreToolUse, [...foreignHooks.PreToolUse, ...ours.PreToolUse], 'foreign group of the same event kept first');
    assert.deepEqual(hooks.Stop, [...foreignHooks.Stop, ...ours.Stop]);
    assert.deepEqual(hooks.Notification, foreignHooks.Notification, 'event we do not use untouched');
    for (const event of HOOK_EVENTS.filter(e => !foreignHooks[e])) assert.deepEqual(hooks[event], ours[event], event);
    assert.equal(await readFile(r.backup, 'utf8'), original, 'byte-identical backup of the snapshot');
    assert.equal((await stat(w.ledgerPath)).mode & 0o777, 0o600);
    const ledger = await readJson(w.ledgerPath);
    const cur = ledger.current;
    assert.equal(cur.settingsPath, w.settingsPath);
    assert.equal(cur.environment, 'staging');
    assert.equal(cur.commit, w.C1);
    assert.equal(cur.version, '2.0.0');
    assert.equal(cur.installedAt, NOW);
    assert.deepEqual(cur.groups, ours, 'exact groups recorded');
    assert.equal(cur.createdFile, false);
    assert.equal(cur.createdHooksKey, false);
    assert.deepEqual([...cur.createdEvents].sort(), HOOK_EVENTS.filter(e => !['PreToolUse', 'Stop'].includes(e)).sort());
    assert.deepEqual(ledger.history, []);
    assert.equal(await exists(join(w.root, '.deploy.lock')), false, 'lock released');
    const st = await userHooksStatus(hookOpts(w));
    assert.equal(st.hooksMatch, true);
    assert.deepEqual(st.problems, []);
    assert.equal(st.registration.commit, w.C1);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('install is idempotent and removal restores the parsed file exactly', async () => {
  for (const initial of [FOREIGN, { model: 'opus' }, undefined]) {
    const w = await hooksWorkspace();
    try {
      if (initial) await w.writeSettings(initial);
      await install(w);
      const installed = await readFile(w.settingsPath, 'utf8');
      const again = await install(w);
      assert.equal(again.changed, false, 'second install changes nothing');
      assert.equal(await readFile(w.settingsPath, 'utf8'), installed, 'byte-identical');
      assert.equal((await readJson(w.ledgerPath)).history.length, 0);
      const r = await removeUserHooks(hookOpts(w));
      assert.equal(r.changed, true);
      if (initial) assert.deepEqual(await readJson(w.settingsPath), initial, 'parsed file equals the pre-install state');
      else assert.equal(await exists(w.settingsPath), false, 'a file the tool created is deleted again');
      const ledger = await readJson(w.ledgerPath);
      assert.equal(ledger.current, null);
      assert.equal(ledger.history.length, 1, 'removal is recorded for rollback');
      await assert.rejects(removeUserHooks(hookOpts(w)), /No hook registration is recorded/);
    } finally { await rm(w.base, { recursive: true, force: true }); }
  }
});

test('drift: a modified, missing, duplicated or extra marked group blocks upgrade and removal without writing', async () => {
  const w = await hooksWorkspace();
  try {
    await w.writeSettings(FOREIGN);
    await install(w);
    await stage({ ...deployOpts(w), commit: w.C2 });
    const installed = await readFile(w.settingsPath, 'utf8');
    const ledgerBefore = await readFile(w.ledgerPath, 'utf8');
    const filesBefore = (await readdir(dirname(w.settingsPath))).sort();
    const edits = {
      modified: s => { s.hooks.Stop.at(-1).hooks[0].timeout = 60; },
      missing: s => { s.hooks.SessionStart = []; },
      duplicated: s => { s.hooks.PreToolUse.push(structuredClone(s.hooks.PreToolUse.at(-1))); },
      extra: s => { s.hooks.Notification.push({ hooks: [{ type: 'command', command: '/x/node', args: ['/x/collector.mjs', HOOK_MARKER, '1'] }] }); },
      hooksDeleted: s => { delete s.hooks; }
    };
    for (const [name, edit] of Object.entries(edits)) {
      const s = JSON.parse(installed);
      edit(s);
      const text = await w.writeSettings(s);
      await assert.rejects(install(w), /no longer present exactly as installed/, `upgrade: ${name}`);
      await assert.rejects(removeUserHooks(hookOpts(w)), /no longer present exactly as installed/, `remove: ${name}`);
      assert.equal(await readFile(w.settingsPath, 'utf8'), text, `settings untouched: ${name}`);
      assert.equal(await readFile(w.ledgerPath, 'utf8'), ledgerBefore, `ledger untouched: ${name}`);
      assert.equal((await userHooksStatus(hookOpts(w))).hooksMatch, false, `status reports drift: ${name}`);
    }
    assert.deepEqual((await readdir(dirname(w.settingsPath))).sort(), filesBefore, 'no backup or temporary files');
    await w.writeSettings(installed);
    const up = await install(w);
    assert.equal(up.changed, true, 'upgrade proceeds once the recorded groups are intact');
    assert.equal(up.registration.commit, w.C2);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('install refuses Agent Workspace groups that the ledger does not record', async () => {
  const w = await hooksWorkspace();
  try {
    const stray = { hooks: { Stop: [{ hooks: [{ type: 'command', command: '/old/node', args: ['/old/collector.mjs', HOOK_MARKER, '1'] }] }] } };
    const text = await w.writeSettings(stray);
    await assert.rejects(install(w), /already contains 1 Agent Workspace hook group\(s\) that the hooks ledger does not record/);
    assert.equal(await readFile(w.settingsPath, 'utf8'), text);
    assert.equal(await exists(w.ledgerPath), false);
    const st = await userHooksStatus(hookOpts(w));
    assert.equal(st.registration, null);
    assert.equal(st.unrecordedGroups, 1);
    await w.writeSettings({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `/bin/echo ${HOOK_MARKER}` }] }] } });
    await assert.rejects(install(w), /does not record/, 'the marker is recognized in shell form too');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('upgrade replaces only its own groups and rollback restores the previous registration', async () => {
  const w = await hooksWorkspace();
  try {
    await w.writeSettings(FOREIGN);
    await install(w);
    const first = await readFile(w.settingsPath, 'utf8');
    await stage({ ...deployOpts(w), commit: w.C2 });
    const up = await install(w);
    assert.equal(up.previous.commit, w.C1);
    let s = await readJson(w.settingsPath);
    assert.deepEqual(Object.keys(s.hooks), Object.keys(JSON.parse(first).hooks), 'event key order kept');
    assert.equal(markedCount(s), HOOK_EVENTS.length, 'old groups replaced, not duplicated');
    assert.deepEqual(s.hooks.Stop, [...FOREIGN.hooks.Stop, ...w.ours(w.C2).Stop]);
    assert.deepEqual(s.hooks.Notification, FOREIGN.hooks.Notification);
    assert.equal((await readJson(w.ledgerPath)).history.length, 1);

    await assert.rejects(rollbackUserHooks(hookOpts(w)), /--approve-user-hooks/, 'rollback writes a hook, so it needs approval');
    const drifted = JSON.parse(await readFile(w.settingsPath, 'utf8'));
    drifted.hooks.Stop.pop();
    const driftedText = await w.writeSettings(drifted);
    await assert.rejects(rollbackUserHooks(hookOpts(w, { approved: true })), /no longer present exactly as installed/);
    assert.equal(await readFile(w.settingsPath, 'utf8'), driftedText);
    await w.writeSettings(JSON.stringify(s, null, 2));

    const rb = await rollbackUserHooks(hookOpts(w, { approved: true }));
    assert.equal(rb.registration.commit, w.C1);
    assert.deepEqual(await readJson(w.settingsPath), JSON.parse(first), 'previous registration restored exactly');
    let ledger = await readJson(w.ledgerPath);
    assert.equal(ledger.current.commit, w.C1);
    assert.deepEqual(ledger.history, []);
    await assert.rejects(rollbackUserHooks(hookOpts(w, { approved: true })), /No previous hook registration/);

    await removeUserHooks(hookOpts(w));
    assert.deepEqual(await readJson(w.settingsPath), FOREIGN);
    await rollbackUserHooks(hookOpts(w, { approved: true }));
    assert.deepEqual(await readJson(w.settingsPath), JSON.parse(first), 'rollback re-installs a removed registration');
    await removeUserHooks(hookOpts(w));
    assert.deepEqual(await readJson(w.settingsPath), FOREIGN, 'removal after rollback still restores the original');

    await writeFile(join(w.root, 'staging', w.C1, 'events', 'collector.mjs'), '// tampered\n');
    await assert.rejects(rollbackUserHooks(hookOpts(w, { approved: true })), /cannot be restored: source-modified/, 'the restored release is re-verified');
    assert.deepEqual(await readJson(w.settingsPath), FOREIGN, 'nothing written');
    ledger = await readJson(w.ledgerPath);
    assert.equal(ledger.current, null);
    assert.equal(ledger.history.at(-1).commit, w.C1, 'the registration stays available once the release is repaired');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('S3-05 condition: unpreservable values in the settings file fail closed', async () => {
  const w = await hooksWorkspace();
  try {
    for (const [text, path] of [
      ['{"model":"opus","cleanupPeriodDays":30.0}', 'cleanupPeriodDays'],
      ['{"env":{"PORT":9007199254740993}}', 'env.PORT'],
      ['{"hooks":{"Stop":[]},"hooks":{"Stop":[]}}', 'hooks']
    ]) {
      await w.writeSettings(text);
      await assert.rejects(install(w), new RegExp(`cannot preserve exactly .* at ${path.replace('.', '\\.')}`));
      assert.equal(await readFile(w.settingsPath, 'utf8'), text, 'nothing written');
      assert.equal(await exists(w.ledgerPath), false, 'nothing recorded');
      const st = await userHooksStatus(hookOpts(w));
      assert.equal(st.settingsPreservable, false);
      assert.deepEqual(st.unpreservablePaths, [path]);
      assert(!JSON.stringify(st).includes('9007199254740993'), 'values are never reported');
    }
    await w.writeSettings(FOREIGN);
    await install(w);
    const later = (await readFile(w.settingsPath, 'utf8')).replace('"model": "opus"', '"model": "opus", "maxTokens": 1e3');
    await w.writeSettings(later);
    await assert.rejects(removeUserHooks(hookOpts(w)), /cannot preserve exactly .* at maxTokens/);
    assert.equal(await readFile(w.settingsPath, 'utf8'), later);
    assert.ok((await readJson(w.ledgerPath)).current, 'registration still recorded');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('a concurrent change aborts with nothing written; a failed ledger write restores the settings', async () => {
  const w = await hooksWorkspace();
  try {
    const original = await w.writeSettings(FOREIGN);
    const concurrentText = JSON.stringify({ ...FOREIGN, model: 'changed-by-someone-else' });
    const concurrent = async () => { await writeFile(w.settingsPath, concurrentText); };
    await assert.rejects(install(w, { seams: { beforeCommit: concurrent } }), /changed while this operation was running; nothing was written/);
    assert.equal(await readFile(w.settingsPath, 'utf8'), concurrentText, 'the concurrent change is preserved');
    assert.equal(await exists(w.ledgerPath), false, 'nothing recorded');
    assert.deepEqual((await readdir(dirname(w.settingsPath))).filter(f => f.includes('.aw-')), [], 'no temporary or backup files left');

    await w.writeSettings(original);
    const failLedger = async () => { throw new Error('disk full'); };
    await assert.rejects(install(w, { seams: { writeLedger: failLedger } }), /the settings file was restored/);
    assert.equal(await readFile(w.settingsPath, 'utf8'), original);
    assert.equal(await exists(w.ledgerPath), false);
    const meanwhile = async () => { await writeFile(w.settingsPath, concurrentText); throw new Error('disk full'); };
    await assert.rejects(install(w, { seams: { writeLedger: meanwhile } }), /was not restored/);
    assert.equal(await readFile(w.settingsPath, 'utf8'), concurrentText, 'a concurrent change is never overwritten');

    await rm(w.settingsPath);
    await assert.rejects(install(w, { seams: { writeLedger: failLedger } }), /the settings file was restored/);
    assert.equal(await exists(w.settingsPath), false, 'the absence of the file is restored');

    await w.writeSettings(FOREIGN);
    await install(w);
    const installed = await readFile(w.settingsPath, 'utf8');
    await assert.rejects(removeUserHooks(hookOpts(w, { seams: { beforeCommit: concurrent } })), /changed while this operation was running/);
    assert.equal(await readFile(w.settingsPath, 'utf8'), concurrentText);
    await w.writeSettings(installed);
    await assert.rejects(removeUserHooks(hookOpts(w, { seams: { writeLedger: failLedger } })), /the settings file was restored/);
    assert.equal(await readFile(w.settingsPath, 'utf8'), installed);
    assert.ok((await readJson(w.ledgerPath)).current, 'registration still recorded');
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('unexpected shapes, symbolic links, other settings files and an invalid ledger are refused', async () => {
  const w = await hooksWorkspace();
  try {
    for (const text of ['{"hooks":[]}', '{"hooks":{"Stop":{}}}', '{"hooks":null}', '[]', '{"hooks":{"Notification":"x"}}', 'not json']) {
      await w.writeSettings(text);
      await assert.rejects(install(w), /Unexpected structure|Cannot read .* as JSON/, text);
      assert.equal(await readFile(w.settingsPath, 'utf8'), text);
    }
    const real = join(w.base, 'dotfiles', 'settings.json');
    await mkdir(dirname(real), { recursive: true });
    await writeFile(real, '{}');
    await rm(w.settingsPath);
    await symlink(real, w.settingsPath);
    await assert.rejects(install(w), /symbolic link or not a regular file/);
    assert.equal(await readFile(real, 'utf8'), '{}');
    await rm(w.settingsPath);

    await assert.rejects(installUserHooks({ root: w.root, node, env: 'staging', approved: true }), /Missing required option --user-settings/, 'no default settings file');
    await assert.rejects(installUserHooks(hookOpts(w, { env: 'staging' })), /--approve-user-hooks/);
    await assert.rejects(userHooksStatus({ root: w.root }), /Missing required option --user-settings/);
    await assert.rejects(removeUserHooks({ root: w.root }), /Missing required option --user-settings/);

    await w.writeSettings(FOREIGN);
    await install(w);
    const other = join(w.base, 'other', 'settings.json');
    await assert.rejects(install({ ...w, settingsPath: other }), /records a registration for .*settings\.json, not/);
    await assert.rejects(removeUserHooks(hookOpts(w, { settingsPath: other })), /records a registration for/);
    assert.equal(await exists(other), false);
    const st = await userHooksStatus(hookOpts(w, { settingsPath: other }));
    assert.equal(st.recordedSettingsPath, w.settingsPath);
    assert.equal(st.hooksMatch, null);

    const ledger = await readJson(w.ledgerPath);
    ledger.current.groups.Stop[0].hooks[0].command = '/bin/sh';
    await writeFile(w.ledgerPath, JSON.stringify(ledger));
    await assert.rejects(removeUserHooks(hookOpts(w)), /hooks ledger is not valid/, 'a recorded hook must run the recorded collector');
    await writeFile(w.ledgerPath, 'garbage');
    await assert.rejects(install(w), /hooks ledger is not valid/);
  } finally { await rm(w.base, { recursive: true, force: true }); }
});

test('CLI: hook commands require an explicit settings file and approval, and use only the given paths', async () => {
  const w = await hooksWorkspace();
  const home = await mkdtemp(join(tmpdir(), 'aw-home-'));
  const cli = async (...args) => {
    const p = spawn(node, ['deploy/cli.mjs', ...args], { cwd: new URL('..', import.meta.url), env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => p.kill(), 30000);
    const [code] = await once(p, 'close');
    clearTimeout(timer);
    return { code, out };
  };
  const root = ['--root', w.root];
  const settings = ['--user-settings', w.settingsPath];
  try {
    for (const args of [
      ['hooks-install', '--env', 'staging', '--approve-user-hooks', ...root],
      ['hooks-status', ...root],
      ['hooks-remove', ...root],
      ['hooks-rollback', '--approve-user-hooks', ...root]
    ]) {
      const r = await cli(...args);
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.out, /Missing required option --user-settings\./, args.join(' '));
    }
    let r = await cli('hooks-install', '--env', 'staging', ...root, ...settings);
    assert.equal(r.code, 1);
    assert.match(r.out, /Re-run with --approve-user-hooks/);
    r = await cli('hooks-rollback', ...root, ...settings);
    assert.equal(r.code, 1);
    assert.match(r.out, /Re-run with --approve-user-hooks/);
    r = await cli('hooks-install', '--approve-user-hooks', ...root, ...settings);
    assert.equal(r.code, 1);
    assert.match(r.out, /Missing required option --env\./);
    r = await cli('hooks-session', '--env', 'staging', ...root);
    assert.equal(r.code, 1);
    assert.match(r.out, /Missing required option --out\./);
    assert.equal(await exists(w.settingsPath), false, 'refusals write nothing');

    const out = join(w.base, 'session.json');
    r = await cli('hooks-session', '--env', 'staging', '--out', out, ...root);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Wrote session hook settings for the staging release [0-9a-f]{40}/);
    assert.match(r.out, /claude --settings /);
    assert.deepEqual((await readJson(out)).hooks, w.ours(w.C1));
    r = await cli('hooks-session', '--env', 'staging', '--out', join(w.base, 'default-root.json'));
    assert.equal(r.code, 1);
    assert.match(r.out, /No staging release is recorded/, 'the default root resolves under the temporary HOME');

    const original = await w.writeSettings(FOREIGN);
    r = await cli('hooks-install', '--env', 'staging', '--approve-user-hooks', ...root, ...settings);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Registered the Agent Workspace hooks for 10 events from the staging release/);
    assert.match(r.out, /every Claude Code session of this user, including TRAE/);
    assert.match(r.out, /Settings backup: /);
    r = await cli('hooks-install', '--env', 'staging', '--approve-user-hooks', ...root, ...settings);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /already installed; nothing changed/);
    r = await cli('hooks-status', '--json', ...root, ...settings);
    assert.equal(r.code, 0, r.out);
    const st = JSON.parse(r.out);
    assert.equal(st.hooksMatch, true);
    assert.deepEqual(st.problems, []);
    assert.equal(st.registration.commit, w.C1);
    r = await cli('hooks-status', ...root, ...settings);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /registration staging [0-9a-f]{12} · hooks ok · checks ok · values ok · rollback target none/);
    r = await cli('hooks-remove', ...root, ...settings);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Removed the Agent Workspace hooks/);
    assert.deepEqual(await readJson(w.settingsPath), JSON.parse(original));
    r = await cli('hooks-rollback', '--approve-user-hooks', ...root, ...settings);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Restored the previous hook registration \(staging release [0-9a-f]{40}\)/);
    r = await cli('hooks-bogus');
    assert.equal(r.code, 1);
    assert.match(r.out, /hooks-install --env <env> --user-settings <file> --approve-user-hooks/);

    const created = await readdir(home);
    for (const name of ['.claude', '.agent-workspace', 'Library']) assert(!created.includes(name), `nothing written to ${name} under HOME`);
  } finally {
    await rm(w.base, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});
