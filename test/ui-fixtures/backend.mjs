// Contract-valid FAKE domain tool modules for the simulated host (tests only;
// never bundled). They implement the v1.0 tool contracts (shared/*-contract.mjs)
// over in-memory state, are registered on the real MCP server through
// createServer({ toolModules }) and therefore pass its strict input and output
// validation. Every call is recorded; gates and overrides let a test hold or
// replace a single tool.
import { readFileSync } from 'node:fs';
import { WorkspaceError } from '../../core.mjs';
import * as T from '../../shared/tasks-contract.mjs';
import * as K from '../../shared/knowledge-contract.mjs';
import * as M from '../../shared/memory-contract.mjs';
import * as I from '../../shared/integrations-contract.mjs';
import * as S from '../../shared/settings-contract.mjs';
import { BUILTIN_AGENT_PROFILES, ProjectConfig } from '../../shared/workspace-contract.mjs';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const APP = Object.freeze({ name: 'agent-workspace', version: pkg.version });
export const NOW = '2026-12-13T10:00:00.000Z';
export const at = minutes => new Date(Date.parse(NOW) + minutes * 60000).toISOString();
const clone = v => structuredClone(v);

// ---- Projects -------------------------------------------------------------------

export const PROJECT_FIXTURES = Object.freeze([
  { id: 'woodland', label: 'Woodland', roots: ['Projects/woodland'], description: 'Interactive atlas.', providers: { 'claude-code': { enabled: true, dataSharing: true }, codex: { enabled: false, dataSharing: false } } },
  { id: 'airlock', label: 'Airlock Lab', roots: ['Projects/Airlock-Lab'], policy: { writeTasks: true }, providers: { 'claude-code': { enabled: true, dataSharing: true }, codex: { enabled: true, dataSharing: true } } },
  { id: 'atlas-lab', label: 'Atlas Fixture Lab', roots: ['Projects/Atlas-Fixture'], knowledge: { graphify: false, vault: 'Notes/Atlas' } },
  { id: 'smithy', label: 'Smithy', roots: ['Smithy'], active: false }
]);

/** A registry for the core tools (monitor, agents) that knows the fixture projects. */
export function registryFor(projects = PROJECT_FIXTURES, defaultProject = 'woodland') {
  const active = () => projects.filter(p => p.active !== false).map(p => ({ ...p, roots: [...p.roots] }));
  return {
    load: () => ({ source: 'file', config: { projects: active() }, revision: 'fixture' }),
    projects: active,
    allProjects: active,
    get: id => active().find(p => p.id === id) ?? null,
    defaultProject: () => defaultProject,
    agentProfiles: () => [],
    preferences: () => null,
    absoluteRoots: () => []
  };
}

// ---- Tasks ------------------------------------------------------------------------

export const TH = Object.freeze({ DONE: 'T-AAAAAAAA', APPROVAL: 'T-BBBBBBBB', FAILED: 'T-CCCCCCCC', CANCELLED: 'T-DDDDDDDD', RUNNING: 'T-EEEEEEEE' });
const NEW_HANDLES = ['T-FFFFFFFF', 'T-GGGGGGGG', 'T-HHHHHHHH', 'T-IIIIIIII', 'T-JJJJJJJJ', 'T-KKKKKKKK'];

function task(handle, over = {}) {
  return {
    handle, title: 'Fixture task', kind: 'analysis', provider: 'claude-code', profile: null, access: 'read-only', priority: 'normal',
    state: 'completed', stateReason: 'none', createdAt: at(-60), updatedAt: at(-30), startedAt: at(-50), finishedAt: at(-30),
    createdBy: 'model', dependsOn: [], resultStatus: null,
    instructions: 'Fixture instructions.', contextFrom: [], includeMemory: false, approvedAt: null,
    limits: { timeoutMinutes: 20, maxBudgetUsd: 2, maxTurns: 40 },
    session: null, revision: null, usage: { costUsd: null, durationMs: null, turns: null }, progress: [], result: null,
    ...over
  };
}

