// Agent hierarchy reader behind workspace_agents and workspace_agent_detail.
//
// Reads one project's event log through an EventStore (incremental, bounded),
// projects it with buildHierarchy and maps the result to the agents contract
// (shared/agents-contract.mjs): display handles instead of pseudonyms,
// ordinal labels, windowing and truncation. Read-only; it never creates the
// data directory, a key or any file.
//
// Each MCP server process has its own reader and read model; Claude Desktop
// may run several server processes, which all read the same log safely.
import { LIMITS } from '../shared/agents-contract.mjs';
import { WorkspaceError } from '../core.mjs';
import { t } from '../i18n/en.mjs';
import { defaultDataDir, readKey } from './layout.mjs';
import { EventStore, StoreUnavailableError } from './store.mjs';
import { buildHierarchy } from './projection.mjs';
import { assignHandles } from './handles.mjs';
import { createLiveness } from './liveness.mjs';
import { pseudonymizer } from './normalize.mjs';

const emptyCounts = () => ({ sessions: 0, agents: 0, running: 0, verifiedEdges: 0, membershipOnly: 0, unknownParents: 0, inferredStates: 0 });

function checkSignal(signal) {
  if (signal?.aborted) throw new WorkspaceError('errors.cancelled');
}

export function createAgentReader({
  dataDir = defaultDataDir(),
  liveness = createLiveness(),
  now = () => Date.now(),
  storeOptions = {},
  // (project) => Map<session pseudonym, task handle> of sessions launched by
  // Agent Workspace tasks (v1.0); absent: every session is external.
  taskSessions = null
} = {}) {
  const stores = new Map();
  const cache = new Map(); // project -> { version, liveKey, at, model }

  const storeFor = project => {
    if (!stores.has(project)) stores.set(project, new EventStore({ data: dataDir, project, now: () => new Date(now()), ...storeOptions }));
    return stores.get(project);
  };

  async function livenessFor(project) {
    const rows = await liveness.snapshot();
    if (rows === null) return null;
    const key = readKey(dataDir, project);
    if (!key) return { running: new Map() };
    const pseudo = pseudonymizer(key);
    return { running: new Map(rows.map(r => [pseudo('s', r.sessionId), { kind: r.kind }])) };
  }

  /** Builds (or reuses) the full projection of a project with handles and labels. */
  async function model(project, signal) {
    let snapshot;
    try {
      snapshot = await storeFor(project).refresh();
    } catch (e) {
      if (e instanceof StoreUnavailableError) return { state: 'unavailable' };
      throw e;
    }
    checkSignal(signal);
    if (!snapshot.present || snapshot.records.length === 0) {
      return { state: 'no-data', malformed: snapshot.malformed, truncated: snapshot.truncated };
    }
    const live = await livenessFor(project);
    checkSignal(signal);
    const at = now();
    const liveKey = live === null ? 'none' : [...live.running.entries()].map(([k, v]) => `${k}:${v.kind}`).sort().join(',');
    const cached = cache.get(project);
    // The projection depends on the records, liveness and (for the liveness
    // grace period) the time; reuse it within one second for identical inputs.
    if (cached && cached.version === snapshot.version && cached.liveKey === liveKey && at - cached.at < 1000) return cached.model;

    const h = buildHierarchy(snapshot.records, { liveness: live, now: at });
    const sessionHandles = assignHandles('S', h.sessions.map(s => s.id));
    const agentHandles = assignHandles('A', [...h.agents.keys()]);
    h.sessions.forEach((s, i) => {
      s.handle = sessionHandles.get(s.id);
      s.label = t('engine.sessionLabel', { n: i + 1 });
      s.agentIds.forEach((id, j) => {
        const a = h.agents.get(id);
        a.handle = agentHandles.get(id);
        a.label = t('engine.agentLabel', { n: j + 1 });
      });
    });
    for (const a of h.agents.values()) {
      a.parentHandle = a.parent.kind === 'agent' ? agentHandles.get(a.parent.id) : null;
    }
    const result = {
      state: 'ok',
      liveness: live !== null,
      malformed: snapshot.malformed,
      truncated: snapshot.truncated,
      h,
      sessionHandles,
      agentHandles
    };
    cache.set(project, { version: snapshot.version, liveKey, at, model: result });
    return result;
  }

  const agentNode = a => ({
    handle: a.handle,
    label: a.label,
    type: a.type,
    category: a.category,
    background: a.background,
    parent: { kind: a.parent.kind, handle: a.parentHandle, provenance: a.parent.provenance, conflict: a.parent.conflict },
    state: a.state,
    startedAt: a.startedAt,
    stoppedAt: a.stoppedAt,
    lastEventAt: a.lastAt,
    starts: a.starts,
    stops: a.stops,
    resumptions: a.resumptions,
    resumeRequests: a.resumeRequests,
    ambiguousStarts: a.ambiguousStarts,
    launchStatus: a.launchStatus,
    launchFailed: a.launchFailed
  });

  const activityItem = (m, x) => ({
    at: x.at,
    kind: x.kind,
    provenance: x.provenance,
    session: m.sessionHandles.get(x.session),
    agent: x.agent ? m.agentHandles.get(x.agent) ?? null : null,
    child: x.child ? m.agentHandles.get(x.child) ?? null : null,
    background: x.background,
    status: x.status
  });

  return {
    async agents(project, { windowHours = LIMITS.windowHoursDefault, signal } = {}) {
      checkSignal(signal);
      const observedAt = new Date(now()).toISOString();
      const base = { project, windowHours, observedAt, sessionsTruncated: false, activityTruncated: false };
      const m = await model(project, signal);
      if (m.state !== 'ok') {
        return {
          ...base,
          engine: { state: m.state, liveness: 'unavailable', malformedRecords: m.malformed ?? 0, truncated: m.truncated ?? false },
          counts: emptyCounts(),
          sessions: [],
          activity: []
        };
      }
      const cutoff = now() - windowHours * 3_600_000;
      const inWindow = m.h.sessions.filter(s => s.lastT >= cutoff).sort((x, y) => y.lastT - x.lastT || (x.id < y.id ? -1 : 1));
      const counts = emptyCounts();
      counts.sessions = inWindow.length;
      for (const s of inWindow) {
        if (s.state.provenance === 'inferred') counts.inferredStates++;
        for (const id of s.agentIds) {
          const a = m.h.agents.get(id);
          counts.agents++;
          if (a.state.value === 'running') counts.running++;
          if (a.state.provenance === 'inferred') counts.inferredStates++;
          if (a.parent.provenance === 'verified-immediate-parent') counts.verifiedEdges++;
          else if (a.parent.provenance === 'session-membership') counts.membershipOnly++;
          else counts.unknownParents++;
        }
      }
      const shown = inWindow.slice(0, LIMITS.maxSessions);
      const shownIds = new Set(shown.map(s => s.id));
      const launched = taskSessions ? await taskSessions(project) : null;
      const sessions = shown.map(s => ({
        origin: launched?.has(s.id) ? 'workspace' : 'external',
        task: launched?.get(s.id) ?? null,
        handle: s.handle,
        label: s.label,
        kind: s.kind,
        state: s.state,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        lastEventAt: s.lastAt,
        resumes: s.resumes,
        agentCount: s.agentIds.length,
        agentsTruncated: s.agentIds.length > LIMITS.maxAgentsPerSession,
        agents: s.agentIds.slice(0, LIMITS.maxAgentsPerSession).map(id => agentNode(m.h.agents.get(id)))
      }));
      const items = [];
      for (let i = m.h.activity.length - 1; i >= 0; i--) {
        const x = m.h.activity[i];
        if (x.t < cutoff) break;
        if (shownIds.has(x.session)) items.push(x);
      }
      return {
        ...base,
        engine: { state: 'ok', liveness: m.liveness ? 'available' : 'unavailable', malformedRecords: m.malformed, truncated: m.truncated },
        counts,
        sessions,
        sessionsTruncated: inWindow.length > shown.length,
        activity: items.slice(0, LIMITS.maxActivity).map(x => activityItem(m, x)),
        activityTruncated: items.length > LIMITS.maxActivity
      };
    },

    /** Display handle of a session pseudonym, or null when not in the log. */
    async sessionHandle(project, pseudonym, { signal } = {}) {
      const m = await model(project, signal);
      return m.state === 'ok' ? m.sessionHandles.get(pseudonym) ?? null : null;
    },

    async detail(project, handle, { limit = LIMITS.detailTimelineDefault, signal } = {}) {
      checkSignal(signal);
      const observedAt = new Date(now()).toISOString();
      const none = { project, observedAt, found: false, session: null, agent: null, children: [], timeline: [], timelineTruncated: false };
      const m = await model(project, signal);
      if (m.state !== 'ok') return none;
      const a = [...m.h.agents.values()].find(x => x.handle === handle);
      if (!a) return none;
      const s = m.h.sessions.find(x => x.id === a.session);
      const children = [...m.h.agents.values()]
        .filter(c => c.parent.kind === 'agent' && c.parent.id === a.id)
        .sort((x, y) => x.firstT - y.firstT)
        .map(c => c.handle);
      const items = [];
      for (let i = m.h.activity.length - 1; i >= 0; i--) {
        const x = m.h.activity[i];
        if (x.agent === a.id || x.child === a.id) items.push(x);
      }
      return {
        project,
        observedAt,
        found: true,
        session: { handle: s.handle, label: s.label },
        agent: agentNode(a),
        children: children.slice(0, LIMITS.maxAgentsPerSession),
        timeline: items.slice(0, limit).map(x => activityItem(m, x)),
        timelineTruncated: items.length > limit
      };
    }
  };
}
