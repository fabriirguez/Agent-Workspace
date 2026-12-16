// Settings tool module (v1.0): projects, configuration, export and import.
// Registered by server.mjs through tools/index.mjs.
//
//   workspace_projects         model + app   active projects and capabilities, never paths
//   workspace_settings         app only      configuration with relative roots and its revision
//   workspace_settings_update  app only      one change, computed from a revision (conflict otherwise)
//   workspace_export           app only      portable bundle (no secrets, paths, roots or unscoped memory)
//   workspace_import           app only      validate (dry run) or apply a bundle
//
// Write-task and read-only-task policies and provider settings are not
// reachable here: they change only through the local admin CLI.
import { WorkspaceError } from '../core.mjs';
import { t } from '../i18n/en.mjs';
import {
  EXPORT_INPUT_KEYS, EXPORT_TOOL, ExportInput, ExportOutput, IMPORT_INPUT_KEYS, IMPORT_TOOL, ImportInput, ImportOutput,
  PROJECTS_INPUT_KEYS, PROJECTS_TOOL, ProjectsInput, ProjectsOutput, SETTINGS_INPUT_KEYS, SETTINGS_TOOL, SETTINGS_UPDATE_INPUT_KEYS,
  SETTINGS_UPDATE_TOOL, SettingsInput, SettingsOutput, SettingsUpdateInput, SettingsUpdateOutput
} from '../shared/settings-contract.mjs';
import { RegistryError } from '../workspace/registry.mjs';
import { ConfigError, applyPanelChange } from '../admin/config.mjs';
import { projectCards, settingsView } from '../admin/views.mjs';
import { createMemoryStore } from '../memory/store.mjs';
import { TransferError, exportBundle, importBundle } from '../portability/transfer.mjs';
import { memoryFailure } from './memory.mjs';

/** Maps configuration, registry and transfer errors to dictionary errors (no paths or values echoed). */
export function settingsFailure(e) {
  if (e instanceof ConfigError || e instanceof TransferError) return new WorkspaceError(`settings.errors.${e.code}`);
  if (e instanceof RegistryError) return new WorkspaceError(`settings.errors.${e.code === 'conflict' || e.code === 'locked' ? e.code : 'invalid'}`);
  return memoryFailure(e);
}

export function settingsTools(context) {
  const { registry, appMeta, deps = {} } = context;
  const store = deps.memoryStore ?? createMemoryStore({ dataDir: context.dataDir });
  const now = deps.now ?? (() => new Date());
  const stamp = () => ({ observedAt: now().toISOString(), app: appMeta });
  const guarded = handler => async (args, extra) => {
    try {
      return await handler(args, extra);
    } catch (e) {
      throw settingsFailure(e);
    }
  };

  return [
    {
      name: PROJECTS_TOOL,
      title: t('settings.tools.projectsTitle'),
      description: t('settings.tools.projectsDescription'),
      input: ProjectsInput,
      inputKeys: PROJECTS_INPUT_KEYS,
      output: ProjectsOutput,
      visibility: ['model', 'app'],
      readOnly: true,
      handler: guarded(async ({ includeInactive }) => {
        const state = registry.load();
        return {
          ...stamp(),
          defaultProject: registry.defaultProject(),
          registry: state.source,
          projects: await projectCards(registry, { includeInactive })
        };
      })
    },
    {
      name: SETTINGS_TOOL,
      title: t('settings.tools.settingsTitle'),
      description: t('settings.tools.settingsDescription'),
      input: SettingsInput,
      inputKeys: SETTINGS_INPUT_KEYS,
      output: SettingsOutput,
      visibility: ['app'],
      readOnly: true,
      handler: guarded(async () => ({ ...stamp(), ...settingsView(registry) }))
    },
    {
      name: SETTINGS_UPDATE_TOOL,
      title: t('settings.tools.updateTitle'),
      description: t('settings.tools.updateDescription'),
      input: SettingsUpdateInput,
      inputKeys: SETTINGS_UPDATE_INPUT_KEYS,
      output: SettingsUpdateOutput,
      visibility: ['app'],
      readOnly: false,
      idempotent: false,
      handler: guarded(async ({ revision, change }) => {
        const state = registry.load();
        if (!state.config) throw new WorkspaceError('settings.errors.registry-invalid');
        if (state.revision !== revision) throw new WorkspaceError('settings.errors.conflict');
        const next = applyPanelChange(state.config, change, { home: registry.home, workspaceRoot: registry.root });
        registry.save(next, revision);
        return { ...stamp(), ...settingsView(registry) };
      })
    },
    {
      name: EXPORT_TOOL,
      title: t('settings.tools.exportTitle'),
      description: t('settings.tools.exportDescription'),
      input: ExportInput,
      inputKeys: EXPORT_INPUT_KEYS,
      output: ExportOutput,
      visibility: ['app'],
      readOnly: true,
      handler: guarded(async ({ scopes, project }) => {
        const exported = await exportBundle({ registry, store, scopes, project, appMeta, now: now(), source: 'panel' });
        return { ...stamp(), ...exported };
      })
    },
    {
      name: IMPORT_TOOL,
      title: t('settings.tools.importTitle'),
      description: t('settings.tools.importDescription'),
      input: ImportInput,
      inputKeys: IMPORT_INPUT_KEYS,
      output: ImportOutput,
      visibility: ['app'],
      readOnly: false,
      idempotent: false,
      handler: guarded(async ({ bundle, mode, revision, project }) => {
        const report = await importBundle({ registry, store, bundle, mode, revision, project, source: 'panel' });
        return { ...stamp(), ...report };
      })
    }
  ];
}
