// Browser-safe contract for the agent hierarchy (v0.2.0), shared by the event
// engine, the MCP server and the view. No Node.js imports.
//
// Identity rules: responses never contain raw Claude Code identifiers or the
// keyed pseudonyms stored by the collector. Sessions and agents are referred
// to by display handles ("S-XXXXXX", "A-XXXXXX") derived one-way from the
// project-scoped pseudonyms, so they are stable across refreshes and server
// processes but reveal nothing about the original identifiers. Labels
// ("Session 2", "Agent 5") are ordinal within one response.
import { z } from 'zod/v4';
import { ProjectId } from './contract.mjs';
import { t } from '../i18n/en.mjs';

export const AGENTS_TOOL = 'workspace_agents';
export const AGENT_DETAIL_TOOL = 'workspace_agent_detail';

export const LIMITS = Object.freeze({
  windowHoursDefault: 24,
  windowHoursMax: 336,      // 14 days, the default retention
  maxSessions: 30,
  maxAgentsPerSession: 200,
  maxActivity: 300,
  detailTimelineDefault: 100,
  detailTimelineMax: 300
});

export const SESSION_HANDLE = /^S-[A-Z2-7]{6}$/;
export const AGENT_HANDLE = /^A-[A-Z2-7]{6}$/;

// Relationship provenance (ADR-004).
export const PROVENANCE = Object.freeze(['verified-immediate-parent', 'session-membership', 'unknown-parent']);
// How a state is known.
export const STATE_PROVENANCE = Object.freeze(['observed', 'inferred', 'unknown']);
export const AGENT_STATES = Object.freeze(['running', 'stopped', 'launched', 'interrupted', 'active-unconfirmed']);
export const SESSION_STATE_VALUES = Object.freeze(['active', 'ended', 'unknown']);
export const AGENT_CATEGORIES = Object.freeze(['custom', 'built-in', 'unknown']);
export const PARENT_KINDS = Object.freeze(['main-thread', 'agent', 'none']);
export const EVIDENCE = Object.freeze([
  'session-start', 'session-end', 'liveness-running', 'liveness-not-running', 'no-session-events',
  'subagent-start', 'subagent-stop', 'launch-result', 'tool-activity',
  'session-ended-without-stop', 'session-not-running', 'none'
]);
export const ACTIVITY_KINDS = Object.freeze([
  'session-started', 'session-resumed', 'session-ended',
  'agent-started', 'agent-restarted', 'agent-stopped',
  'launch-requested', 'launch-returned', 'launch-failed',
  'resume-requested', 'turn-stopped', 'turn-failed', 'interrupt'
]);
export const ENGINE_STATES = Object.freeze(['ok', 'no-data', 'unavailable']);
export const BUILT_IN_AGENT_TYPES = Object.freeze(['general-purpose', 'Explore', 'Plan', 'claude', 'statusline-setup', 'claude-code-guide', 'web-fetch']);

const Iso = z.iso.datetime();
const Token = z.string().regex(/^[a-z_]{1,32}$/);
const AgentType = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/);
const SessionHandle = z.string().regex(SESSION_HANDLE);
const AgentHandle = z.string().regex(AGENT_HANDLE);
const Count = z.number().int().min(0).max(1_000_000);

const StateBlock = (values) => z.strictObject({
  value: z.enum(values),
  provenance: z.enum(STATE_PROVENANCE),
  evidence: z.enum(EVIDENCE)
});

// A parent block must be internally consistent: only a verified edge names a
// parent (the main thread, or an agent by handle), and a conflict is always an
// unknown parent. Contradictory combinations are rejected (fail closed).
const Parent = z.strictObject({
  kind: z.enum(PARENT_KINDS),
  handle: AgentHandle.nullable(),          // set only when kind === 'agent'
  provenance: z.enum(PROVENANCE),
  conflict: z.boolean()
}).refine(p => {
  const verified = p.provenance === 'verified-immediate-parent';
  if (p.kind === 'agent') return verified && p.handle !== null && !p.conflict;
  if (p.kind === 'main-thread') return verified && p.handle === null && !p.conflict;
  return !verified && p.handle === null && (!p.conflict || p.provenance === 'unknown-parent');
});

