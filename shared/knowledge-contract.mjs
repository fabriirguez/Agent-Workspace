// Knowledge contract (v1.0, roadmap v0.4): Graphify graphs and
// Obsidian-compatible Markdown vaults. Browser-safe.
//
// Graph and vault contents are untrusted project data: they are returned as
// data (bounded, validated) and never interpreted as instructions or paths to
// follow. One project per call; nothing crosses projects.
import { z } from 'zod/v4';
import { Count, Iso, Line, ProjectId, RelativePath, TaskHandle, Text, Token, responseBase } from './common-contract.mjs';
import { t } from '../i18n/en.mjs';

export const KNOWLEDGE_TOOL = 'workspace_knowledge';
export const KNOWLEDGE_REFRESH_TOOL = 'workspace_knowledge_refresh';   // app-only
export const VAULT_TOOL = 'workspace_vault';
export const VAULT_SAVE_TOOL = 'workspace_vault_save';                 // app-only

export const GRAPH_STATES = Object.freeze(['available', 'missing', 'invalid', 'too-large', 'disabled']);
export const GRAPH_VIEWS = Object.freeze(['summary', 'search', 'node', 'path', 'dependencies', 'dependents', 'hubs', 'community']);
export const VAULT_STATES = Object.freeze(['available', 'not-configured', 'missing', 'unavailable']);
export const VAULT_VIEWS = Object.freeze(['summary', 'search', 'note', 'recent', 'tags']);
export const VAULT_DOC_KINDS = Object.freeze(['report', 'task-summary', 'decision', 'research', 'requirements', 'note']);

export const LIMITS = Object.freeze({
  graphBytesMax: 64 * 1024 * 1024,
  nodesMax: 200,           // nodes in one response
  edgesMax: 400,
  depthMax: 3,
  pathMax: 12,
  queryMax: 200,
  notesMax: 100,
  noteBytesMax: 64 * 1024,
  vaultFilesMax: 20_000,
  saveBytesMax: 64 * 1024
});

export const GraphNode = z.strictObject({
  id: z.string().min(1).max(300),
  label: Line(300),
  kind: Token.nullable(),                    // Graphify file_type (code, document, …)
  file: RelativePath.nullable(),             // source file relative to the project root
  location: z.string().max(40).nullable(),   // e.g. L12
  community: z.number().int().min(0).max(1_000_000).nullable(),
  degree: Count
});

export const GraphEdge = z.strictObject({
  source: z.string().min(1).max(300),
  target: z.string().min(1).max(300),
  relation: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
  confidence: z.string().regex(/^[A-Za-z_]{1,32}$/).nullable()
});

export const GraphStatus = z.strictObject({
  state: z.enum(GRAPH_STATES),
  generator: z.literal('graphify'),
  version: z.string().max(40).nullable(),          // installed Graphify version, if detected
  builtAt: Iso.nullable(),                         // graph.json modification time
  ageHours: z.number().min(0).nullable(),
  stale: z.boolean(),                              // older than 7 days, or sources changed since (when known)
  nodes: Count,
  edges: Count,
  communities: Count,
  refreshAvailable: z.boolean()                    // graphify installed and refresh allowed for this project
});

export const GraphSummary = z.strictObject({
  hubs: z.array(GraphNode).max(20),
  communities: z.array(z.strictObject({ id: z.number().int().min(0), label: Line(120).nullable(), size: Count })).max(50),
  kinds: z.record(z.string().max(40), Count),
  relations: z.record(z.string().max(64), Count),
  report: Text(16_384).nullable()                  // GRAPH_REPORT.md excerpt, bounded
});

export const KnowledgeInput = z.strictObject({
  project: ProjectId.optional().describe(t('mcp.projectArgument')),
  view: z.enum(GRAPH_VIEWS).default('summary').describe(t('knowledge.args.view')),
  query: Line(LIMITS.queryMax).optional().describe(t('knowledge.args.query')),        // search text, community id, or source node
  node: z.string().min(1).max(300).optional().describe(t('knowledge.args.node')),     // node id
  target: z.string().min(1).max(300).optional().describe(t('knowledge.args.target')), // path target node id
  depth: z.number().int().min(1).max(LIMITS.depthMax).default(1).describe(t('knowledge.args.depth')),
  limit: z.number().int().min(1).max(LIMITS.nodesMax).default(50).describe(t('knowledge.args.limit'))
});
export const KNOWLEDGE_INPUT_KEYS = Object.freeze(['project', 'view', 'query', 'node', 'target', 'depth', 'limit']);

