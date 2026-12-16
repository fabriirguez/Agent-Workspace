// Pure projections of validated agent data for the view: no DOM, no I/O.
// Input is always data that already passed parseAgentsOutput
// (shared/agents-contract.mjs).
//
// Placement rules (ADR-004 section 4, AC-B06). A session is a root and its
// agents fall into three groups:
// - main:       a verified main-thread parent; verified agent children nest
//               under their parent at any depth.
// - unverified: provenance "session-membership" or "unknown-parent" (or a
//               verified parent that names no usable parent). Each of these
//               agents is a top-level entry of its group and is never drawn as
//               a child of anything. Agents whose own verified parent is one of
//               them still nest under it, because that edge is verified.
// - detached:   a verified parent agent that is not listed in the session
//               (for example after truncation) or not reachable from a root.
// No placement is ever derived from order, timing, labels or types.

export const VERIFIED = 'verified-immediate-parent';

/** True when the agent's parent edge is verified and names a usable parent. */
export function hasVerifiedParent(agent) {
  const p = agent.parent;
  return p.provenance === VERIFIED && (p.kind === 'main-thread' || (p.kind === 'agent' && p.handle !== null));
}

/** Groups the agents of one session. Each agent is placed exactly once. */
export function placeAgents(agents) {
  const verified = [];
  const unverified = [];
  for (const a of agents) (hasVerifiedParent(a) ? verified : unverified).push(a);

  const childrenOf = new Map();
  for (const a of verified) {
    if (a.parent.kind !== 'agent') continue;
    const list = childrenOf.get(a.parent.handle);
    if (list) list.push(a); else childrenOf.set(a.parent.handle, [a]);
  }

  // `placed` tracks agent objects (not handles), so cycles and duplicated
  // handles in malformed but schema-valid data cannot loop or double-place.
  const placed = new Set();
  const build = agent => {
    placed.add(agent);
    const children = [];
    for (const c of childrenOf.get(agent.handle) ?? []) if (!placed.has(c)) children.push(build(c));
    return { agent, children };
  };

  const main = [];
  for (const a of verified) if (a.parent.kind === 'main-thread' && !placed.has(a)) main.push(build(a));
  const unverifiedNodes = [];
  for (const a of unverified) if (!placed.has(a)) unverifiedNodes.push(build(a));

  const detached = [];
  const remaining = verified.filter(a => !placed.has(a));
  const remainingHandles = new Set(remaining.map(a => a.handle));
  for (const a of remaining) if (!placed.has(a) && !remainingHandles.has(a.parent.handle)) detached.push(build(a));
  for (const a of remaining) if (!placed.has(a)) detached.push(build(a)); // parent cycles

  return { main, unverified: unverifiedNodes, detached };
}

export const EMPTY_FILTERS = Object.freeze({ query: '', state: 'all', provenance: 'all', background: 'all' });

export function filtersActive(f) {
  return f.query.trim() !== '' || f.state !== 'all' || f.provenance !== 'all' || f.background !== 'all';
}

/** Predicate for one agent. Search covers the label and the agent type. */
export function agentMatcher(f) {
  const q = f.query.trim().toLowerCase();
  const mode = { background: true, foreground: false, unknown: null };
  return a => (!q || a.label.toLowerCase().includes(q) || (a.type ?? '').toLowerCase().includes(q))
    && (f.state === 'all' || a.state.value === f.state)
    && (f.provenance === 'all' || (f.provenance === 'conflict' ? a.parent.conflict : a.parent.provenance === f.provenance))
    && (f.background === 'all' || (Object.hasOwn(mode, f.background) && a.background === mode[f.background]));
}

/**
 * Keeps matching nodes and the ancestors needed to reach them. Ancestors that
 * do not match themselves are flagged `context: true`.
 */
export function pruneNodes(nodes, match) {
  const out = [];
  for (const n of nodes) {
    const children = pruneNodes(n.children, match);
    const self = match(n.agent);
    if (self || children.length) out.push({ agent: n.agent, children, context: !self });
  }
  return out;
}

export function countNodes(nodes, onlyMatches = false) {
  let n = 0;
  for (const node of nodes) n += (onlyMatches && node.context ? 0 : 1) + countNodes(node.children, onlyMatches);
  return n;
}

/** Display model of every session, filtered. Sessions without matches are dropped while filtering. */
export function buildSessions(data, filters) {
  const active = filtersActive(filters);
  const match = active ? agentMatcher(filters) : null;
  const sessions = [];
  let shown = 0;
  let total = 0;
  for (const session of data.sessions) {
    total += session.agents.length;
    let groups = placeAgents(session.agents);
    if (match) {
      groups = { main: pruneNodes(groups.main, match), unverified: pruneNodes(groups.unverified, match), detached: pruneNodes(groups.detached, match) };
      const n = countNodes(groups.main, true) + countNodes(groups.unverified, true) + countNodes(groups.detached, true);
      if (n === 0) continue;
      shown += n;
    } else {
      shown += session.agents.length;
    }
    sessions.push({ session, groups });
  }
  return { sessions, shown, total, active };
}

/** Handle → { session } or { agent, session } lookups for labels. */
export function indexHandles(data) {
  const sessions = new Map();
  const agents = new Map();
  for (const s of data?.sessions ?? []) {
    sessions.set(s.handle, s);
    for (const a of s.agents) if (!agents.has(a.handle)) agents.set(a.handle, { agent: a, session: s });
  }
  return { sessions, agents };
}

export function runningAgents(data) {
  const out = [];
  for (const s of data.sessions) for (const a of s.agents) if (a.state.value === 'running') out.push({ agent: a, session: s });
  return out;
}

const time = iso => { const v = Date.parse(iso); return Number.isFinite(v) ? v : 0; };

/** Newest first; ties keep the reverse of the server order. Never mutates the input. */
export function newestFirst(items) {
  return items.map((item, i) => [item, i]).sort((a, b) => time(b[0].at) - time(a[0].at) || b[1] - a[1]).map(([item]) => item);
}

/** Oldest first, stable. */
export function oldestFirst(items) {
  return items.map((item, i) => [item, i]).sort((a, b) => time(a[0].at) - time(b[0].at) || a[1] - b[1]).map(([item]) => item);
}

/**
 * Activity filter. `scope` is "all", "session:<handle>" or "agent:<handle>";
 * an agent scope matches the acting agent and the related (child) agent.
 */
export function activityMatcher({ kind, scope }) {
  const [type, handle] = scope === 'all' ? ['all', null] : scope.split(':');
  return item => (kind === 'all' || item.kind === kind)
    && (type === 'all'
      || (type === 'session' && item.session === handle)
      || (type === 'agent' && (item.agent === handle || item.child === handle)));
}
