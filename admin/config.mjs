// Configuration changes for the panel (workspace_settings_update) and the
// admin CLI. Every function takes the current configuration and returns the
// next one; the caller saves it with registry.save(next, revision).
//
// Panel changes (applyPanelChange) can edit labels, descriptions, roots,
// activation, Graphify, the vault, limits, memory retention, preferences and
// read-only agent profiles. They can never change policy.writeTasks,
// policy.readOnlyTasks or any providers.* field, and never create a
// write-access profile: assertPanelSafe() verifies that on the result as a
// second line of defense behind the strict input schema. Those fields change
// only through setPolicy() (admin CLI).
import { AgentProfile, ProjectConfig, WorkspaceConfig } from '../shared/workspace-contract.mjs';
import { MAX_PROJECTS } from '../shared/projects.mjs';
import { ConfigError, checkProjectRoots, checkVault } from './roots.mjs';

export { ConfigError };

const LIMIT_FIELDS = ['maxConcurrent', 'timeoutMinutes', 'maxBudgetUsd', 'maxTurns'];
export const POLICY_FLAGS = Object.freeze({
  writeTasks: { get: p => p.policy.writeTasks, set: (p, v) => { p.policy.writeTasks = v; } },
  readOnlyTasks: { get: p => p.policy.readOnlyTasks, set: (p, v) => { p.policy.readOnlyTasks = v; } },
  codex: { get: p => p.providers.codex.enabled, set: (p, v) => { p.providers.codex.enabled = v; } },
  codexDataSharing: { get: p => p.providers.codex.dataSharing, set: (p, v) => { p.providers.codex.dataSharing = v; } }
});

const clone = value => structuredClone(value);

function finish(next) {
  const parsed = WorkspaceConfig.safeParse(next);
  if (!parsed.success) throw new ConfigError('invalid');
  return parsed.data;
}

function findProject(config, id) {
  const project = config.projects.find(p => p.id === id);
  if (!project) throw new ConfigError('project-unknown');
  return project;
}

const otherRoots = (config, id) => config.projects.filter(p => p.id !== id).flatMap(p => p.roots);

function applyProjectFields(project, edit, ctx) {
  if (edit.label !== undefined) project.label = edit.label;
  if (edit.description !== undefined) project.description = edit.description;
  if (edit.active !== undefined) project.active = edit.active;
  if (edit.graphify !== undefined) project.knowledge.graphify = edit.graphify;
  if (edit.vault !== undefined) {
    if (edit.vault !== null && edit.vault !== project.knowledge.vault) checkVault(ctx.home, edit.vault);
    project.knowledge.vault = edit.vault;
  }
  for (const field of LIMIT_FIELDS) if (edit.limits?.[field] !== undefined) project.policy[field] = edit.limits[field];
  if (edit.retentionDays !== undefined) project.memory.retentionDays = edit.retentionDays;
}

function checkActiveRemains(config) {
  if (!config.projects.some(p => p.active)) throw new ConfigError('last-active');
}

/**
 * Applies one panel change (SettingsUpdateInput.change) to `config`.
 * ctx: { home, workspaceRoot }.
 */