export function taskFixtures({ running = false } = {}) {
  const list = [
    task(TH.DONE, {
      title: 'Audit the parser fixture', kind: 'analysis', priority: 'normal', state: 'completed', resultStatus: 'succeeded',
      instructions: 'Read src/parser.mjs and report risky constructs.', session: 'S-AAAAAA',
      revision: { commit: '0123456789abcdef0123456789abcdef01234567', branch: 'main' },
      usage: { costUsd: 0.42, durationMs: 81500, turns: 12 },
      progress: [{ at: at(-55), event: 'queued' }, { at: at(-50), event: 'started' }, { at: at(-30), event: 'completed' }],
      result: {
        status: 'succeeded', summary: 'The parser is **mostly safe**. Two findings.', truncated: false,
        findings: [
          { title: 'Unbounded recursion in parseList', detail: 'Deeply nested input can exhaust the stack.', severity: 'high', evidence: [{ file: 'src/parser.mjs', lines: 'L10-L20', verified: true }] },
          { title: 'Outdated design note', detail: 'The design note mentions a removed flag.', severity: 'low', evidence: [{ file: 'docs/missing-note.md', lines: null, verified: false }] }
        ]
      }
    }),
    task(TH.APPROVAL, {
      title: 'Refactor the loader fixture', kind: 'implementation', access: 'write', priority: 'high', state: 'awaiting-approval', stateReason: 'approval-required',
      createdBy: 'panel', startedAt: null, finishedAt: null, updatedAt: at(-20), createdAt: at(-21), instructions: 'Split loader.mjs into two modules.', dependsOn: [TH.DONE]
    }),
    task(TH.FAILED, {
      title: 'Research caching fixture', kind: 'research', priority: 'low', state: 'failed', stateReason: 'policy-denied', provider: 'codex',
      updatedAt: at(-10), createdAt: at(-15), startedAt: null, finishedAt: at(-10), resultStatus: null
    }),
    task(TH.CANCELLED, { title: 'Review the API fixture', kind: 'review', priority: 'urgent', state: 'cancelled', stateReason: 'cancelled-by-request', updatedAt: at(-40), createdAt: at(-45), finishedAt: at(-40) })
  ];
  if (running) list.push(task(TH.RUNNING, { title: 'Running scan fixture', state: 'running', startedAt: at(-2), finishedAt: null, updatedAt: at(-1), createdAt: at(-3), progress: [{ at: at(-2), event: 'started' }] }));
  return list;
}

const summaryOf = t => Object.fromEntries(Object.keys(T.TaskSummary.shape).map(k => [k, t[k]]));

// ---- Knowledge -----------------------------------------------------------------------

function node(id, label, over = {}) {
  return { id, label, kind: 'code', file: `src/${label}`, location: 'L1', community: 0, degree: 0, ...over };
}

export function graphFixture({ big = false } = {}) {
  if (big) {
    const nodes = Array.from({ length: K.LIMITS.nodesMax }, (_, i) => node(`big${i}`, `module-${i}.mjs`, { community: i % 9 }));
    const edges = [];
    for (let i = 0; i < K.LIMITS.edgesMax; i++) edges.push({ source: `big${i % 200}`, target: `big${(i * 7 + 3) % 200}`, relation: 'imports', confidence: null });
    return { nodes, edges: edges.filter(e => e.source !== e.target) };
  }
  const nodes = [
    node('n-parser', 'parser.mjs', { community: 0 }), node('n-lexer', 'lexer.mjs', { community: 0 }), node('n-ast', 'ast.mjs', { community: 0 }),
    node('n-loader', 'loader.mjs', { community: 1 }), node('n-cache', 'cache.mjs', { community: 1 }), node('n-fs', 'fs-utils.mjs', { community: 1 }),
    node('n-cli', 'cli.mjs', { community: 2 }), node('n-docs', 'README.md', { kind: 'document', file: 'README.md', community: 2, location: null }),
    node('n-isolated', 'orphan.mjs', { community: null })
  ];
  const edges = [
    ['n-cli', 'n-loader', 'imports'], ['n-loader', 'n-parser', 'imports'], ['n-parser', 'n-lexer', 'imports'], ['n-parser', 'n-ast', 'imports'],
    ['n-loader', 'n-cache', 'imports'], ['n-cache', 'n-fs', 'calls'], ['n-docs', 'n-cli', 'references']
  ].map(([source, target, relation]) => ({ source, target, relation, confidence: relation === 'calls' ? 'INFERRED' : 'EXTRACTED' }));
  for (const n of nodes) n.degree = edges.filter(e => e.source === n.id || e.target === n.id).length;
  return { nodes, edges };
}

// ---- Vault -----------------------------------------------------------------------------

