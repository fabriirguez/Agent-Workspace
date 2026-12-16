// Local administration commands (admin/cli.mjs). Never exposed through MCP.
//
// Every command returns { result, lines }: `result` is a plain object (printed
// with --json) and `lines` are dictionary messages. Failures throw AdminError
// with a dictionary message (and optional warning lines printed before it).
//
// Configuration writes go through registry.save(next, revision): the first
// write creates config/workspace.json from the built-in configuration, every
// later write keeps a backup and fails on a concurrent change. Policy changes
// that widen what agents may do require --confirm <project> and print a
// warning. Root and vault paths follow admin/roots.mjs; nothing creates
// project directories.
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { t } from '../i18n/en.mjs';
import { PROJECT_ID } from '../shared/projects.mjs';
import { EXPORT_SCOPES, SettingsUpdateInput } from '../shared/settings-contract.mjs';
import { WorkspaceConfig } from '../shared/workspace-contract.mjs';
import { readSmallFile } from '../events/layout.mjs';
import { readConfigText } from '../workspace/roots.mjs';
import { RegistryError, createRegistry } from '../workspace/registry.mjs';
import { MemoryError, createMemoryStore } from '../memory/store.mjs';
import { TransferError, exportBundle, importBundle } from '../portability/transfer.mjs';
import { ConfigError, applyPanelChange, setPolicy, setVault } from './config.mjs';
import { inspectRelative, rootPresent } from './roots.mjs';

export const CLI_EXPORT_BYTES = 64 * 1024 * 1024;
export const IMPORT_FILE_BYTES = 64 * 1024 * 1024;

export class AdminError extends Error {
  constructor(key, vars, lines = []) {
    super(t(key, vars));
    this.name = 'AdminError';
    this.key = key;
    this.lines = lines;          // dictionary lines printed before the error (warnings)
  }
}

const Change = SettingsUpdateInput.shape.change;
const onOff = value => (value ? t('settings.admin.words.on') : t('settings.admin.words.off'));

/** Translates library errors into AdminErrors with dictionary messages. */
export function adminFailure(e) {
  if (e instanceof AdminError) return e;
  if (e instanceof ConfigError) {
    const message = t(`settings.errors.${e.code}`);
    return e.vars?.value !== undefined ? new AdminError('settings.admin.errors.withValue', { value: e.vars.value, message }) : new AdminError('settings.admin.errors.plain', { message });
  }
  if (e instanceof TransferError) return new AdminError('settings.admin.errors.plain', { message: t(`settings.errors.${e.code}`) });
  if (e instanceof RegistryError) return new AdminError('settings.admin.errors.plain', { message: t(`settings.errors.${e.code === 'conflict' || e.code === 'locked' ? e.code : 'invalid'}`) });
  if (e instanceof MemoryError) return new AdminError('settings.admin.errors.plain', { message: t(`memory.errors.${e.code}`) });
  return new AdminError('settings.admin.errors.unexpected');
}

function requireOption(values, name, flag = `--${name}`) {
  const value = values[name];
  if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) throw new AdminError('settings.admin.errors.missingOption', { name: flag });
  return value;
}

function switchValue(value, flag) {
  if (value === undefined) return undefined;
  if (value === 'on') return true;
  if (value === 'off') return false;
  throw new AdminError('settings.admin.errors.badSwitch', { name: flag });
}

function projectId(values) {
  const id = requireOption(values, 'project');
  if (!PROJECT_ID.test(id)) throw new AdminError('settings.admin.errors.unknownProject', { project: id });
  return id;
}

/** Writes a new private file (0600); never overwrites an existing one. */
function writeNewFile(out, text) {
  const file = resolve(out);
  try {
    writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code === 'EEXIST') throw new AdminError('settings.admin.errors.outExists', { file });
    throw new AdminError('settings.admin.errors.outFailed', { file });
  }
  return file;
}

