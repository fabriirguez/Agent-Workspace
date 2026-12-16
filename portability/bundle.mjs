// Portable configuration bundles ("agent-workspace-bundle", version 1; see
// shared/settings-contract.mjs). Pure functions: no file system, no registry.
//
// Export (buildBundle) includes only the requested scopes:
//   profiles           agent profiles
//   preferences        theme, refresh settings, default project id
//   project-templates  label, description, Graphify flag, vault write folder,
//                      limits and memory retention; never roots, vault paths,
//                      task policies or provider settings
//   memory             the records of ONE chosen project (active and
//                      archived), without task references
// Bundles never contain secrets, absolute paths, roots or proposals.
//
// Import (planImport) validates strictly: the bundle schema, the consistency
// of the declared scopes, and every memory record against MemoryRecord. It
// returns a plan and a change report; nothing is applied here. Rules:
//   - profiles are added read-only; an existing profile id is never replaced;
//     references to unknown projects are dropped;
//   - preferences are merged; an unknown or inactive default project is ignored;
//   - a template updates the label, description, Graphify flag, vault write
//     folder and memory retention of the existing project with its id; roots,
//     vaults, limits, task policies and providers are never changed, and a
//     template without a local project is skipped (templates carry no roots);
//   - memory is imported into the chosen target project as new records with
//     source "import"; records duplicating an active record are skipped.
// `problems` lists blocking problems (the bundle is invalid) and skipped
// items (prefixed "Skipped:"); `valid` is false only for blocking ones.
import { t } from '../i18n/en.mjs';
import { redactSensitive } from '../shared/redact.mjs';
import { MemoryRecord } from '../shared/memory-contract.mjs';
import { BUNDLE_FORMAT, BUNDLE_VERSION, Bundle, EXPORT_SCOPES } from '../shared/settings-contract.mjs';
import { AgentProfile, ProjectConfig } from '../shared/workspace-contract.mjs';

export const PROBLEMS_MAX = 100;
const VAULT_FOLDER = /^[A-Za-z0-9 _.-]{1,60}$/;

/** Canonical, de-duplicated scope list in contract order. */
export const normalizeScopes = scopes => EXPORT_SCOPES.filter(s => scopes.includes(s));

const date = now => now.toISOString().slice(0, 10);

/** e.g. agent-workspace-profiles_preferences-2026-12-13.json, agent-workspace-memory-woodland-2026-12-13.json */
export function bundleFileName({ scopes, project, now }) {
  const list = normalizeScopes(scopes);
  const suffix = list.includes('memory') && project ? `-${project}` : '';
  return `agent-workspace-${list.join('_')}${suffix}-${date(now)}.json`;
}

/** Portable form of a memory record: the MemoryRecord shape without task references. */
export const portableRecord = record => MemoryRecord.parse({ ...record, source: { kind: record.source.kind, task: null } });

/**
 * Builds a bundle from a configuration. `memory` is the record list of the
 * chosen project (required with the memory scope, ignored otherwise).
 */
export function buildBundle({ config, scopes, memory = null, appMeta, now }) {
  const list = normalizeScopes(scopes);
  const bundle = {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exportedAt: now.toISOString(),
    app: { name: appMeta.name, version: appMeta.version },
    scopes: list,
    // Profile instructions are free text written by the owner: credentials,
    // ids and home paths are masked in shared bundles (best effort).
    agentProfiles: list.includes('profiles') ? config.agentProfiles.map(p => ({ ...p, label: redactSensitive(p.label), instructions: redactSensitive(p.instructions) })) : [],
    preferences: list.includes('preferences') ? { ...config.preferences } : null,
    projectTemplates: list.includes('project-templates')
      ? config.projects.map(p => ({
        id: p.id,
        label: p.label,
        description: p.description,
        knowledge: { graphify: p.knowledge.graphify, vaultWriteFolder: p.knowledge.vaultWriteFolder },
        limits: { maxConcurrent: p.policy.maxConcurrent, timeoutMinutes: p.policy.timeoutMinutes, maxBudgetUsd: p.policy.maxBudgetUsd, maxTurns: p.policy.maxTurns },
        retentionDays: p.memory.retentionDays
      }))
      : [],
    memory: list.includes('memory') ? (memory ?? []).map(portableRecord) : null
  };
  return Bundle.parse(bundle);
}

const safeSegment = s => (typeof s === 'number' ? String(s) : /^[A-Za-z0-9_-]{1,40}$/.test(String(s)) ? String(s) : '?');
const pathOf = path => (path.length ? path.map(safeSegment).join('.') : t('settings.import.root'));

/** Dictionary messages for schema issues; caller-controlled key names are never echoed. */
function schemaProblems(issues) {
  return issues.slice(0, PROBLEMS_MAX).map(issue => t(issue.code === 'unrecognized_keys' ? 'settings.import.unknownField' : 'settings.import.invalidField', { path: pathOf(issue.path) }));
}

const emptyChanges = () => ({ profiles: 0, preferences: false, projectTemplates: 0, memory: 0 });

/**
 * Validates a raw bundle against the local configuration and plans the
 * import. ctx:
 *   config         current WorkspaceConfig (null when the registry is invalid)
 *   target         active project for memory, or null
 *   planMemory(records) -> { added, fits }   duplicate check against the target store
 * Returns { valid, problems, changes, plan }.
 */