export function applyPanelChange(config, change, ctx) {
  const next = clone(config);
  switch (change.kind) {
    case 'preferences': {
      const prefs = change.preferences;
      if (prefs.defaultProject !== undefined && !next.projects.some(p => p.id === prefs.defaultProject && p.active)) throw new ConfigError('default-project');
      next.preferences = { ...next.preferences, ...prefs };
      break;
    }
    case 'project-add': {
      const edit = change.project;
      if (next.projects.some(p => p.id === edit.id)) throw new ConfigError('project-exists');
      if (next.projects.length >= MAX_PROJECTS) throw new ConfigError('too-many-projects');
      checkProjectRoots({ ...ctx, roots: edit.roots, others: otherRoots(next, edit.id) });
      const parsed = ProjectConfig.safeParse({ id: edit.id, label: edit.label, roots: edit.roots });
      if (!parsed.success) throw new ConfigError('invalid');
      const project = parsed.data;
      applyProjectFields(project, edit, ctx);
      next.projects.push(project);
      break;
    }
    case 'project-update': {
      const edit = change.project;
      const project = findProject(next, edit.id);
      if (edit.roots !== undefined) {
        checkProjectRoots({ ...ctx, roots: edit.roots, previous: project.roots, others: otherRoots(next, edit.id) });
        project.roots = [...edit.roots];
      }
      applyProjectFields(project, edit, ctx);
      checkActiveRemains(next);
      break;
    }
    case 'profile-upsert': {
      const parsedProfile = AgentProfile.safeParse({ ...change.profile, access: 'read-only' });
      if (!parsedProfile.success) throw new ConfigError('invalid');
      const profile = parsedProfile.data;
      if (profile.projects && profile.projects.some(id => !next.projects.some(p => p.id === id))) throw new ConfigError('project-unknown');
      const index = next.agentProfiles.findIndex(p => p.id === profile.id);
      if (index >= 0) next.agentProfiles[index] = profile;
      else {
        if (next.agentProfiles.length >= 64) throw new ConfigError('too-many-profiles');
        next.agentProfiles.push(profile);
      }
      break;
    }
    case 'profile-remove': {
      const index = next.agentProfiles.findIndex(p => p.id === change.id);
      if (index < 0) throw new ConfigError('profile-unknown');
      next.agentProfiles.splice(index, 1);
      break;
    }
    default:
      throw new ConfigError('invalid');
  }
  const result = finish(next);
  assertPanelSafe(config, result);
  return result;
}

/**
 * Second line of defense: a panel change never alters write or read-only task
 * policies or provider settings of an existing project, never removes a
 * project, gives a new project only the default policy, and never adds or
 * widens a write-access profile.
 */
export function assertPanelSafe(before, after) {
  const defaults = ProjectConfig.parse({ id: 'xx', label: 'x', roots: ['x'] });
  for (const a of after.projects) {
    const b = before.projects.find(p => p.id === a.id) ?? defaults;
    if (a.policy.writeTasks !== b.policy.writeTasks || a.policy.readOnlyTasks !== b.policy.readOnlyTasks || JSON.stringify(a.providers) !== JSON.stringify(b.providers)) {
      throw new ConfigError('sensitive');
    }
  }
  if (before.projects.some(b => !after.projects.some(a => a.id === b.id))) throw new ConfigError('sensitive');
  for (const profile of after.agentProfiles) {
    if (profile.access === 'read-only') continue;
    const previous = before.agentProfiles.find(p => p.id === profile.id);
    if (!previous || JSON.stringify(previous) !== JSON.stringify(profile)) throw new ConfigError('sensitive');
  }
}

/**
 * Admin CLI only: sets policy flags of one project. `flags` maps
 * writeTasks | readOnlyTasks | codex | codexDataSharing to booleans.
 * Returns { config, changed: [flag…], widened: [flag…] }.
 */
export function setPolicy(config, projectId, flags) {
  const next = clone(config);
  const project = findProject(next, projectId);
  const changed = [];
  const widened = [];
  for (const [flag, value] of Object.entries(flags)) {
    const access = POLICY_FLAGS[flag];
    if (!access || typeof value !== 'boolean') throw new ConfigError('invalid');
    const current = access.get(project);
    if (current === value) continue;
    access.set(project, value);
    changed.push(flag);
    if (value) widened.push(flag);
  }
  return { config: finish(next), changed, widened };
}

/** Admin CLI only: sets or clears the vault of a project. */
export function setVault(config, projectId, vault, ctx) {
  const next = clone(config);
  const project = findProject(next, projectId);
  if (vault !== null) checkVault(ctx.home, vault);
  project.knowledge.vault = vault;
  return finish(next);
}
