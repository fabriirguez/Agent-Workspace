// Browser-safe contract shared by the server and the view. No Node.js imports.
// Identifiers in this file are machine-readable protocol values, not UI text.
import { z } from 'zod/v4';
import { t } from '../i18n/en.mjs';
import { BUILTIN_PROJECTS, DEFAULT_PROJECT as BUILTIN_DEFAULT, PROJECT_ID } from './projects.mjs';

export const MONITOR_TOOL = 'workspace_monitor';
export const INFO_TOOL = 'workspace_info';
export const MONITOR_URI = 'ui://agent-workspace/monitor.html';

// Project identifiers and labels. Since v1.0 the projects come from the
// workspace registry (workspace/registry.mjs) and are validated at runtime;
// schemas accept any well-formed id. PROJECTS is the built-in set (empty: a
// new installation registers its own projects) and the view's initial list.
// Labels are proper nouns of local projects and are intentionally not translated.
export const PROJECTS = Object.freeze(BUILTIN_PROJECTS.map(p => Object.freeze({ id: p.id, label: p.label })));
export const PROJECT_IDS = Object.freeze(PROJECTS.map(p => p.id));
export const DEFAULT_PROJECT = BUILTIN_DEFAULT;
export const ProjectId = z.string().regex(PROJECT_ID);

export const SESSION_KINDS = Object.freeze(['interactive', 'background', 'unknown']);
export const SESSION_STATES = Object.freeze([
  'idle', 'running', 'working', 'active', 'waiting', 'waiting_for_input', 'pending', 'queued',
  'completed', 'done', 'failed', 'error', 'cancelled', 'stopped', 'blocked', 'starting',
  'needs_input', 'needs_permission', 'busy', 'unknown'
]);

const Presence = z.boolean().nullable().describe(t('mcp.presence'));

export const MonitorInput = z.strictObject({
  project: ProjectId.optional().describe(t('mcp.projectArgument'))
});
export const MONITOR_INPUT_KEYS = Object.freeze(['project']);

export const MonitorOutput = z.strictObject({
  project: ProjectId,
  projectLabel: z.string().min(1).max(80),
  observedAt: z.iso.datetime(),
  sessions: z.array(z.strictObject({
    label: z.string().min(1).max(80),
    kind: z.enum(SESSION_KINDS),
    status: z.enum(SESSION_STATES)
  })).max(500),
  knowledge: z.strictObject({ graph: Presence, report: Presence, viewer: Presence }),
  app: z.strictObject({ name: z.string().min(1).max(80), version: z.string().min(1).max(40) })
});

export const InfoInput = z.strictObject({});
export const INFO_INPUT_KEYS = Object.freeze([]);

export const InfoOutput = z.strictObject({
  name: z.string(),
  version: z.string(),
  locale: z.string(),
  capabilities: z.strictObject({
    sessionMonitor: z.boolean(),
    knowledgeArtifacts: z.boolean(),
    projectIsolation: z.boolean(),
    readOnly: z.boolean(),
    taskDelegation: z.boolean(),
    agentHierarchy: z.boolean(),
    transcriptAccess: z.boolean(),
    shellExecution: z.boolean(),
    // v1.0
    readOnlyByDefault: z.boolean(),
    writeTasksRequireApproval: z.boolean(),
    knowledgeGraph: z.boolean(),
    vaults: z.boolean(),
    projectMemory: z.boolean(),
    projectRegistry: z.boolean(),
    portability: z.boolean()
  }),
  projects: z.array(z.strictObject({ id: ProjectId, label: z.string() })),
  tools: z.array(z.string()),
  ui: z.strictObject({ resourceUri: z.string(), mimeType: z.string(), extension: z.string() })
});

/**
 * Validates a monitor payload. Returns the parsed copy (only declared fields)
 * or null. Never throws, so callers can fail closed without partial rendering.
 */
export function parseMonitorOutput(value) {
  const r = MonitorOutput.safeParse(value);
  return r.success ? r.data : null;
}
