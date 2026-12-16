// Task orchestration contract (v1.0, roadmap v0.3). Browser-safe.
//
// A task is a structured unit of work for one project, executed by an
// approved provider (Claude Code or Codex) under a least-privilege profile:
// read-only by default, bounded by time, budget and turns. Tasks are created
// from the main conversation (model-visible tool) or the panel; tasks that
// need write access wait for an owner approval given in the panel (app-only
// tool) and are possible only when the project's local policy allows them.
import { z } from 'zod/v4';
import { App, Count, Iso, Line, ProjectId, RelativePath, TaskHandle, Text, Token, responseBase } from './common-contract.mjs';
import { ACCESS_LEVELS, EXECUTION_PROVIDERS } from './workspace-contract.mjs';
import { SESSION_HANDLE } from './agents-contract.mjs';
import { t } from '../i18n/en.mjs';

export const TASK_CREATE_TOOL = 'workspace_task_create';
export const TASKS_TOOL = 'workspace_tasks';
export const TASK_DETAIL_TOOL = 'workspace_task_detail';
export const TASK_CANCEL_TOOL = 'workspace_task_cancel';
export const TASK_DECIDE_TOOL = 'workspace_task_decide';      // app-only: approve or reject
export const REPORT_TOOL = 'workspace_report';

export const TASK_STATES = Object.freeze([
  'awaiting-approval',  // needs an owner decision in the panel
  'queued',             // ready, waiting for a concurrency slot
  'blocked',            // waiting for dependencies to complete
  'running',
  'completed',          // the provider finished; see result.status
  'failed',             // the provider or the workspace failed (see stateReason)
  'cancelled',
  'rejected',           // the owner rejected it
  'interrupted'         // the workspace process that ran it stopped
]);
export const TERMINAL_STATES = Object.freeze(['completed', 'failed', 'cancelled', 'rejected', 'interrupted']);
export const TASK_KINDS = Object.freeze(['analysis', 'research', 'review', 'implementation']);
export const PRIORITIES = Object.freeze(['low', 'normal', 'high', 'urgent']);
export const STATE_REASONS = Object.freeze([
  'approval-required', 'approved', 'dependency-failed', 'dependency-waiting', 'timeout', 'budget', 'turns',
  'cancelled-by-request', 'workspace-restart', 'provider-error', 'provider-unavailable', 'policy-denied',
  'invalid-output', 'rejected-by-owner', 'none'
]);
export const RESULT_STATUSES = Object.freeze(['succeeded', 'partial', 'failed']);
export const SEVERITIES = Object.freeze(['info', 'low', 'medium', 'high', 'critical']);

export const LIMITS = Object.freeze({
  titleMax: 120,
  instructionsMax: 8000,
  dependsOnMax: 8,
  listMax: 100,
  summaryMax: 4000,
  findingsMax: 50,
  findingDetailMax: 2000,
  evidenceMax: 10,
  progressMax: 50,
  reportTasksMax: 20,
  reportMarkdownMax: 65_536
});

export const Evidence = z.strictObject({
  file: RelativePath,                         // relative to the project root
  lines: z.string().regex(/^L\d{1,6}(-L?\d{1,6})?$/).nullable(),
  verified: z.boolean()                       // the file exists inside the project root
});

export const Finding = z.strictObject({
  title: Line(200),
  detail: Text(LIMITS.findingDetailMax),
  severity: z.enum(SEVERITIES),
  evidence: z.array(Evidence).max(LIMITS.evidenceMax)
});

export const TaskResult = z.strictObject({
  status: z.enum(RESULT_STATUSES),
  summary: Text(LIMITS.summaryMax),
  findings: z.array(Finding).max(LIMITS.findingsMax),
  truncated: z.boolean()
});

export const TaskSummary = z.strictObject({
  handle: TaskHandle,
  title: Line(LIMITS.titleMax),
  kind: z.enum(TASK_KINDS),
  provider: z.enum(EXECUTION_PROVIDERS),
  profile: Token.nullable(),
  access: z.enum(ACCESS_LEVELS),
  priority: z.enum(PRIORITIES),
  state: z.enum(TASK_STATES),
  stateReason: z.enum(STATE_REASONS),
  createdAt: Iso,
  updatedAt: Iso,
  startedAt: Iso.nullable(),
  finishedAt: Iso.nullable(),
  createdBy: z.enum(['model', 'panel']),
  dependsOn: z.array(TaskHandle).max(LIMITS.dependsOnMax),
  resultStatus: z.enum(RESULT_STATUSES).nullable()
});

// The commit the project root had checked out when the task started
// (workspace/revision.mjs); null when it is not a Git checkout or for tasks
// recorded before v1.0.0-rc.2.
export const REVISION_COMMIT = /^[0-9a-f]{40}$/;
export const REVISION_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
export const TaskRevision = z.strictObject({ commit: z.string().regex(REVISION_COMMIT), branch: z.string().regex(REVISION_BRANCH).nullable() });

