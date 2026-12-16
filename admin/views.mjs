// Read views of the configuration shared by the settings tools and the admin
// CLI. Project cards (model-visible) carry capabilities and counts, never
// paths; the settings view (panel only) carries relative roots.
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { artifactPresence } from '../core.mjs';
import { t } from '../i18n/en.mjs';
import { rootPresent } from './roots.mjs';

const providerUsable = policy => policy.enabled && policy.dataSharing;

async function graphPresent(home, project) {
  if (!project.knowledge.graphify || !rootPresent(home, project.roots[0])) return false;
  let root;
  try { root = realpathSync(join(home, project.roots[0])); } catch { return false; }
  return (await artifactPresence(root, join('graphify-out', 'graph.json'))) === true;
}

/** ProjectCard list (shared/settings-contract.mjs). */
export async function projectCards(registry, { includeInactive = false } = {}) {
  const projects = includeInactive ? registry.allProjects() : registry.projects();
  const cards = [];
  for (const p of projects) {
    cards.push({
      id: p.id,
      label: p.label,
      active: p.active,
      description: p.description,
      roots: p.roots.length,
      rootsPresent: p.roots.filter(r => rootPresent(registry.home, r)).length,
      graphify: await graphPresent(registry.home, p),
      vault: p.knowledge.vault !== null,
      readOnlyTasks: p.policy.readOnlyTasks,
      writeTasks: p.policy.writeTasks,
      providers: { 'claude-code': providerUsable(p.providers['claude-code']), codex: providerUsable(p.providers.codex) }
    });
  }
  return cards;
}

/** SettingsOutput body (without observedAt and app). */
export function settingsView(registry) {
  const state = registry.load();
  const config = state.config;
  return {
    registry: state.source,
    revision: state.revision ?? null,
    projects: config ? config.projects.map(p => ({ ...p, rootsPresent: p.roots.map(r => rootPresent(registry.home, r)) })) : [],
    agentProfiles: config ? config.agentProfiles : [],
    preferences: config ? config.preferences : null,
    adminCommand: t('settings.adminCommand')
  };
}