export const AgentNode = z.strictObject({
  handle: AgentHandle,
  label: z.string().min(1).max(40),
  type: AgentType.nullable(),
  category: z.enum(AGENT_CATEGORIES),
  background: z.boolean().nullable(),
  parent: Parent,
  state: StateBlock(AGENT_STATES),
  startedAt: Iso.nullable(),
  stoppedAt: Iso.nullable(),
  lastEventAt: Iso,
  starts: Count,
  stops: Count,
  resumptions: Count,                        // observed restarts after an observed stop
  resumeRequests: Count,                     // SendMessage targets; not proof of a resumption
  ambiguousStarts: Count,                    // repeated starts without an observed stop in between
  launchStatus: Token.nullable(),            // e.g. async_launched, completed; not task success
  launchFailed: z.boolean()
});

export const SessionNode = z.strictObject({
  handle: SessionHandle,
  label: z.string().min(1).max(40),
  kind: z.enum(['interactive', 'background', 'unknown']),
  state: StateBlock(SESSION_STATE_VALUES),
  startedAt: Iso.nullable(),
  endedAt: Iso.nullable(),
  lastEventAt: Iso,
  resumes: Count,
  agentCount: Count,
  agentsTruncated: z.boolean(),
  agents: z.array(AgentNode).max(LIMITS.maxAgentsPerSession),
  // v1.0: "workspace" when Agent Workspace launched the session for a task
  // (task handle given), "external" for every other observed session.
  origin: z.enum(['external', 'workspace']).optional(),
  task: z.string().regex(/^T-[A-Z2-7]{8}$/).nullable().optional()
});

export const ActivityItem = z.strictObject({
  at: Iso,
  kind: z.enum(ACTIVITY_KINDS),
  provenance: z.enum(STATE_PROVENANCE),
  session: SessionHandle,
  agent: AgentHandle.nullable(),
  child: AgentHandle.nullable(),
  background: z.boolean().nullable(),
  status: Token.nullable()
});

const App = z.strictObject({ name: z.string().min(1).max(80), version: z.string().min(1).max(40) });

export const AgentsInput = z.strictObject({
  project: ProjectId.optional().describe(t('mcp.projectArgument')),
  windowHours: z.number().int().min(1).max(LIMITS.windowHoursMax).default(LIMITS.windowHoursDefault).describe(t('mcp.windowHoursArgument'))
});
export const AGENTS_INPUT_KEYS = Object.freeze(['project', 'windowHours']);

export const AgentsOutput = z.strictObject({
  project: ProjectId,
  projectLabel: z.string().min(1).max(80),
  observedAt: Iso,
  windowHours: z.number().int().min(1).max(LIMITS.windowHoursMax),
  app: App,
  engine: z.strictObject({
    state: z.enum(ENGINE_STATES),
    liveness: z.enum(['available', 'unavailable']),
    malformedRecords: Count,
    truncated: z.boolean()
  }),
  counts: z.strictObject({
    sessions: Count,
    agents: Count,
    running: Count,
    verifiedEdges: Count,
    membershipOnly: Count,
    unknownParents: Count,
    inferredStates: Count
  }),
  sessions: z.array(SessionNode).max(LIMITS.maxSessions),
  sessionsTruncated: z.boolean(),
  activity: z.array(ActivityItem).max(LIMITS.maxActivity),
  activityTruncated: z.boolean()
}).refine(o => {
  // Handles identify sessions and agents within a response: they are unique.
  const sessions = new Set(o.sessions.map(x => x.handle));
  const agents = o.sessions.flatMap(x => x.agents.map(a => a.handle));
  return sessions.size === o.sessions.length && new Set(agents).size === agents.length;
});

export const AgentDetailInput = z.strictObject({
  project: ProjectId.optional().describe(t('mcp.projectArgument')),
  agent: AgentHandle.describe(t('mcp.agentArgument')),
  limit: z.number().int().min(1).max(LIMITS.detailTimelineMax).default(LIMITS.detailTimelineDefault).describe(t('mcp.limitArgument'))
});
export const AGENT_DETAIL_INPUT_KEYS = Object.freeze(['project', 'agent', 'limit']);

export const AgentDetailOutput = z.strictObject({
  project: ProjectId,
  projectLabel: z.string().min(1).max(80),
  observedAt: Iso,
  app: App,
  found: z.boolean(),
  session: z.strictObject({ handle: SessionHandle, label: z.string().min(1).max(40) }).nullable(),
  agent: AgentNode.nullable(),
  children: z.array(AgentHandle).max(LIMITS.maxAgentsPerSession),
  timeline: z.array(ActivityItem).max(LIMITS.detailTimelineMax),
  timelineTruncated: z.boolean()
});

export function parseAgentsOutput(value) {
  const r = AgentsOutput.safeParse(value);
  return r.success ? r.data : null;
}

export function parseAgentDetailOutput(value) {
  const r = AgentDetailOutput.safeParse(value);
  return r.success ? r.data : null;
}