export function planImport(raw, { config, target = null, planMemory }) {
  const parsed = Bundle.safeParse(raw);
  if (!parsed.success) {
    let problems;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.format !== BUNDLE_FORMAT) problems = [t('settings.import.format')];
    else if (raw.version !== BUNDLE_VERSION) problems = [t('settings.import.version', { version: BUNDLE_VERSION })];
    else problems = schemaProblems(parsed.error.issues);
    return { valid: false, problems, changes: emptyChanges(), plan: null };
  }
  const bundle = parsed.data;
  const blocking = [];
  const skipped = [];
  if (!config) blocking.push(t('settings.import.registryInvalid'));
  const scopes = new Set(bundle.scopes);
  if (bundle.agentProfiles.length && !scopes.has('profiles')) blocking.push(t('settings.import.scopeMissing', { scope: 'profiles' }));
  if (bundle.preferences && !scopes.has('preferences')) blocking.push(t('settings.import.scopeMissing', { scope: 'preferences' }));
  if (bundle.projectTemplates.length && !scopes.has('project-templates')) blocking.push(t('settings.import.scopeMissing', { scope: 'project-templates' }));
  if (bundle.memory !== null && !scopes.has('memory')) blocking.push(t('settings.import.scopeMissing', { scope: 'memory' }));
  const dupes = list => list.length !== new Set(list).size;
  if (dupes(bundle.agentProfiles.map(p => p.id))) blocking.push(t('settings.import.duplicateIds', { scope: 'profiles' }));
  if (dupes(bundle.projectTemplates.map(p => p.id))) blocking.push(t('settings.import.duplicateIds', { scope: 'project-templates' }));

  const plan = { profiles: [], preferences: null, templates: [], memory: [], target };
  const projects = config?.projects ?? [];
  const known = new Set(projects.map(p => p.id));

  for (const profile of bundle.agentProfiles) {
    if (config?.agentProfiles.some(p => p.id === profile.id)) {
      skipped.push(t('settings.import.profileExists', { id: profile.id }));
      continue;
    }
    plan.profiles.push(AgentProfile.parse({ ...profile, access: 'read-only', projects: profile.projects ? profile.projects.filter(id => known.has(id)) : null }));
  }
  if (config && config.agentProfiles.length + plan.profiles.length > 64) blocking.push(t('settings.import.tooManyProfiles'));

  if (bundle.preferences && config) {
    const prefs = { ...bundle.preferences };
    if (prefs.defaultProject === null) delete prefs.defaultProject;   // the exporting workspace had none
    if (prefs.defaultProject !== undefined && !projects.some(p => p.id === prefs.defaultProject && p.active)) {
      delete prefs.defaultProject;
      skipped.push(t('settings.import.defaultProject'));
    }
    const merged = { ...config.preferences, ...prefs };
    if (JSON.stringify(merged) !== JSON.stringify(config.preferences)) plan.preferences = prefs;
  }

  for (const template of bundle.projectTemplates) {
    if (!Number.isInteger(template.retentionDays) || template.retentionDays < 1 || template.retentionDays > 3650 || !VAULT_FOLDER.test(template.knowledge.vaultWriteFolder) || /[<>]/.test(template.label)) {
      blocking.push(t('settings.import.templateInvalid', { id: template.id }));
      continue;
    }
    if (!known.has(template.id)) {
      skipped.push(t('settings.import.templateNoProject', { id: template.id }));
      continue;
    }
    const local = projects.find(p => p.id === template.id);
    const same = local.label === template.label && local.description === template.description && local.knowledge.graphify === template.knowledge.graphify &&
      local.knowledge.vaultWriteFolder === template.knowledge.vaultWriteFolder && local.memory.retentionDays === template.retentionDays;
    if (!same) plan.templates.push(template);
  }

  if (bundle.memory !== null) {
    if (!target) blocking.push(t('settings.import.memoryTarget'));
    const records = [];
    bundle.memory.forEach((item, i) => {
      const record = MemoryRecord.safeParse(item);
      if (record.success) records.push(record.data);
      else if (blocking.length < PROBLEMS_MAX) blocking.push(t('settings.import.memoryRecord', { index: i }));
    });
    if (target && records.length === bundle.memory.length && planMemory) {
      const check = planMemory(records);
      if (!check.fits) blocking.push(t('settings.import.memoryFull'));
      plan.memoryAdded = check.added;
      if (check.added < records.length) skipped.push(t('settings.import.memoryDuplicates', { count: records.length - check.added }));
    }
    plan.memory = records;
  }

  const problems = [...blocking, ...skipped].slice(0, PROBLEMS_MAX);
  const valid = blocking.length === 0;
  return {
    valid,
    problems,
    changes: valid
      ? { profiles: plan.profiles.length, preferences: plan.preferences !== null, projectTemplates: plan.templates.length, memory: plan.memoryAdded ?? 0 }
      : emptyChanges(),
    plan: valid ? plan : null
  };
}

/** Applies the configuration part of a valid plan. Returns the next configuration, or null when nothing changes. */
export function applyPlanToConfig(config, plan) {
  if (!plan.profiles.length && !plan.preferences && !plan.templates.length) return null;
  const next = structuredClone(config);
  next.agentProfiles.push(...plan.profiles);
  if (plan.preferences) next.preferences = { ...next.preferences, ...plan.preferences };
  for (const template of plan.templates) {
    const project = next.projects.find(p => p.id === template.id);
    project.label = template.label;
    project.description = template.description;
    project.knowledge.graphify = template.knowledge.graphify;
    project.knowledge.vaultWriteFolder = template.knowledge.vaultWriteFolder;
    project.memory.retentionDays = template.retentionDays;
    ProjectConfig.parse(project);
  }
  return next;
}
