#!/usr/bin/env node
// Command-line entry for the deployment tool. See docs/DEPLOYMENT.md.
import { parseArgs } from 'node:util';
import { t } from '../i18n/en.mjs';
import { DeployError } from './errors.mjs';
import { createSessionSettings, installUserHooks, removeUserHooks, rollbackUserHooks, userHooksStatus } from './hooks.mjs';
import { promote, remove, rollback, stage, status } from './operations.mjs';

let values, positionals;
try {
  ({ values, positionals } = parseArgs({
    allowPositionals: true,
    strict: true,
    options: {
      commit: { type: 'string' },
      env: { type: 'string' },
      connector: { type: 'string' },
      root: { type: 'string' },
      config: { type: 'string' },
      source: { type: 'string' },
      node: { type: 'string' },
      'adopt-existing': { type: 'boolean', default: false },
      'allow-unmanaged': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      out: { type: 'string' },
      data: { type: 'string' },
      'user-settings': { type: 'string' },
      'approve-user-hooks': { type: 'boolean', default: false }
    }
  }));
} catch {
  console.error(t('deploy.errors.badArguments'));
  console.error(t('deploy.usage'));
  process.exit(1);
}

const common = { root: values.root, configPath: values.config, source: values.source, node: values.node };
const command = positionals[0];

function needs(name) {
  if (!values[name]) throw new DeployError('deploy.errors.missingOption', { name: `--${name}` });
  return values[name];
}

function report(result, doneKey) {
  if (!result.changed) { console.log(t('deploy.messages.unchanged')); return; }
  const d = result.deployment;
  console.log(t(doneKey, { env: d?.environment ?? result.previous?.environment ?? '', commit: d ? (d.kind === 'release' ? d.commit : t('deploy.status.unmanaged')) : '' }));
  if (d?.kind === 'unmanaged') console.log(t('deploy.messages.restoredUnmanaged'));
  if (result.backup) console.log(t('deploy.messages.backup', { file: result.backup }));
  if (d?.kind === 'release' && d.node.includes('/Cellar/')) console.log(t('deploy.messages.cellarWarning', { node: d.node }));
  console.log(t('deploy.messages.restart'));
}

// Hook commands. The settings file is always explicit (no default path), and
// writing a user-level hook requires --approve-user-hooks.
const hookOptions = () => ({ root: values.root, node: values.node, dataDir: values.data, settingsPath: needs('user-settings') });

function approved() {
  if (!values['approve-user-hooks']) throw new DeployError('deploy.hooks.errors.approvalRequired');
  return true;
}

function cellarWarning(node) {
  if (node.includes('/Cellar/')) console.log(t('deploy.messages.cellarWarning', { node }));
}

function reportHooks(result, doneKey) {
  if (!result.changed) { console.log(t('deploy.hooks.messages.unchanged')); return; }
  const r = result.registration;
  console.log(r
    ? t(doneKey, { file: r.settingsPath, env: r.environment, commit: r.commit, count: Object.keys(r.groups).length })
    : t(doneKey, { file: result.previous.settingsPath }));
  if (result.backup) console.log(t('deploy.hooks.messages.backup', { file: result.backup }));
  if (r) { console.log(t('deploy.hooks.messages.scope')); cellarWarning(r.node); }
  console.log(t('deploy.hooks.messages.newSessions'));
}

function hooksState(s) {
  if (!s.settingsReadable) return t('deploy.hooks.status.unreadable');
  if (s.hooksMatch === true) return t('deploy.status.ok');
  if (s.hooksMatch === false) return t('deploy.status.drift');
  return s.unrecordedGroups ? t('deploy.hooks.status.unrecorded', { count: s.unrecordedGroups }) : t('deploy.hooks.status.notRegistered');
}

