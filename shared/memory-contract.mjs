// Project memory contract (v1.0, roadmap v0.6). Browser-safe.
//
// Memory is explicitly approved project knowledge (objectives, decisions,
// requirements, task summaries, findings…), isolated per project, with
// provenance and timestamps. It never contains transcripts, raw tool output or
// hook telemetry. The model may propose records; only the owner (panel,
// app-only tools) adds, edits, archives or deletes them. Context packages are
// assembled from approved records only and leave the workspace only when a
// task or handoff explicitly includes them.
import { z } from 'zod/v4';
import { Count, Iso, Line, MemoryId, ProjectId, ProposalId, TaskHandle, Text, responseBase } from './common-contract.mjs';
import { t } from '../i18n/en.mjs';

export const MEMORY_TOOL = 'workspace_memory';
export const MEMORY_PROPOSE_TOOL = 'workspace_memory_propose';
export const MEMORY_WRITE_TOOL = 'workspace_memory_write';          // app-only
export const CONTEXT_TOOL = 'workspace_context';
export const HANDOFF_TOOL = 'workspace_handoff';

export const MEMORY_TYPES = Object.freeze(['objective', 'decision', 'requirement', 'task-summary', 'progress', 'research', 'review', 'issue', 'reference']);
export const MEMORY_SOURCES = Object.freeze(['panel', 'model', 'task', 'import']);
export const HANDOFF_TARGETS = Object.freeze(['chatgpt', 'claude', 'codex', 'trae', 'generic']);

export const LIMITS = Object.freeze({
  titleMax: 160,
  bodyMax: 8000,
  tagsMax: 12,
  listMax: 100,
  queryMax: 200,
  pendingMax: 100,
  contextBytesDefault: 24_000,
  contextBytesMax: 64_000
});

const Tag = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);

export const MemoryRecord = z.strictObject({
  id: MemoryId,
  type: z.enum(MEMORY_TYPES),
  title: Line(LIMITS.titleMax),
  body: Text(LIMITS.bodyMax),
  tags: z.array(Tag).max(LIMITS.tagsMax),
  source: z.strictObject({ kind: z.enum(MEMORY_SOURCES), task: TaskHandle.nullable() }),
  status: z.enum(['active', 'archived']),
  createdAt: Iso,
  updatedAt: Iso
});

export const Proposal = z.strictObject({
  id: ProposalId,
  type: z.enum(MEMORY_TYPES),
  title: Line(LIMITS.titleMax),
  body: Text(LIMITS.bodyMax),
  tags: z.array(Tag).max(LIMITS.tagsMax),
  source: z.strictObject({ kind: z.enum(['model', 'task']), task: TaskHandle.nullable() }),
  createdAt: Iso,
  duplicateOf: MemoryId.nullable()          // an active record with the same content exists
});

export const MemoryInput = z.strictObject({
  project: ProjectId.optional().describe(t('mcp.projectArgument')),
  query: Line(LIMITS.queryMax).optional().describe(t('memory.args.query')),
  type: z.enum(MEMORY_TYPES).optional().describe(t('memory.args.type')),
  includeArchived: z.boolean().default(false).describe(t('memory.args.includeArchived')),
  limit: z.number().int().min(1).max(LIMITS.listMax).default(30).describe(t('memory.args.limit'))
});
export const MEMORY_INPUT_KEYS = Object.freeze(['project', 'query', 'type', 'includeArchived', 'limit']);

export const MemoryOutput = z.strictObject({
  ...responseBase,
  records: z.array(MemoryRecord).max(LIMITS.listMax),
  truncated: z.boolean(),
  totals: z.record(z.enum(MEMORY_TYPES), Count),
  pending: z.array(Proposal).max(LIMITS.pendingMax),
  retentionDays: z.number().int().min(1).max(3650)
});

export const MemoryProposeInput = z.strictObject({
  project: ProjectId.optional().describe(t('mcp.projectArgument')),
  type: z.enum(MEMORY_TYPES).describe(t('memory.args.proposeType')),
  title: Line(LIMITS.titleMax).describe(t('memory.args.proposeTitle')),
  body: Text(LIMITS.bodyMax, 1).describe(t('memory.args.proposeBody')),
  tags: z.array(Tag).max(LIMITS.tagsMax).default([]).describe(t('memory.args.proposeTags')),
  task: TaskHandle.optional().describe(t('memory.args.proposeTask'))
});
export const MEMORY_PROPOSE_INPUT_KEYS = Object.freeze(['project', 'type', 'title', 'body', 'tags', 'task']);
export const MemoryProposeOutput = z.strictObject({ ...responseBase, proposal: Proposal });

// Panel-only operations. `approve`/`reject` act on a proposal; the others on records.
export const MemoryWriteInput = z.strictObject({
  project: ProjectId.optional(),
  op: z.enum(['approve', 'reject', 'add', 'update', 'archive', 'restore', 'delete']),
  proposal: ProposalId.optional(),
  record: MemoryId.optional(),
  type: z.enum(MEMORY_TYPES).optional(),
  title: Line(LIMITS.titleMax).optional(),
  body: Text(LIMITS.bodyMax).optional(),
  tags: z.array(Tag).max(LIMITS.tagsMax).optional()
});
export const MEMORY_WRITE_INPUT_KEYS = Object.freeze(['project', 'op', 'proposal', 'record', 'type', 'title', 'body', 'tags']);
export const MemoryWriteOutput = z.strictObject({ ...responseBase, op: z.string().max(20), record: MemoryRecord.nullable() });

export const ContextInput = z.strictObject({
  project: ProjectId.optional().describe(t('mcp.projectArgument')),
  purpose: Line(200).optional().describe(t('memory.args.purpose')),             // ranks records by relevance to this text
  maxBytes: z.number().int().min(1000).max(LIMITS.contextBytesMax).default(LIMITS.contextBytesDefault).describe(t('memory.args.maxBytes'))
});
export const CONTEXT_INPUT_KEYS = Object.freeze(['project', 'purpose', 'maxBytes']);

export const ContextPackage = z.strictObject({
  markdown: Text(LIMITS.contextBytesMax),
  bytes: Count,
  sources: z.array(z.strictObject({ kind: z.enum(['memory', 'task', 'graph', 'vault']), ref: z.string().max(400) })).max(200),
  truncated: z.boolean()
});
export const ContextOutput = z.strictObject({ ...responseBase, context: ContextPackage });

export const HandoffInput = z.strictObject({
  project: ProjectId.optional().describe(t('mcp.projectArgument')),
  target: z.enum(HANDOFF_TARGETS).default('generic').describe(t('memory.args.target')),
  tasks: z.array(TaskHandle).max(20).default([]).describe(t('memory.args.tasks')),
  includeMemory: z.boolean().default(true).describe(t('memory.args.includeMemory')),
  purpose: Line(200).optional().describe(t('memory.args.purpose'))
});
export const HANDOFF_INPUT_KEYS = Object.freeze(['project', 'target', 'tasks', 'includeMemory', 'purpose']);
export const HandoffOutput = z.strictObject({
  ...responseBase,
  handoff: ContextPackage.extend({ target: z.enum(HANDOFF_TARGETS), title: Line(160), fileName: z.string().regex(/^[A-Za-z0-9._-]{1,120}\.md$/) })
});

export const parseMemoryOutput = v => MemoryOutput.safeParse(v).data ?? null;
export const parseContextOutput = v => ContextOutput.safeParse(v).data ?? null;
export const parseHandoffOutput = v => HandoffOutput.safeParse(v).data ?? null;