export const KnowledgeOutput = z.strictObject({
  ...responseBase,
  graph: GraphStatus,
  view: z.enum(GRAPH_VIEWS),
  summary: GraphSummary.nullable(),
  nodes: z.array(GraphNode).max(LIMITS.nodesMax),
  edges: z.array(GraphEdge).max(LIMITS.edgesMax),
  path: z.array(z.string().min(1).max(300)).max(LIMITS.pathMax).nullable(),
  truncated: z.boolean()
});

export const KnowledgeRefreshInput = z.strictObject({ project: ProjectId.optional() });
export const KNOWLEDGE_REFRESH_INPUT_KEYS = Object.freeze(['project']);
export const KnowledgeRefreshOutput = z.strictObject({
  ...responseBase,
  refresh: z.strictObject({
    state: z.enum(['completed', 'failed', 'not-available', 'disabled', 'busy']),
    durationMs: z.number().int().min(0).nullable(),
    graph: GraphStatus
  })
});

// ---- Vault --------------------------------------------------------------------

export const NoteSummary = z.strictObject({
  path: RelativePath,                              // relative to the vault root
  title: Line(200),
  tags: z.array(z.string().regex(/^[A-Za-z0-9_/-]{1,60}$/)).max(20),
  modifiedAt: Iso,
  bytes: Count,
  snippet: Text(400)
});

export const Note = NoteSummary.extend({
  frontmatter: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,60}$/), Text(400)),
  content: Text(LIMITS.noteBytesMax),
  truncated: z.boolean(),
  links: z.array(RelativePath).max(200),           // resolved [[wikilinks]] and Markdown links inside the vault
  backlinks: z.array(RelativePath).max(200)
});

export const VaultStatus = z.strictObject({
  state: z.enum(VAULT_STATES),
  notes: Count,
  indexedAt: Iso.nullable(),
  writable: z.boolean(),                           // a write folder is configured
  truncated: z.boolean()                           // more files than the index bound
});

export const VaultInput = z.strictObject({
  project: ProjectId.optional().describe(t('mcp.projectArgument')),
  view: z.enum(VAULT_VIEWS).default('summary').describe(t('knowledge.args.vaultView')),
  query: Line(LIMITS.queryMax).optional().describe(t('knowledge.args.vaultQuery')),
  note: RelativePath.optional().describe(t('knowledge.args.note')),
  limit: z.number().int().min(1).max(LIMITS.notesMax).default(20).describe(t('knowledge.args.vaultLimit'))
});
export const VAULT_INPUT_KEYS = Object.freeze(['project', 'view', 'query', 'note', 'limit']);

export const VaultOutput = z.strictObject({
  ...responseBase,
  vault: VaultStatus,
  view: z.enum(VAULT_VIEWS),
  notes: z.array(NoteSummary).max(LIMITS.notesMax),
  note: Note.nullable(),
  tags: z.record(z.string().max(60), Count).nullable()
});

export const VaultSaveInput = z.strictObject({
  project: ProjectId.optional(),
  kind: z.enum(VAULT_DOC_KINDS),
  title: Line(160),
  content: Text(LIMITS.saveBytesMax, 1),
  source: TaskHandle.optional()
});
export const VAULT_SAVE_INPUT_KEYS = Object.freeze(['project', 'kind', 'title', 'content', 'source']);
export const VaultSaveOutput = z.strictObject({
  ...responseBase,
  saved: z.strictObject({ path: RelativePath, bytes: Count, createdAt: Iso })
});

export const parseKnowledgeOutput = v => KnowledgeOutput.safeParse(v).data ?? null;
export const parseVaultOutput = v => VaultOutput.safeParse(v).data ?? null;