export const Task = TaskSummary.extend({
  instructions: Text(LIMITS.instructionsMax, 1),
  contextFrom: z.array(TaskHandle).max(LIMITS.dependsOnMax),
  includeMemory: z.boolean(),
  approvedAt: Iso.nullable(),
  limits: z.strictObject({
    timeoutMinutes: z.number().int().min(1).max(120),
    maxBudgetUsd: z.number().min(0.01).max(20),
    maxTurns: z.number().int().min(1).max(200)
  }),
  session: z.string().regex(SESSION_HANDLE).nullable(),   // observed Claude Code session (agents tools)
  revision: TaskRevision.nullable(),
  usage: z.strictObject({
    costUsd: z.number().min(0).max(10_000).nullable(),
    durationMs: z.number().int().min(0).nullable(),
    turns: z.number().int().min(0).nullable()
  }),
  progress: z.array(z.strictObject({ at: Iso, event: Token })).max(LIMITS.progressMax),
  result: TaskResult.nullable()
});

// ---- Inputs -----------------------------------------------------------------

const projectArg = ProjectId.optional().describe(t('mcp.projectArgument'));

export const TaskCreateInput = z.strictObject({
  project: projectArg,
  title: Line(LIMITS.titleMax).describe(t('tasks.input.title')),
  instructions: Text(LIMITS.instructionsMax, 1).describe(t('tasks.input.instructions')),
  kind: z.enum(TASK_KINDS).default('analysis').describe(t('tasks.input.kind')),
  provider: z.enum(EXECUTION_PROVIDERS).optional().describe(t('tasks.input.provider')),        // default from the profile, else claude-code
  profile: Token.optional().describe(t('tasks.input.profile')),                               // agent profile id
  access: z.enum(ACCESS_LEVELS).default('read-only').describe(t('tasks.input.access')),
  priority: z.enum(PRIORITIES).default('normal').describe(t('tasks.input.priority')),
  dependsOn: z.array(TaskHandle).max(LIMITS.dependsOnMax).default([]).describe(t('tasks.input.dependsOn')),
  contextFrom: z.array(TaskHandle).max(LIMITS.dependsOnMax).default([]).describe(t('tasks.input.contextFrom')),   // include these results as context
  includeMemory: z.boolean().default(false).describe(t('tasks.input.includeMemory'))                // include approved project memory (policy permitting)
});
export const TASK_CREATE_INPUT_KEYS = Object.freeze(['project', 'title', 'instructions', 'kind', 'provider', 'profile', 'access', 'priority', 'dependsOn', 'contextFrom', 'includeMemory']);

export const TasksInput = z.strictObject({
  project: projectArg,
  state: z.enum(TASK_STATES).optional().describe(t('tasks.input.state')),
  limit: z.number().int().min(1).max(LIMITS.listMax).default(50).describe(t('tasks.input.limit'))
});
export const TASKS_INPUT_KEYS = Object.freeze(['project', 'state', 'limit']);

export const TaskRefInput = z.strictObject({ project: projectArg, task: TaskHandle.describe(t('tasks.input.task')) });
export const TASK_REF_INPUT_KEYS = Object.freeze(['project', 'task']);

export const TaskDecideInput = z.strictObject({ project: projectArg, task: TaskHandle.describe(t('tasks.input.task')), decision: z.enum(['approve', 'reject']).describe(t('tasks.input.decision')) });
export const TASK_DECIDE_INPUT_KEYS = Object.freeze(['project', 'task', 'decision']);

export const ReportInput = z.strictObject({
  project: projectArg,
  tasks: z.array(TaskHandle).min(1).max(LIMITS.reportTasksMax).describe(t('tasks.input.reportTasks')),
  title: Line(LIMITS.titleMax).optional().describe(t('tasks.input.reportTitle'))
});
export const REPORT_INPUT_KEYS = Object.freeze(['project', 'tasks', 'title']);

// ---- Outputs ----------------------------------------------------------------

export const TaskOutput = z.strictObject({ ...responseBase, task: Task });

export const TasksOutput = z.strictObject({
  ...responseBase,
  tasks: z.array(TaskSummary).max(LIMITS.listMax),
  truncated: z.boolean(),
  counts: z.record(z.enum(TASK_STATES), Count),
  scheduler: z.strictObject({
    running: Count,
    queued: Count,
    slots: z.number().int().min(0).max(8),
    executionAvailable: z.boolean()          // at least one execution provider is usable
  })
});

export const ReportOutput = z.strictObject({
  ...responseBase,
  report: z.strictObject({
    title: Line(LIMITS.titleMax),
    generatedAt: Iso,
    sections: z.array(z.strictObject({
      task: TaskHandle,
      title: Line(LIMITS.titleMax),
      provider: z.enum(EXECUTION_PROVIDERS),
      state: z.enum(TASK_STATES),
      revision: TaskRevision.nullable(),
      result: TaskResult.nullable()
    })).max(LIMITS.reportTasksMax),
    markdown: Text(LIMITS.reportMarkdownMax)
  })
});

export const parseTaskOutput = v => TaskOutput.safeParse(v).data ?? null;
export const parseTasksOutput = v => TasksOutput.safeParse(v).data ?? null;
export const parseReportOutput = v => ReportOutput.safeParse(v).data ?? null;
export { App };
