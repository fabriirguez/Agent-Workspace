// Workspace settings and portability contract (v1.0, roadmap v0.7–v0.8).
// Browser-safe.
//
// - workspace_projects (model-visible): the active projects with their
//   capabilities, never their paths.
// - workspace_settings / workspace_settings_update (app-only): the
//   configuration as the owner edits it in the panel, with relative roots.
//   Changes need the revision they were computed from. Policies that widen
//   agent capabilities (write tasks, provider data sharing) are read-only
//   here and change only through the local admin CLI.
// - workspace_export / workspace_import (app-only): versioned, portable
//   bundles without secrets, private memory or machine-specific paths by default.
import { z } from 'zod/v4';
import { App, Count, Iso, Line, ProjectId, Text } from './common-contract.mjs';
import { AgentProfile, Preferences, PreferencesPatch, ProjectConfig } from './workspace-contract.mjs';

export const PROJECTS_TOOL = 'workspace_projects';
export const SETTINGS_TOOL = 'workspace_settings';                  // app-only
export const SETTINGS_UPDATE_TOOL = 'workspace_settings_update';    // app-only
export const EXPORT_TOOL = 'workspace_export';                      // app-only
export const IMPORT_TOOL = 'workspace_import';                      // app-only

export const BUNDLE_FORMAT = 'agent-workspace-bundle';
export const BUNDLE_VERSION = 1;
export const EXPORT_SCOPES = Object.freeze(['profiles', 'preferences', 'project-templates', 'memory']);

export const ProjectCard = z.strictObject({
  id: ProjectId,
  label: Line(60),
  active: z.boolean(),
  description: Text(280),
  roots: Count,                         // number of configured roots
  rootsPresent: Count,                  // how many exist on this machine
  graphify: z.boolean(),                // Graphify artifacts enabled and present
  vault: z.boolean(),                   // a vault is configured
  readOnlyTasks: z.boolean(),
  writeTasks: z.boolean(),
  providers: z.strictObject({ 'claude-code': z.boolean(), codex: z.boolean() })
});

export const ProjectsInput = z.strictObject({ includeInactive: z.boolean().default(false) });
export const PROJECTS_INPUT_KEYS = Object.freeze(['includeInactive']);
export const ProjectsOutput = z.strictObject({
  observedAt: Iso,
  app: App,
  defaultProject: ProjectId.nullable(),
  registry: z.enum(['builtin', 'file', 'invalid']),
  projects: z.array(ProjectCard).max(32)
});

export const SettingsInput = z.strictObject({});
export const SETTINGS_INPUT_KEYS = Object.freeze([]);
export const SettingsOutput = z.strictObject({
  observedAt: Iso,
  app: App,
  registry: z.enum(['builtin', 'file', 'invalid']),
  revision: z.string().max(40).nullable(),
  projects: z.array(ProjectConfig.extend({ rootsPresent: z.array(z.boolean()).max(8) })).max(32),
  agentProfiles: z.array(AgentProfile).max(64),
  preferences: Preferences.nullable(),
  adminCommand: z.string().max(200)     // how to change CLI-only policies
});

// Allowed panel changes. Sensitive policy fields are absent on purpose.
const ProjectEdit = z.strictObject({
  id: ProjectId,
  label: Line(60).optional(),
  description: Text(280).optional(),
  roots: z.array(z.string().max(512)).min(1).max(8).optional(),
  active: z.boolean().optional(),
  graphify: z.boolean().optional(),
  vault: z.string().max(512).nullable().optional(),
  limits: z.strictObject({
    maxConcurrent: z.number().int().min(1).max(4).optional(),
    timeoutMinutes: z.number().int().min(1).max(120).optional(),
    maxBudgetUsd: z.number().min(0.01).max(20).optional(),
    maxTurns: z.number().int().min(1).max(200).optional()
  }).optional(),
  retentionDays: z.number().int().min(1).max(3650).optional()
});

export const SettingsUpdateInput = z.strictObject({
  revision: z.string().max(40),
  change: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('preferences'), preferences: PreferencesPatch }),
    z.strictObject({ kind: z.literal('project-add'), project: ProjectEdit.required({ label: true, roots: true }) }),
    z.strictObject({ kind: z.literal('project-update'), project: ProjectEdit }),
    z.strictObject({ kind: z.literal('profile-upsert'), profile: AgentProfile.omit({ access: true }).extend({ access: z.literal('read-only') }) }),
    z.strictObject({ kind: z.literal('profile-remove'), id: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/) })
  ])
});
export const SETTINGS_UPDATE_INPUT_KEYS = Object.freeze(['revision', 'change']);
export const SettingsUpdateOutput = SettingsOutput;

export const Bundle = z.strictObject({
  format: z.literal(BUNDLE_FORMAT),
  version: z.literal(BUNDLE_VERSION),
  exportedAt: Iso,
  app: App,
  scopes: z.array(z.enum(EXPORT_SCOPES)).max(EXPORT_SCOPES.length),
  agentProfiles: z.array(AgentProfile).max(64),
  preferences: PreferencesPatch.extend({ defaultProject: ProjectId.nullable().optional() }).nullable(),   // null: the exporter had no default
  projectTemplates: z.array(z.strictObject({
    id: ProjectId,
    label: Line(60),
    description: Text(280),
    knowledge: z.strictObject({ graphify: z.boolean(), vaultWriteFolder: z.string().max(60) }),
    limits: z.strictObject({ maxConcurrent: z.number().int(), timeoutMinutes: z.number().int(), maxBudgetUsd: z.number(), maxTurns: z.number().int() }),
    retentionDays: z.number().int()
  })).max(32),
  memory: z.array(z.unknown()).max(10_000).nullable()      // validated by the memory schema on import
});

export const ExportInput = z.strictObject({
  scopes: z.array(z.enum(EXPORT_SCOPES)).min(1).max(EXPORT_SCOPES.length),
  project: ProjectId.optional()                             // required for the memory scope
});
export const EXPORT_INPUT_KEYS = Object.freeze(['scopes', 'project']);
export const ExportOutput = z.strictObject({ observedAt: Iso, app: App, bundle: Bundle, fileName: z.string().regex(/^[A-Za-z0-9._-]{1,120}\.json$/), bytes: Count });

export const ImportInput = z.strictObject({
  bundle: z.unknown(),
  mode: z.enum(['validate', 'apply']),
  revision: z.string().max(40).optional(),
  project: ProjectId.optional()                             // target project for memory
});
export const IMPORT_INPUT_KEYS = Object.freeze(['bundle', 'mode', 'revision', 'project']);
export const ImportOutput = z.strictObject({
  observedAt: Iso,
  app: App,
  valid: z.boolean(),
  problems: z.array(Line(300)).max(100),
  changes: z.strictObject({ profiles: Count, preferences: z.boolean(), projectTemplates: Count, memory: Count }),
  applied: z.boolean(),
  revision: z.string().max(40).nullable()
});

export const parseProjectsOutput = v => ProjectsOutput.safeParse(v).data ?? null;
export const parseSettingsOutput = v => SettingsOutput.safeParse(v).data ?? null;
