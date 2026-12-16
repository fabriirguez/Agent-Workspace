// Workspace configuration contract (v1.0): the project registry, execution and
// data-sharing policies, agent profiles and preferences. Browser-safe.
//
// The configuration file is local (~/.agent-workspace/config/workspace.json)
// and is changed only by the local admin CLI or by app-only MCP tools behind
// an explicit confirmation in the panel. Policies that widen what agents may
// do (write tasks, sending project data to an external provider) can be
// changed only through the local admin CLI.
import { z } from 'zod/v4';
import { BUILTIN_PROJECTS, DEFAULT_PROJECT, MAX_PROJECTS, MAX_ROOTS, PROJECT_ID, validRoot } from './projects.mjs';

export const CONFIG_SCHEMA_VERSION = 1;
export const PROVIDER_IDS = Object.freeze(['claude-code', 'codex', 'trae', 'chatgpt']);
export const EXECUTION_PROVIDERS = Object.freeze(['claude-code', 'codex']);
export const AGENT_ROLES = Object.freeze(['analyst', 'reviewer', 'implementer', 'researcher', 'coordinator']);
export const ACCESS_LEVELS = Object.freeze(['read-only', 'write']);
// Built-in tools an execution profile may enable (Claude Code names).
export const READ_ONLY_TOOLS = Object.freeze(['Read', 'Glob', 'Grep', 'Agent']);
export const WRITE_TOOLS = Object.freeze(['Edit', 'Write']);
export const THEMES = Object.freeze(['system', 'light', 'dark']);

export const ProjectId = z.string().regex(PROJECT_ID);
const Root = z.string().refine(validRoot);
const Label = z.string().min(1).max(60).refine(s => !/[\u0000-\u001f<>]/.test(s));
const Text = max => z.string().max(max).refine(s => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s));

export const ProjectPolicy = z.strictObject({
  readOnlyTasks: z.boolean().default(true),
  writeTasks: z.boolean().default(false),          // admin CLI only
  maxConcurrent: z.number().int().min(1).max(4).default(2),
  timeoutMinutes: z.number().int().min(1).max(120).default(20),
  maxBudgetUsd: z.number().min(0.01).max(20).default(2),
  maxTurns: z.number().int().min(1).max(200).default(40)
});

export const ProviderPolicy = z.strictObject({
  enabled: z.boolean(),
  // The project's code and task content may be sent to this provider's
  // service. Admin CLI only. Claude Code runs under the owner's own account.
  dataSharing: z.boolean()
});

export const ProjectConfig = z.strictObject({
  id: ProjectId,
  label: Label,
  roots: z.array(Root).min(1).max(MAX_ROOTS),
  active: z.boolean().default(true),
  description: Text(280).default(''),
  knowledge: z.strictObject({
    graphify: z.boolean().default(true),
    vault: Root.nullable().default(null),           // Markdown vault, relative to home
    vaultWriteFolder: z.string().regex(/^[A-Za-z0-9 _.-]{1,60}$/).default('Agent Workspace')
  }).prefault({}),
  policy: ProjectPolicy.prefault({}),
  providers: z.strictObject({
    'claude-code': ProviderPolicy.default({ enabled: true, dataSharing: true }),
    codex: ProviderPolicy.default({ enabled: false, dataSharing: false })
  }).prefault({}),
  memory: z.strictObject({
    retentionDays: z.number().int().min(1).max(3650).default(365)
  }).prefault({})
});

export const AgentProfile = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
  label: Label,
  provider: z.enum(EXECUTION_PROVIDERS),
  role: z.enum(AGENT_ROLES),
  access: z.enum(ACCESS_LEVELS).default('read-only'),
  model: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).nullable().default(null),
  instructions: Text(4000).default(''),
  projects: z.array(ProjectId).max(MAX_PROJECTS).nullable().default(null)   // null = all
});

export const Preferences = z.strictObject({
  theme: z.enum(THEMES).default('system'),
  autoRefresh: z.boolean().default(true),
  refreshSeconds: z.number().int().min(10).max(300).default(10),
  defaultProject: ProjectId.nullable().default(DEFAULT_PROJECT)
});

// A change to some preferences. Not Preferences.partial(): zod still applies the
// inner defaults there, so a theme-only change would reset the other preferences.
export const PreferencesPatch = z.strictObject({
  theme: z.enum(THEMES).optional(),
  autoRefresh: z.boolean().optional(),
  refreshSeconds: z.number().int().min(10).max(300).optional(),
  defaultProject: ProjectId.optional()
});

export const WorkspaceConfig = z.strictObject({
  schema: z.literal(CONFIG_SCHEMA_VERSION),
  projects: z.array(ProjectConfig).max(MAX_PROJECTS),   // empty on a first run
  agentProfiles: z.array(AgentProfile).max(64).default([]),
  preferences: Preferences.prefault({})
}).superRefine((c, ctx) => {
  const ids = c.projects.map(p => p.id);
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: 'duplicate project id' });
  const roots = c.projects.flatMap(p => p.roots);
  // Roots must be distinct and must not contain each other, so a session
  // directory always maps to at most one project.
  for (const a of roots) for (const b of roots) {
    if (a !== b && (b.startsWith(a + '/'))) ctx.addIssue({ code: 'custom', message: 'nested project roots' });
  }
  if (new Set(roots).size !== roots.length) ctx.addIssue({ code: 'custom', message: 'duplicate project root' });
  const profiles = c.agentProfiles.map(p => p.id);
  if (new Set(profiles).size !== profiles.length) ctx.addIssue({ code: 'custom', message: 'duplicate agent profile id' });
  if (c.preferences.defaultProject !== null && !ids.includes(c.preferences.defaultProject)) ctx.addIssue({ code: 'custom', message: 'unknown default project' });
});

export const BUILTIN_AGENT_PROFILES = Object.freeze([
  { id: 'analyst', label: 'Code analyst', provider: 'claude-code', role: 'analyst', access: 'read-only', model: null, instructions: '', projects: null },
  { id: 'researcher', label: 'Researcher', provider: 'claude-code', role: 'researcher', access: 'read-only', model: null, instructions: '', projects: null },
  { id: 'reviewer', label: 'Independent reviewer (Codex)', provider: 'codex', role: 'reviewer', access: 'read-only', model: null, instructions: '', projects: null },
  { id: 'implementer', label: 'Implementer', provider: 'claude-code', role: 'implementer', access: 'write', model: null, instructions: '', projects: null }
]);

/** The configuration used when no workspace.json exists. */
export function builtinConfig() {
  return WorkspaceConfig.parse({
    schema: CONFIG_SCHEMA_VERSION,
    projects: BUILTIN_PROJECTS.map(p => ({ id: p.id, label: p.label, roots: [...p.roots] })),
    agentProfiles: BUILTIN_AGENT_PROFILES
  });
}

export function parseWorkspaceConfig(value) {
  const r = WorkspaceConfig.safeParse(value);
  return r.success ? r.data : null;
}