export const EVIL_NOTE = 'Inbox/Untrusted.md';
export function vaultFixture() {
  const notes = [
    { path: 'Plan.md', title: 'Plan', tags: ['plan'], modifiedAt: at(-5), content: '# Plan\n\nSee [[Decisions]] and [the inbox](Inbox/Untrusted.md).\n\n- First step\n- Second step\n\nExternal: [site](https://example.com/x)\n', frontmatter: { status: 'draft' }, links: ['Decisions.md', EVIL_NOTE], backlinks: [] },
    { path: 'Decisions.md', title: 'Decisions', tags: ['decision', 'plan'], modifiedAt: at(-50), content: '## Decisions\n\n1. Use **SQLite**.\n2. Keep `cache.mjs` small.\n', frontmatter: {}, links: [], backlinks: ['Plan.md'] },
    {
      path: EVIL_NOTE, title: 'Untrusted', tags: ['inbox'], modifiedAt: at(-1),
      content: '<script>window.__pwned = true</script>\n\n<img src="x" onerror="window.__pwned = true">\n\nA [click](javascript:window.__pwned=1) link and <b>bold html</b>.\n\n```\n<iframe src="https://evil.example"></iframe>\n```\n',
      frontmatter: {}, links: [], backlinks: ['Plan.md']
    }
  ];
  return notes.map(n => ({ ...n, bytes: Buffer.byteLength(n.content), snippet: n.content.slice(0, 80).replace(/\n/g, ' '), truncated: false }));
}

// ---- Memory ------------------------------------------------------------------------------

export const MH = Object.freeze({ DECISION: 'M-AAAAAAAA', OBJECTIVE: 'M-BBBBBBBB', ARCHIVED: 'M-CCCCCCCC', PROPOSAL: 'P-AAAAAAAA', DUPLICATE: 'P-BBBBBBBB' });
const NEW_MEMORY = ['M-DDDDDDDD', 'M-EEEEEEEE', 'M-FFFFFFFF', 'M-GGGGGGGG'];
const NEW_PROPOSALS = ['P-CCCCCCCC', 'P-DDDDDDDD', 'P-EEEEEEEE'];

export function memoryFixture() {
  const record = (id, over) => ({ id, type: 'decision', title: 'Fixture record', body: 'Body.', tags: [], source: { kind: 'panel', task: null }, status: 'active', createdAt: at(-100), updatedAt: at(-90), ...over });
  return {
    records: [
      record(MH.DECISION, { title: 'Use SQLite for the fixture cache', body: 'Chosen for **simplicity**.', tags: ['storage'] }),
      record(MH.OBJECTIVE, { type: 'objective', title: 'Ship the fixture release', source: { kind: 'model', task: null } }),
      record(MH.ARCHIVED, { type: 'issue', title: 'Old fixture issue', status: 'archived' })
    ],
    proposals: [
      { id: MH.PROPOSAL, type: 'task-summary', title: 'Parser audit fixture summary', body: 'Two findings; see the task.', tags: ['parser'], source: { kind: 'task', task: TH.DONE }, createdAt: at(-25), duplicateOf: null },
      { id: MH.DUPLICATE, type: 'decision', title: 'Use SQLite again', body: 'Same as before.', tags: [], source: { kind: 'model', task: null }, createdAt: at(-24), duplicateOf: MH.DECISION }
    ]
  };
}

// ---- Integrations ------------------------------------------------------------------------

export function providerFixtures() {
  const p = (id, label, state, capabilities, reason, version = null, projectsEnabled = 0) => ({ id, label, state, version, capabilities, reason, projectsEnabled, checkedAt: at(-1) });
  return [
    p('claude-code', 'Claude Code', 'connected', ['execute', 'review', 'observe', 'cancel', 'structured-output'], 'cli_authenticated', '2.1.3', 3),
    p('codex', 'Codex', 'requires-authorization', ['execute', 'review', 'structured-output'], 'login_required', '0.9.0', 1),
    p('trae', 'TRAE', 'limited', ['observe', 'handoff'], 'handoff_only'),
    p('chatgpt', 'ChatGPT', 'limited', ['handoff'], 'handoff_only'),
    p('graphify', 'Graphify', 'available', ['knowledge'], 'installed', '0.4.1'),
    p('obsidian', 'Obsidian', 'unavailable', [], 'not_installed')
  ];
}

// ---- Backend ----------------------------------------------------------------------------

/**
 * createBackend({ tools, running, bigGraph, overrides, gates, projects, defaultProject, ... })
 * - tools: only these tool names are registered (default: all).
 * - overrides[name](args, backend): replaces a handler.
 * - gates[name]: a promise each call of that tool awaits first.
 */