try {
  switch (command) {
    case 'stage':
      report(await stage({ ...common, commit: needs('commit'), adoptExisting: values['adopt-existing'] }), 'deploy.messages.staged');
      break;
    case 'promote':
      report(await promote({ ...common, commit: needs('commit'), adoptExisting: values['adopt-existing'] }), 'deploy.messages.promoted');
      break;
    case 'rollback':
      report(await rollback({ ...common, env: values.env, connector: values.connector, allowUnmanaged: values['allow-unmanaged'] }), 'deploy.messages.rolledBack');
      break;
    case 'remove':
      report(await remove({ ...common, env: values.env, connector: values.connector }), 'deploy.messages.removed');
      break;
    case 'status': {
      const s = await status(common);
      if (values.json) { console.log(JSON.stringify(s, null, 2)); break; }
      console.log(s.configPreservable ? t('deploy.messages.configPreservable') : t('deploy.messages.configNotPreservable', { paths: s.unpreservablePaths.slice(0, 3).join(', ') }));
      for (const env of ['staging', 'production']) {
        const e = s[env];
        const cur = e.current ? (e.current.kind === 'release' ? `${e.current.commit.slice(0, 12)} (v${e.current.version})` : t('deploy.status.unmanaged')) : t('deploy.messages.none');
        console.log(t('deploy.messages.statusLine', {
          env, connector: e.connector, current: cur,
          config: e.configMatches ? t('deploy.status.ok') : (e.unmanagedEntryPresent ? t('deploy.status.unmanagedEntry') : t('deploy.status.drift')),
          checks: e.problems.length ? e.problems.join(', ') : t('deploy.status.ok'),
          rollback: e.rollbackTarget ? (e.rollbackTarget === 'unmanaged' ? t('deploy.status.unmanaged') : e.rollbackTarget.slice(0, 12)) : t('deploy.messages.none')
        }));
      }
      break;
    }
    case 'hooks-session': {
      const s = await createSessionSettings({ root: values.root, node: values.node, dataDir: values.data, env: needs('env'), out: needs('out') });
      console.log(t('deploy.hooks.messages.sessionWritten', { file: s.file, env: s.release.environment, commit: s.release.commit }));
      console.log(t('deploy.hooks.messages.sessionUse', { file: s.file }));
      cellarWarning(s.node);
      break;
    }
    case 'hooks-status': {
      const s = await userHooksStatus({ root: values.root, settingsPath: needs('user-settings') });
      if (values.json) { console.log(JSON.stringify(s, null, 2)); break; }
      const none = t('deploy.messages.none');
      console.log(t('deploy.hooks.messages.statusLine', {
        file: s.settingsPath,
        registration: s.registration ? t('deploy.hooks.status.registration', { env: s.registration.environment, commit: s.registration.commit.slice(0, 12) }) : none,
        hooks: hooksState(s),
        checks: s.problems.length ? s.problems.join(', ') : (s.registration ? t('deploy.status.ok') : none),
        values: s.settingsPreservable ? t('deploy.status.ok') : t('deploy.hooks.status.notPreservable', { paths: s.unpreservablePaths.slice(0, 3).join(', ') }),
        rollback: s.rollbackTarget ?? none
      }));
      if (s.recordedSettingsPath && s.recordedSettingsPath !== s.settingsPath) console.log(t('deploy.hooks.messages.otherFile', { recorded: s.recordedSettingsPath }));
      break;
    }
    case 'hooks-install':
      reportHooks(await installUserHooks({ ...hookOptions(), env: needs('env'), approved: approved() }), 'deploy.hooks.messages.installed');
      break;
    case 'hooks-remove':
      reportHooks(await removeUserHooks(hookOptions()), 'deploy.hooks.messages.removed');
      break;
    case 'hooks-rollback':
      reportHooks(await rollbackUserHooks({ ...hookOptions(), approved: approved() }), 'deploy.hooks.messages.rolledBack');
      break;
    default:
      console.log(t('deploy.usage'));
      process.exitCode = command ? 1 : 0;
  }
} catch (e) {
  console.error(e instanceof DeployError ? e.message : t('deploy.errors.unexpected'));
  process.exitCode = 1;
}
