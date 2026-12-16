// Export and import against the registry and the memory store, shared by the
// app-only tools (workspace_export, workspace_import) and the admin CLI.
import { RegistryError } from '../workspace/registry.mjs';
import { PROJECT_ID } from '../shared/projects.mjs';
import { applyPlanToConfig, buildBundle, bundleFileName, normalizeScopes, planImport } from './bundle.mjs';

export class TransferError extends Error {
  /** code: 'registry-invalid' | 'memory-project' | 'too-large' | 'revision-required' | 'conflict' | 'locked' | 'invalid' */
  constructor(code) {
    super(code);
    this.name = 'TransferError';
    this.code = code;
  }
}

export const PANEL_EXPORT_BYTES = 8 * 1024 * 1024;

const registryFailure = e => (e instanceof RegistryError ? new TransferError(e.code === 'conflict' || e.code === 'locked' ? e.code : 'invalid') : e);

/**
 * Builds an export. The memory scope needs `project`: an active project for
 * the panel, any registry project for the admin CLI (`anyProject`).
 * Returns { bundle, fileName, bytes }.
 */
export async function exportBundle({ registry, store, scopes, project, appMeta, now = new Date(), source = 'panel', maxBytes = PANEL_EXPORT_BYTES, anyProject = false }) {
  const state = registry.load();
  if (!state.config) throw new TransferError('registry-invalid');
  const list = normalizeScopes(scopes);
  let memory = null;
  if (list.includes('memory')) {
    const info = typeof project === 'string' && PROJECT_ID.test(project)
      ? (anyProject ? registry.allProjects() : registry.projects()).find(p => p.id === project)
      : null;
    if (!info) throw new TransferError('memory-project');
    memory = await store.exportRecords(info.id, { source, retentionDays: info.memory.retentionDays });
  }
  const bundle = buildBundle({ config: state.config, scopes: list, memory, appMeta, now });
  const bytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
  if (bytes > maxBytes) throw new TransferError('too-large');
  return { bundle, fileName: bundleFileName({ scopes: list, project: memory ? project : null, now }), bytes };
}

/**
 * Validates (mode 'validate') or applies (mode 'apply') a bundle. Applying
 * needs the registry revision the owner reviewed; registry changes are saved
 * with optimistic concurrency before memory records are imported.
 * Returns the ImportOutput body: { valid, problems, changes, applied, revision }.
 */
export async function importBundle({ registry, store, bundle, mode, revision, project, source = 'panel' }) {
  const state = registry.load();
  const target = typeof project === 'string' ? registry.projects().find(p => p.id === project) ?? null : null;
  const retentionDays = target?.memory.retentionDays;
  const report = planImport(bundle, {
    config: state.config,
    target: target?.id ?? null,
    planMemory: records => store.planImport(target.id, records, { retentionDays })
  });
  const base = { valid: report.valid, problems: report.problems, changes: report.changes, applied: false, revision: state.revision ?? null };
  if (mode !== 'apply' || !report.valid) return base;
  if (typeof revision !== 'string') throw new TransferError('revision-required');
  if (revision !== state.revision) throw new TransferError('conflict');
  let nextRevision = state.revision;
  const next = applyPlanToConfig(state.config, report.plan);
  if (next) {
    try {
      nextRevision = registry.save(next, revision);
    } catch (e) {
      throw registryFailure(e);
    }
  }
  if (report.plan.memory.length && target) {
    await store.importRecords(target.id, report.plan.memory, { source, retentionDays });
  }
  return { ...base, applied: true, revision: nextRevision };
}