export function createBackend({
  tools = null, running = false, bigGraph = false, overrides = {}, gates = {}, projects = PROJECT_FIXTURES, defaultProject = 'woodland',
  graphState = 'available', refreshAvailable = true, vaultState = 'available', preferences = null, registry = 'file', revision = 'rev-1'
} = {}) {
  const calls = [];
  const state = {
    tasks: { woodland: taskFixtures({ running }) },
    graph: graphFixture({ big: bigGraph }),
    graphStale: true,
    notes: vaultFixture(),
    memory: { woodland: memoryFixture() },
    providers: providerFixtures(),
    projects: projects.map(p => ({ ...ProjectConfig.parse(p), rootsPresent: p.roots.map((_, i) => i === 0 && p.id !== 'atlas-lab') })),
    profiles: clone(BUILTIN_AGENT_PROFILES),
    preferences: preferences ?? { theme: 'system', autoRefresh: true, refreshSeconds: 10, defaultProject },
    registry,
    revision,
    newHandles: [...NEW_HANDLES],
    newMemory: [...NEW_MEMORY],
    newProposals: [...NEW_PROPOSALS]
  };
  const base = project => ({ project, projectLabel: state.projects.find(p => p.id === project)?.label ?? project, observedAt: NOW, app: APP });
  const projectOf = args => args.project ?? defaultProject;
  const tasksOf = project => (state.tasks[project] ??= []);
  const memoryOf = project => (state.memory[project] ??= { records: [], proposals: [] });
  const findTask = (project, handle) => {
    const t = tasksOf(project).find(x => x.handle === handle);
    if (!t) throw new WorkspaceError('errors.invalidArguments');
    return t;
  };

  const counts = list => Object.fromEntries(T.TASK_STATES.map(s => [s, list.filter(t => t.state === s).length]));
  const graphStatus = () => ({
    state: graphState, generator: 'graphify', version: '0.4.1', builtAt: graphState === 'available' ? at(-60 * 200) : null,
    ageHours: graphState === 'available' ? (state.graphStale ? 200 : 0.1) : null, stale: graphState === 'available' && state.graphStale,
    nodes: state.graph.nodes.length, edges: state.graph.edges.length, communities: new Set(state.graph.nodes.map(n => n.community).filter(c => c !== null)).size,
    refreshAvailable
  });

  function graphView(args) {
    const { nodes, edges } = state.graph;
    const byId = new Map(nodes.map(n => [n.id, n]));
    const out = { view: args.view, summary: null, nodes: [], edges: [], path: null, truncated: false };
    const sub = ids => {
      const set = new Set(ids);
      out.nodes = nodes.filter(n => set.has(n.id)).slice(0, K.LIMITS.nodesMax);
      const kept = new Set(out.nodes.map(n => n.id));
      out.edges = edges.filter(e => kept.has(e.source) && kept.has(e.target)).slice(0, K.LIMITS.edgesMax);
    };
    const walk = (start, dir, depth) => {
      const seen = new Set([start]);
      let frontier = [start];
      for (let d = 0; d < depth; d++) {
        const next = [];
        for (const id of frontier) for (const e of edges) {
          const other = dir === 'out' ? (e.source === id ? e.target : null) : dir === 'in' ? (e.target === id ? e.source : null) : e.source === id ? e.target : e.target === id ? e.source : null;
          if (other && !seen.has(other)) { seen.add(other); next.push(other); }
        }
        frontier = next;
      }
      return [...seen];
    };
    if (graphState !== 'available') return out;
    switch (args.view) {
      case 'summary': {
        const hubs = [...nodes].sort((a, b) => b.degree - a.degree).slice(0, 5);
        const communities = [...new Set(nodes.map(n => n.community).filter(c => c !== null))].slice(0, 50).map(id => ({ id, label: id === 0 ? 'Parsing' : null, size: nodes.filter(n => n.community === id).length }));
        const kinds = {};
        for (const n of nodes) kinds[n.kind] = (kinds[n.kind] ?? 0) + 1;
        const relations = {};
        for (const e of edges) relations[e.relation] = (relations[e.relation] ?? 0) + 1;
        out.summary = { hubs, communities, kinds, relations, report: '# Graph report\n\n- **parser.mjs** is a hub.\n- <script>window.__pwned = true</script> is shown as text.\n' };
        break;
      }
      case 'search': sub(nodes.filter(n => n.label.toLowerCase().includes((args.query ?? '').toLowerCase())).map(n => n.id)); out.edges = []; break;
      case 'hubs': sub([...nodes].sort((a, b) => b.degree - a.degree).slice(0, args.limit).map(n => n.id)); break;
      case 'community': sub(nodes.filter(n => String(n.community) === String(args.query)).map(n => n.id)); break;
      case 'node': if (byId.has(args.node)) sub(walk(args.node, 'both', args.depth)); break;
      case 'dependencies': if (byId.has(args.node)) sub(walk(args.node, 'out', args.depth)); break;
      case 'dependents': if (byId.has(args.node)) sub(walk(args.node, 'in', args.depth)); break;
      case 'path': {
        if (!byId.has(args.node) || !byId.has(args.target)) break;
        const prev = new Map([[args.node, null]]);
        const queue = [args.node];
        while (queue.length) {
          const id = queue.shift();
          if (id === args.target) break;
          for (const e of edges) {
            const other = e.source === id ? e.target : e.target === id ? e.source : null;
            if (other && !prev.has(other)) { prev.set(other, id); queue.push(other); }
          }
        }
        if (!prev.has(args.target)) break;
        const path = [];
        for (let id = args.target; id !== null; id = prev.get(id)) path.unshift(id);
        out.path = path;
        sub(path);
        break;
      }
      default:
    }
    return out;
  }

  const noteSummary = n => ({ path: n.path, title: n.title, tags: n.tags, modifiedAt: n.modifiedAt, bytes: n.bytes, snippet: n.snippet });
  const vaultStatus = () => ({ state: vaultState, notes: vaultState === 'available' ? state.notes.length : 0, indexedAt: vaultState === 'available' ? at(-1) : null, writable: vaultState === 'available', truncated: false });

  function memoryOutput(project, args) {
    const m = memoryOf(project);
    let records = m.records.filter(r => args.includeArchived || r.status === 'active');
    if (args.type) records = records.filter(r => r.type === args.type);
    if (args.query) records = records.filter(r => `${r.title} ${r.body}`.toLowerCase().includes(args.query.toLowerCase()));
    const totals = Object.fromEntries(M.MEMORY_TYPES.map(x => [x, m.records.filter(r => r.status === 'active' && r.type === x).length]));
    return { ...base(project), records: records.slice(0, args.limit), truncated: records.length > args.limit, totals, pending: m.proposals, retentionDays: 365 };
  }

  function settingsOutput() {
    return {
      observedAt: NOW, app: APP, registry: state.registry, revision: state.registry === 'invalid' ? null : state.revision,
      projects: state.projects, agentProfiles: state.profiles, preferences: state.preferences, adminCommand: 'node admin/cli.mjs policy'
    };
  }

  const bumpRevision = () => { state.revision = `rev-${Number(state.revision.split('-')[1] ?? 0) + 1}`; };

  const handlers = {
    [S.PROJECTS_TOOL]: args => ({
      observedAt: NOW, app: APP, defaultProject: state.preferences.defaultProject, registry: state.registry,
      projects: state.projects.filter(p => args.includeInactive || p.active).map(p => ({
        id: p.id, label: p.label, active: p.active, description: p.description, roots: p.roots.length, rootsPresent: p.rootsPresent.filter(Boolean).length,
        graphify: p.knowledge.graphify, vault: p.knowledge.vault !== null, readOnlyTasks: p.policy.readOnlyTasks, writeTasks: p.policy.writeTasks,
        providers: { 'claude-code': p.providers['claude-code'].enabled, codex: p.providers.codex.enabled }
      }))
    }),
    [S.SETTINGS_TOOL]: () => settingsOutput(),
    [S.SETTINGS_UPDATE_TOOL]: args => {
      if (state.registry === 'invalid' || args.revision !== state.revision) throw new Error('revision conflict');
      const c = args.change;
      if (c.kind === 'preferences') state.preferences = { ...state.preferences, ...c.preferences };
      else if (c.kind === 'project-add') state.projects.push({ ...ProjectConfig.parse({ id: c.project.id, label: c.project.label, roots: c.project.roots, description: c.project.description ?? '' }), rootsPresent: c.project.roots.map(() => false) });
      else if (c.kind === 'project-update') {
        const p = state.projects.find(x => x.id === c.project.id);
        if (!p) throw new WorkspaceError('errors.projectNotAllowed');
        for (const k of ['label', 'description', 'roots', 'active']) if (c.project[k] !== undefined) p[k] = c.project[k];
        if (c.project.roots) p.rootsPresent = c.project.roots.map(() => true);
        if (c.project.graphify !== undefined) p.knowledge.graphify = c.project.graphify;
        if (c.project.vault !== undefined) p.knowledge.vault = c.project.vault;
        if (c.project.limits) Object.assign(p.policy, c.project.limits);
        if (c.project.retentionDays !== undefined) p.memory.retentionDays = c.project.retentionDays;
      } else if (c.kind === 'profile-upsert') {
        const i = state.profiles.findIndex(p => p.id === c.profile.id);
        if (i >= 0) state.profiles[i] = c.profile; else state.profiles.push(c.profile);
      } else if (c.kind === 'profile-remove') state.profiles = state.profiles.filter(p => p.id !== c.id);
      bumpRevision();
      return settingsOutput();
    },
    [S.EXPORT_TOOL]: args => {
      const bundle = {
        format: S.BUNDLE_FORMAT, version: S.BUNDLE_VERSION, exportedAt: NOW, app: APP, scopes: args.scopes,
        agentProfiles: args.scopes.includes('profiles') ? state.profiles : [], preferences: args.scopes.includes('preferences') ? state.preferences : null,
        projectTemplates: [], memory: args.scopes.includes('memory') ? memoryOf(args.project ?? defaultProject).records : null
      };
      return { observedAt: NOW, app: APP, bundle, fileName: 'agent-workspace-export.json', bytes: JSON.stringify(bundle).length };
    },
    [S.IMPORT_TOOL]: args => {
      const b = args.bundle;
      const valid = Boolean(b && typeof b === 'object' && b.format === S.BUNDLE_FORMAT && b.version === S.BUNDLE_VERSION);
      const changes = { profiles: valid ? (b.agentProfiles ?? []).length : 0, preferences: Boolean(valid && b.preferences), projectTemplates: 0, memory: valid && Array.isArray(b.memory) ? b.memory.length : 0 };
      if (args.mode === 'apply') {
        if (!valid || args.revision !== state.revision) throw new Error('cannot apply');
        bumpRevision();
      }
      return { observedAt: NOW, app: APP, valid, problems: valid ? [] : ['The bundle format is not agent-workspace-bundle.'], changes, applied: args.mode === 'apply' && valid, revision: state.revision };
    },

    [T.TASKS_TOOL]: args => {
      const project = projectOf(args);
      const list = tasksOf(project).filter(t => !args.state || t.state === args.state);
      return {
        ...base(project), tasks: list.slice(0, args.limit).map(summaryOf), truncated: list.length > args.limit, counts: counts(tasksOf(project)),
        scheduler: { running: list.filter(t => t.state === 'running').length, queued: list.filter(t => t.state === 'queued').length, slots: 2, executionAvailable: true }
      };
    },
    [T.TASK_DETAIL_TOOL]: args => ({ ...base(projectOf(args)), task: findTask(projectOf(args), args.task) }),
    [T.TASK_CREATE_TOOL]: args => {
      const project = projectOf(args);
      const write = args.access === 'write';
      const created = task(state.newHandles.shift(), {
        title: args.title, instructions: args.instructions, kind: args.kind, provider: args.provider ?? 'claude-code', profile: args.profile ?? null, access: args.access,
        priority: args.priority, dependsOn: args.dependsOn, contextFrom: args.contextFrom, includeMemory: args.includeMemory, createdBy: 'panel',
        state: write ? 'awaiting-approval' : 'completed', stateReason: write ? 'approval-required' : 'none', createdAt: NOW, updatedAt: NOW,
        startedAt: write ? null : NOW, finishedAt: write ? null : NOW, resultStatus: write ? null : 'partial',
        result: write ? null : { status: 'partial', summary: 'Created by the fixture.', findings: [], truncated: false }
      });
      tasksOf(project).unshift(created);
      return { ...base(project), task: created };
    },
    [T.TASK_CANCEL_TOOL]: args => {
      const t = findTask(projectOf(args), args.task);
      Object.assign(t, { state: 'cancelled', stateReason: 'cancelled-by-request', updatedAt: at(1), finishedAt: at(1) });
      return { ...base(projectOf(args)), task: t };
    },
    [T.TASK_DECIDE_TOOL]: args => {
      const t = findTask(projectOf(args), args.task);
      if (args.decision === 'approve') Object.assign(t, { state: 'completed', stateReason: 'approved', approvedAt: at(1), updatedAt: at(2), startedAt: at(1), finishedAt: at(2), resultStatus: 'succeeded', result: { status: 'succeeded', summary: 'Approved and done.', findings: [], truncated: false } });
      else Object.assign(t, { state: 'rejected', stateReason: 'rejected-by-owner', updatedAt: at(1), finishedAt: at(1) });
      return { ...base(projectOf(args)), task: t };
    },
    [T.REPORT_TOOL]: args => {
      const project = projectOf(args);
      const sections = args.tasks.map(h => findTask(project, h)).map(t => ({ task: t.handle, title: t.title, provider: t.provider, state: t.state, revision: t.revision, result: t.result }));
      const title = args.title ?? 'Fixture report';
      return { ...base(project), report: { title, generatedAt: NOW, sections, markdown: `# ${title}\n\n${sections.map(s => `## ${s.title}\n\n${s.result?.summary ?? ''}`).join('\n\n')}\n` } };
    },

    [K.KNOWLEDGE_TOOL]: args => ({ ...base(projectOf(args)), graph: graphStatus(), ...graphView(args) }),
    [K.KNOWLEDGE_REFRESH_TOOL]: args => {
      state.graphStale = false;
      return { ...base(projectOf(args)), refresh: { state: 'completed', durationMs: 1200, graph: graphStatus() } };
    },
    [K.VAULT_TOOL]: args => {
      const out = { ...base(projectOf(args)), vault: vaultStatus(), view: args.view, notes: [], note: null, tags: null };
      if (vaultState !== 'available') return out;
      const sorted = [...state.notes].sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
      if (args.view === 'summary' || args.view === 'recent') out.notes = sorted.slice(0, args.limit).map(noteSummary);
      else if (args.view === 'search') {
        const q = (args.query ?? '').toLowerCase();
        out.notes = state.notes.filter(n => (q.startsWith('#') ? n.tags.includes(q.slice(1)) : `${n.title} ${n.content}`.toLowerCase().includes(q))).map(noteSummary);
      } else if (args.view === 'tags') {
        out.tags = {};
        for (const n of state.notes) for (const tag of n.tags) out.tags[tag] = (out.tags[tag] ?? 0) + 1;
      } else if (args.view === 'note') {
        const n = state.notes.find(x => x.path === args.note);
        out.note = n ? { ...noteSummary(n), frontmatter: n.frontmatter, content: n.content, truncated: n.truncated, links: n.links, backlinks: n.backlinks } : null;
      }
      return out;
    },
    [K.VAULT_SAVE_TOOL]: args => ({ ...base(projectOf(args)), saved: { path: `Agent Workspace/2026-12-13 ${args.title.replace(/[^A-Za-z0-9 ]/g, '')}.md`, bytes: Buffer.byteLength(args.content), createdAt: NOW } }),

    [M.MEMORY_TOOL]: args => memoryOutput(projectOf(args), args),
    [M.MEMORY_PROPOSE_TOOL]: args => {
      const m = memoryOf(projectOf(args));
      const proposal = { id: state.newProposals.shift(), type: args.type, title: args.title, body: args.body, tags: args.tags, source: { kind: args.task ? 'task' : 'model', task: args.task ?? null }, createdAt: NOW, duplicateOf: null };
      m.proposals.push(proposal);
      return { ...base(projectOf(args)), proposal };
    },
    [M.MEMORY_WRITE_TOOL]: args => {
      const project = projectOf(args);
      const m = memoryOf(project);
      let record = null;
      const find = () => { const r = m.records.find(x => x.id === args.record); if (!r) throw new WorkspaceError('errors.invalidArguments'); return r; };
      switch (args.op) {
        case 'approve': {
          const p = m.proposals.find(x => x.id === args.proposal);
          if (!p) throw new WorkspaceError('errors.invalidArguments');
          m.proposals = m.proposals.filter(x => x !== p);
          record = { id: state.newMemory.shift(), type: p.type, title: p.title, body: p.body, tags: p.tags, source: { kind: p.source.kind, task: p.source.task }, status: 'active', createdAt: NOW, updatedAt: NOW };
          m.records.unshift(record);
          break;
        }
        case 'reject': m.proposals = m.proposals.filter(x => x.id !== args.proposal); break;
        case 'add':
          record = { id: state.newMemory.shift(), type: args.type, title: args.title, body: args.body, tags: args.tags ?? [], source: { kind: 'panel', task: null }, status: 'active', createdAt: NOW, updatedAt: NOW };
          m.records.unshift(record);
          break;
        case 'update': record = Object.assign(find(), { type: args.type, title: args.title, body: args.body, tags: args.tags ?? [], updatedAt: at(1) }); break;
        case 'archive': record = Object.assign(find(), { status: 'archived', updatedAt: at(1) }); break;
        case 'restore': record = Object.assign(find(), { status: 'active', updatedAt: at(1) }); break;
        case 'delete': find(); m.records = m.records.filter(x => x.id !== args.record); break;
        default:
      }
      return { ...base(project), op: args.op, record };
    },
    [M.CONTEXT_TOOL]: args => {
      const markdown = `# Context\n\n${memoryOf(projectOf(args)).records.filter(r => r.status === 'active').map(r => `- ${r.title}`).join('\n')}\n`;
      return { ...base(projectOf(args)), context: { markdown, bytes: Buffer.byteLength(markdown), sources: [{ kind: 'memory', ref: MH.DECISION }], truncated: false } };
    },
    [M.HANDOFF_TOOL]: args => {
      const markdown = `# Handoff for ${args.target}\n\nTasks: ${args.tasks.join(', ') || 'none'}\n`;
      return { ...base(projectOf(args)), handoff: { markdown, bytes: Buffer.byteLength(markdown), sources: args.tasks.map(ref => ({ kind: 'task', ref })), truncated: false, target: args.target, title: 'Fixture handoff', fileName: `handoff-${args.target}.md` } };
    },

    [I.INTEGRATIONS_TOOL]: () => ({ observedAt: NOW, app: APP, providers: state.providers })
  };

  const defs = [
    [S.PROJECTS_TOOL, S.ProjectsInput, S.PROJECTS_INPUT_KEYS, S.ProjectsOutput, ['model', 'app']],
    [S.SETTINGS_TOOL, S.SettingsInput, S.SETTINGS_INPUT_KEYS, S.SettingsOutput, ['app']],
    [S.SETTINGS_UPDATE_TOOL, S.SettingsUpdateInput, S.SETTINGS_UPDATE_INPUT_KEYS, S.SettingsUpdateOutput, ['app']],
    [S.EXPORT_TOOL, S.ExportInput, S.EXPORT_INPUT_KEYS, S.ExportOutput, ['app']],
    [S.IMPORT_TOOL, S.ImportInput, S.IMPORT_INPUT_KEYS, S.ImportOutput, ['app']],
    [T.TASKS_TOOL, T.TasksInput, T.TASKS_INPUT_KEYS, T.TasksOutput, ['model', 'app']],
    [T.TASK_DETAIL_TOOL, T.TaskRefInput, T.TASK_REF_INPUT_KEYS, T.TaskOutput, ['model', 'app']],
    [T.TASK_CREATE_TOOL, T.TaskCreateInput, T.TASK_CREATE_INPUT_KEYS, T.TaskOutput, ['model', 'app']],
    [T.TASK_CANCEL_TOOL, T.TaskRefInput, T.TASK_REF_INPUT_KEYS, T.TaskOutput, ['model', 'app']],
    [T.TASK_DECIDE_TOOL, T.TaskDecideInput, T.TASK_DECIDE_INPUT_KEYS, T.TaskOutput, ['app']],
    [T.REPORT_TOOL, T.ReportInput, T.REPORT_INPUT_KEYS, T.ReportOutput, ['model', 'app']],
    [K.KNOWLEDGE_TOOL, K.KnowledgeInput, K.KNOWLEDGE_INPUT_KEYS, K.KnowledgeOutput, ['model', 'app']],
    [K.KNOWLEDGE_REFRESH_TOOL, K.KnowledgeRefreshInput, K.KNOWLEDGE_REFRESH_INPUT_KEYS, K.KnowledgeRefreshOutput, ['app']],
    [K.VAULT_TOOL, K.VaultInput, K.VAULT_INPUT_KEYS, K.VaultOutput, ['model', 'app']],
    [K.VAULT_SAVE_TOOL, K.VaultSaveInput, K.VAULT_SAVE_INPUT_KEYS, K.VaultSaveOutput, ['app']],
    [M.MEMORY_TOOL, M.MemoryInput, M.MEMORY_INPUT_KEYS, M.MemoryOutput, ['model', 'app']],
    [M.MEMORY_PROPOSE_TOOL, M.MemoryProposeInput, M.MEMORY_PROPOSE_INPUT_KEYS, M.MemoryProposeOutput, ['model', 'app']],
    [M.MEMORY_WRITE_TOOL, M.MemoryWriteInput, M.MEMORY_WRITE_INPUT_KEYS, M.MemoryWriteOutput, ['app']],
    [M.CONTEXT_TOOL, M.ContextInput, M.CONTEXT_INPUT_KEYS, M.ContextOutput, ['model', 'app']],
    [M.HANDOFF_TOOL, M.HandoffInput, M.HANDOFF_INPUT_KEYS, M.HandoffOutput, ['model', 'app']],
    [I.INTEGRATIONS_TOOL, I.IntegrationsInput, I.INTEGRATIONS_INPUT_KEYS, I.IntegrationsOutput, ['model', 'app']]
  ];

  const backend = { calls, state, named: name => calls.filter(c => c.name === name) };
  const definitions = defs.filter(([name]) => !tools || tools.includes(name)).map(([name, input, inputKeys, output, visibility]) => ({
    name, title: name, description: name, input, inputKeys, output, visibility,
    readOnly: !visibility.every(v => v === 'app'), destructive: false,
    handler: async (args, { signal }) => {
      calls.push({ name, args: clone(args), signal });
      if (gates[name]) await gates[name];
      if (overrides[name]) return overrides[name](args, backend);
      return clone(handlers[name](args));
    }
  }));
  backend.modules = [() => definitions];
  backend.appOnly = defs.filter(([, , , , v]) => v.length === 1 && v[0] === 'app').map(([name]) => name);
  return backend;
}