export function createAdmin({ root, home, appMeta, now = () => new Date() }) {
  const registry = createRegistry({ root, home });
  const store = createMemoryStore({ dataDir: join(root, 'data') });
  const ctx = { home, workspaceRoot: root };

  function config() {
    const state = registry.load();
    if (!state.config) throw new AdminError('settings.admin.errors.registryInvalid', { file: registry.file });
    return state;
  }

  function project(state, id) {
    const p = state.config.projects.find(x => x.id === id);
    if (!p) throw new AdminError('settings.admin.errors.unknownProject', { project: id });
    return p;
  }

  /** Applies fn(config) and saves the result against the revision it was computed from. */
  function save(fn) {
    const state = config();
    try {
      const next = fn(state.config);
      return registry.save(next, state.revision);
    } catch (e) {
      throw adminFailure(e);
    }
  }

  function panelChange(change) {
    const parsed = Change.safeParse(change);
    if (!parsed.success) throw new AdminError('settings.admin.errors.badValues');
    return save(c => applyPanelChange(c, parsed.data, ctx));
  }

  const describeProject = p => ({
    id: p.id,
    label: p.label,
    active: p.active,
    description: p.description,
    roots: p.roots.map(r => ({ root: r, present: rootPresent(home, r) })),
    vault: p.knowledge.vault,
    vaultPresent: p.knowledge.vault ? rootPresent(home, p.knowledge.vault) : null,
    graphify: p.knowledge.graphify,
    policy: { ...p.policy },
    providers: structuredClone(p.providers),
    retentionDays: p.memory.retentionDays
  });

  const projectLine = p => t('settings.admin.messages.projectLine', {
    id: p.id,
    label: p.label,
    state: t(p.active ? 'settings.admin.words.active' : 'settings.admin.words.inactive'),
    roots: p.roots.map(r => `${r.root} (${t(r.present ? 'settings.admin.words.present' : 'settings.admin.words.missing')})`).join(', '),
    write: onOff(p.policy.writeTasks),
    readOnly: onOff(p.policy.readOnlyTasks),
    codex: onOff(p.providers.codex.enabled && p.providers.codex.dataSharing)
  });

  const policyLines = p => [
    t('settings.admin.messages.policyHeader', { id: p.id, label: p.label }),
    t('settings.admin.messages.policyFlag', { name: t('settings.admin.flags.readOnlyTasks'), value: onOff(p.policy.readOnlyTasks) }),
    t('settings.admin.messages.policyFlag', { name: t('settings.admin.flags.writeTasks'), value: onOff(p.policy.writeTasks) }),
    t('settings.admin.messages.policyFlag', { name: t('settings.admin.flags.claudeCode'), value: onOff(p.providers['claude-code'].enabled) }),
    t('settings.admin.messages.policyFlag', { name: t('settings.admin.flags.claudeCodeDataSharing'), value: onOff(p.providers['claude-code'].dataSharing) }),
    t('settings.admin.messages.policyFlag', { name: t('settings.admin.flags.codex'), value: onOff(p.providers.codex.enabled) }),
    t('settings.admin.messages.policyFlag', { name: t('settings.admin.flags.codexDataSharing'), value: onOff(p.providers.codex.dataSharing) }),
    t('settings.admin.messages.limits', p.policy)
  ];

  return {
    registry,
    store,

    'projects list'() {
      const state = config();
      const projects = state.config.projects.map(describeProject);
      return {
        result: { registry: state.source, revision: state.revision, file: registry.file, defaultProject: registry.defaultProject(), projects },
        lines: [t('settings.admin.messages.registry', { source: state.source, file: registry.file, revision: state.revision }), ...projects.map(projectLine),
          ...(projects.length === 0 && state.source !== 'invalid' ? [t('settings.admin.messages.noProjects')] : [])]
      };
    },

    'projects check'() {
      const state = registry.load();
      const result = { registry: state.source, revision: state.revision ?? null, file: registry.file, valid: state.source !== 'invalid', issues: [], projects: [] };
      const lines = [t('settings.admin.messages.registry', { source: state.source, file: registry.file, revision: state.revision ?? t('settings.admin.words.none') })];
      if (!state.config) {
        let text = null;
        try { text = readConfigText(registry.file); } catch { result.issues.push({ path: '', detail: 'unreadable' }); }
        if (text !== null) {
          let json;
          try { json = JSON.parse(text); } catch { result.issues.push({ path: '', detail: 'json' }); }
          if (json !== undefined) {
            const parsed = WorkspaceConfig.safeParse(json);
            for (const issue of parsed.success ? [] : parsed.error.issues.slice(0, 50)) result.issues.push({ path: issue.path.join('.'), detail: issue.message });
          }
        }
        lines.push(t('settings.admin.messages.registryInvalid'));
        for (const issue of result.issues) lines.push(t('settings.admin.messages.issue', { path: issue.path || t('settings.admin.words.topLevel'), detail: issue.detail }));
        return { result, lines, exitCode: 1 };
      }
      for (const p of state.config.projects) {
        const roots = p.roots.map(r => ({ root: r, status: (s => (s.ok ? 'ok' : s.reason))(inspectRelative(home, r)) }));
        const vault = p.knowledge.vault ? { path: p.knowledge.vault, status: (s => (s.ok ? 'ok' : s.reason))(inspectRelative(home, p.knowledge.vault)) } : null;
        result.projects.push({ id: p.id, active: p.active, roots, vault });
        lines.push(t('settings.admin.messages.checkProject', {
          id: p.id,
          state: t(p.active ? 'settings.admin.words.active' : 'settings.admin.words.inactive'),
          roots: roots.map(r => `${r.root} (${t(`settings.admin.status.${r.status}`)})`).join(', '),
          vault: vault ? `${vault.path} (${t(`settings.admin.status.${vault.status}`)})` : t('settings.admin.words.none')
        }));
      }
      lines.push(t('settings.admin.messages.registryValid'));
      return { result, lines };
    },

    'projects add'(values) {
      const id = requireOption(values, 'id');
      if (!PROJECT_ID.test(id)) throw new AdminError('settings.admin.errors.badId', { id });
      const change = {
        kind: 'project-add',
        project: {
          id,
          label: requireOption(values, 'label'),
          roots: requireOption(values, 'root'),
          ...(values.description !== undefined ? { description: values.description } : {}),
          ...(values.inactive ? { active: false } : {})
        }
      };
      const revision = panelChange(change);
      return { result: { project: id, revision }, lines: [t('settings.admin.messages.projectAdded', { id }), t('settings.admin.messages.policyDefaults', { id })] };
    },

    'projects update'(values) {
      const id = projectId(values);
      const edit = { id };
      if (values.label !== undefined) edit.label = values.label;
      if (values.description !== undefined) edit.description = values.description;
      if (values.root !== undefined) edit.roots = values.root;
      if (values.graphify !== undefined) edit.graphify = switchValue(values.graphify, '--graphify');
      if (values['retention-days'] !== undefined) {
        const days = Number(values['retention-days']);
        if (!Number.isInteger(days)) throw new AdminError('settings.admin.errors.badValues');
        edit.retentionDays = days;
      }
      if (Object.keys(edit).length === 1) throw new AdminError('settings.admin.errors.nothingToChange');
      const revision = panelChange({ kind: 'project-update', project: edit });
      return { result: { project: id, revision }, lines: [t('settings.admin.messages.projectUpdated', { id })] };
    },

    'projects activate'(values) {
      const id = projectId(values);
      const revision = panelChange({ kind: 'project-update', project: { id, active: true } });
      return { result: { project: id, active: true, revision }, lines: [t('settings.admin.messages.activated', { id })] };
    },

    'projects deactivate'(values) {
      const id = projectId(values);
      const revision = panelChange({ kind: 'project-update', project: { id, active: false } });
      return { result: { project: id, active: false, revision }, lines: [t('settings.admin.messages.deactivated', { id })] };
    },

    'policy show'(values) {
      const id = projectId(values);
      const p = project(config(), id);
      return { result: { project: id, policy: { ...p.policy }, providers: structuredClone(p.providers) }, lines: policyLines(p) };
    },

    'policy set'(values) {
      const id = projectId(values);
      const flags = {};
      const map = { 'write-tasks': 'writeTasks', 'read-only-tasks': 'readOnlyTasks', codex: 'codex', 'codex-data-sharing': 'codexDataSharing' };
      for (const [option, flag] of Object.entries(map)) {
        const value = switchValue(values[option], `--${option}`);
        if (value !== undefined) flags[flag] = value;
      }
      if (Object.keys(flags).length === 0) throw new AdminError('settings.admin.errors.nothingToChange');
      const state = config();
      const label = project(state, id).label;
      let planned;
      try { planned = setPolicy(state.config, id, flags); } catch (e) { throw adminFailure(e); }
      const warnings = planned.widened.map(flag => t(`settings.admin.warnings.${flag}`, { label }));
      if (planned.widened.length && values.confirm !== id) {
        throw new AdminError('settings.admin.errors.confirmPolicy', { project: id }, warnings);
      }
      if (planned.changed.length === 0) {
        return { result: { project: id, changed: [], widened: [], warnings: [], revision: state.revision }, lines: [t('settings.admin.messages.policyUnchanged', { id })] };
      }
      let revision;
      try { revision = registry.save(planned.config, state.revision); } catch (e) { throw adminFailure(e); }
      return {
        result: { project: id, changed: planned.changed, widened: planned.widened, warnings, revision },
        lines: [...warnings, t('settings.admin.messages.policySet', { id, flags: planned.changed.map(f => t(`settings.admin.flags.${f}`)).join(', ') })]
      };
    },

    'vault set'(values) {
      const id = projectId(values);
      const path = requireOption(values, 'path');
      project(config(), id);
      const revision = save(c => setVault(c, id, path, ctx));
      return { result: { project: id, vault: path, revision }, lines: [t('settings.admin.messages.vaultSet', { id, path })] };
    },

    'vault clear'(values) {
      const id = projectId(values);
      project(config(), id);
      const revision = save(c => setVault(c, id, null, ctx));
      return { result: { project: id, vault: null, revision }, lines: [t('settings.admin.messages.vaultCleared', { id })] };
    },

    'profiles list'() {
      const state = config();
      const profiles = state.config.agentProfiles;
      return {
        result: { profiles },
        lines: profiles.length
          ? profiles.map(p => t('settings.admin.messages.profileLine', { id: p.id, label: p.label, provider: p.provider, role: p.role, access: p.access, projects: p.projects ? p.projects.join(', ') || t('settings.admin.words.none') : t('settings.admin.words.all') }))
          : [t('settings.admin.messages.noProfiles')]
      };
    },

    async export(values) {
      const scopes = String(requireOption(values, 'scopes')).split(',').map(s => s.trim()).filter(Boolean);
      if (scopes.length === 0 || scopes.some(s => !EXPORT_SCOPES.includes(s))) throw new AdminError('settings.admin.errors.badScopes', { allowed: EXPORT_SCOPES.join(', ') });
      const out = requireOption(values, 'out');
      if (scopes.includes('memory')) {
        const id = projectId(values);
        if (values.confirm !== id) throw new AdminError('settings.admin.errors.confirmMemoryExport', { project: id });
      }
      let exported;
      try {
        exported = await exportBundle({ registry, store, scopes, project: values.project, appMeta, now: now(), source: 'admin', maxBytes: CLI_EXPORT_BYTES, anyProject: true });
      } catch (e) { throw adminFailure(e); }
      const file = writeNewFile(out, JSON.stringify(exported.bundle, null, 2) + '\n');
      return {
        result: { file, bytes: exported.bytes, scopes: exported.bundle.scopes, memory: exported.bundle.memory?.length ?? null },
        lines: [t('settings.admin.messages.exported', { file, bytes: exported.bytes, scopes: exported.bundle.scopes.join(', ') })]
      };
    },

    async import(values) {
      const file = resolve(requireOption(values, 'file'));
      let bundle;
      try {
        bundle = JSON.parse(readSmallFile(file, IMPORT_FILE_BYTES).toString('utf8'));
      } catch {
        throw new AdminError('settings.admin.errors.importUnreadable', { file });
      }
      const mode = values.apply ? 'apply' : 'validate';
      let report;
      try {
        report = await importBundle({ registry, store, bundle, mode, revision: registry.load().revision ?? undefined, project: values.project, source: 'admin' });
      } catch (e) { throw adminFailure(e); }
      const lines = [t(report.valid ? 'settings.admin.messages.importValid' : 'settings.admin.messages.importInvalid')];
      for (const problem of report.problems) lines.push(t('settings.admin.messages.problem', { problem }));
      lines.push(t('settings.admin.messages.importChanges', { ...report.changes, preferences: onOff(report.changes.preferences) }));
      if (report.valid) lines.push(t(report.applied ? 'settings.admin.messages.importApplied' : 'settings.admin.messages.importDryRun'));
      return { result: report, lines, exitCode: report.valid ? 0 : 1 };
    },

    async 'memory export'(values) {
      const id = projectId(values);
      if (values.confirm !== id) throw new AdminError('settings.admin.errors.confirmMemoryExport', { project: id });
      return this.export({ ...values, scopes: 'memory' });
    },

    async 'memory delete'(values) {
      const id = projectId(values);
      if (values.confirm !== id) throw new AdminError('settings.admin.errors.confirmMemoryDelete', { project: id });
      let counts;
      try { counts = await store.deleteAll(id, { source: 'admin' }); } catch (e) { throw adminFailure(e); }
      return { result: { project: id, ...counts }, lines: [t('settings.admin.messages.memoryDeleted', { id, ...counts })] };
    }
  };
}
