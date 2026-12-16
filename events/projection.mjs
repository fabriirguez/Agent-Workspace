// Projection of normalized event records into sessions, agents, verified
// relationships, lifecycle states and an activity timeline (ADR-004 sections
// 4 to 6). Pure and deterministic: the same set of records gives the same
// result regardless of file order, duplicates or delivery order.
//
// Relationship rules:
// - A verified immediate parent exists only when a PostToolUse of the Agent or
//   Task tool names the child in its result. The parent is the caller of that
//   tool call: the agent in the record, or the session's main thread when the
//   record has no agent. Contradicting results (two different callers, a
//   result from another session, a self-launch or a cycle) make the parent
//   unknown and are flagged as a conflict.
// - Without such a result an agent is only a session member.
// - Ordering, timing, names, process ids and prompt ids are never parent
//   evidence. Sessions are always roots; nothing outside a session is a parent.
//
// Lifecycle rules:
// - An agent is running while it has a SubagentStart without a later
//   SubagentStop, and stopped after an observed SubagentStop. A stop is an
//   observation that the agent's run ended; it says nothing about success.
// - A start after an observed stop is a resumption (a new run of the same
//   agent). A repeated start while running is counted as ambiguous and does
//   not create a run. A stop that arrives up to REORDER_TOLERANCE_MS before
//   its start (asynchronous hook delivery) is paired with it.
// - A run is inferred interrupted when its session ended (SessionEnd) after
//   the run started without a stop, or when the session is no longer running
//   according to the liveness check. Inferred states are always labelled.
// - Inactivity alone never ends anything.
import { BUILT_IN_AGENT_TYPES } from '../shared/agents-contract.mjs';

export const DUPLICATE_WINDOW_MS = 1000;
export const REORDER_TOLERANCE_MS = 2000;
export const LIVENESS_GRACE_MS = 120_000;

const LAUNCH_TOOLS = new Set(['Agent', 'Task']);
const MAIN = '';

// The launch result shows how the agent actually ran (lab evidence,
// docs/AGENT-EVENTS-RESEARCH.md): `async_launched` returns at once for a
// background launch, `completed` at the end of a foreground one. Any other
// status falls back to the requested mode, which is often absent.
const MODE_BY_STATUS = new Map([['async_launched', true], ['completed', false]]);
const launchMode = (requested, status) => MODE_BY_STATUS.get(status) ?? requested;

const compare = (a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function semanticKey(r) {
  return JSON.stringify([
    r.event, r.session, r.agent, r.agentType, r.prompt, r.source ?? null, r.reason ?? null,
    r.tool ?? null, r.toolUse ?? null, r.spawn ?? null, r.result ?? null, r.sendTo ?? null
  ]);
}

/**
 * Drops exact replays (same ingest id) and duplicate deliveries of the same
 * hook event (identical content within DUPLICATE_WINDOW_MS with no other
 * event of the same session thread or agent in between, as produced by a hook
 * registered twice), then sorts by time and id.
 */
export function canonicalRecords(input) {
  const seen = new Set();
  const unique = [];
  for (const r of input) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    unique.push(r);
  }
  unique.sort(compare);
  const last = new Map();
  const sequence = new Map();
  const records = [];
  let duplicates = input.length - unique.length;
  for (const r of unique) {
    const t = Date.parse(r.at);
    const entity = `${r.session}|${r.agent ?? MAIN}`;
    const seq = sequence.get(entity) ?? 0;
    const key = semanticKey(r);
    const previous = last.get(key);
    if (previous && t - previous.t <= DUPLICATE_WINDOW_MS && previous.seq === seq) { duplicates++; continue; }
    sequence.set(entity, seq + 1);
    last.set(key, { t, seq: seq + 1 });
    records.push({ r, t });
  }
  return { records, duplicates };
}

/**
 * Splits an agent's start and stop events into runs.
 * Returns { runs: [{ startT, startAt, stopT, stopAt, interruptedT, interruptedAt, startIndex }], ambiguousStarts, open }
 * where `open` is the index of the run still open, or -1.
 */
export function lifecycleRuns(events, sessionEnds) {
  const runs = [];
  let open = -1;
  let ambiguousStarts = 0;
  const endBetween = (from, to) => sessionEnds.find(e => e.t >= from && e.t <= to) ?? null;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.kind === 'start') {
      if (open !== -1) {
        const end = endBetween(runs[open].startT, e.t);
        if (!end) { ambiguousStarts++; e.ambiguous = true; continue; }
        runs[open].interruptedT = end.t;
        runs[open].interruptedAt = end.at;
        open = -1;
      }
      const previous = runs.at(-1);
      if (previous && previous.startT === null && previous.pairable && e.t - previous.stopT <= REORDER_TOLERANCE_MS) {
        previous.startT = e.t;
        previous.startAt = e.at;
        previous.pairable = false;
        e.run = runs.length - 1;
        continue;
      }
      runs.push({ startT: e.t, startAt: e.at, stopT: null, stopAt: null, interruptedT: null, interruptedAt: null, pairable: false });
      open = runs.length - 1;
      e.run = open;
    } else {
      if (open !== -1) {
        runs[open].stopT = e.t;
        runs[open].stopAt = e.at;
        e.run = open;
        open = -1;
        continue;
      }
      const next = events[i + 1];
      const reordered = next && next.kind === 'start' && next.t - e.t <= REORDER_TOLERANCE_MS;
      if (runs.length === 0 || reordered) {
        // The first stop of the history (its start is older than the data) or
        // a stop delivered just before its own start.
        runs.push({ startT: null, startAt: null, stopT: e.t, stopAt: e.at, interruptedT: null, interruptedAt: null, pairable: true });
        e.run = runs.length - 1;
      } else {
        e.duplicate = true; // a repeated stop changes nothing
      }
    }
  }
  return { runs, ambiguousStarts, open };
}

/**
 * Builds the hierarchy. `liveness` is null when unavailable, otherwise
 * { running: Map<session pseudonym, { kind }> } listing the sessions that the
 * Claude Code CLI reports as running.
 */
export function buildHierarchy(input, { liveness = null, now = Date.now() } = {}) {
  const { records, duplicates } = canonicalRecords(input);
  const sessions = new Map();
  const agents = new Map();
  const activity = [];
  const requests = [];

  const touchSession = (id, t, at) => {
    let s = sessions.get(id);
    if (!s) {
      s = { id, firstT: t, firstAt: at, lastT: t, lastAt: at, starts: [], ends: [], resumes: 0, agentIds: [] };
      sessions.set(id, s);
    }
    s.lastT = t;
    s.lastAt = at;
    return s;
  };
  const touchAgent = (id, session, t, at) => {
    let a = agents.get(id);
    if (!a) {
      a = { id, session, sessions: new Set(), firstT: t, firstAt: at, lastT: t, lastAt: at, typeSeen: null, lifecycle: [], launches: [], failures: 0, resumeRequests: 0 };
      agents.set(id, a);
      sessions.get(session).agentIds.push(id);
    }
    a.sessions.add(session);
    a.lastT = t;
    a.lastAt = at;
    return a;
  };
  const item = (t, at, kind, session, extra = {}) => {
    const entry = { t, at, kind, provenance: 'observed', session, agent: null, child: null, background: null, status: null, ...extra };
    activity.push(entry);
    return entry;
  };

  for (const { r, t } of records) {
    touchSession(r.session, t, r.at);
    const s = sessions.get(r.session);
    switch (r.event) {
      case 'SessionStart':
        s.starts.push({ t, at: r.at, source: r.source });
        if (r.source === 'resume') s.resumes++;
        item(t, r.at, r.source === 'resume' ? 'session-resumed' : 'session-started', r.session);
        break;
      case 'SessionEnd':
        s.ends.push({ t, at: r.at });
        item(t, r.at, 'session-ended', r.session);
        break;
      case 'SubagentStart':
      case 'SubagentStop': {
        if (!r.agent) break;
        const a = touchAgent(r.agent, r.session, t, r.at);
        if (r.agentType) a.typeSeen = r.agentType;
        const entry = item(t, r.at, r.event === 'SubagentStart' ? 'agent-started' : 'agent-stopped', r.session, { agent: r.agent });
        a.lifecycle.push({ kind: r.event === 'SubagentStart' ? 'start' : 'stop', t, at: r.at, entry });
        break;
      }
      case 'Stop':
      case 'StopFailure':
      case 'Interrupt': {
        if (r.agent) touchAgent(r.agent, r.session, t, r.at);
        const kind = r.event === 'Stop' ? 'turn-stopped' : r.event === 'StopFailure' ? 'turn-failed' : 'interrupt';
        item(t, r.at, kind, r.session, { agent: r.agent });
        break;
      }
      default: { // tool events
        if (r.agent) touchAgent(r.agent, r.session, t, r.at);
        const caller = r.agent ?? MAIN;
        if (LAUNCH_TOOLS.has(r.tool)) {
          const background = r.spawn?.background ?? null;
          if (r.spawn?.resume) requests.push({ session: r.session, target: r.spawn.resume, entry: null });
          if (r.event === 'PreToolUse') {
            item(t, r.at, 'launch-requested', r.session, { agent: r.agent, background });
          } else if (r.event === 'PostToolUse') {
            const childId = r.result?.agent ?? null;
            if (childId) {
              const child = touchAgent(childId, r.session, t, r.at);
              child.launches.push({ caller, session: r.session, t, at: r.at, status: r.result.status, background: launchMode(background, r.result.status), subagentType: r.spawn?.subagentType ?? null });
            }
            item(t, r.at, 'launch-returned', r.session, { agent: r.agent, child: childId, background: launchMode(background, r.result?.status), status: r.result?.status ?? null });
          } else {
            const childId = r.result?.agent ?? null;
            if (childId) touchAgent(childId, r.session, t, r.at).failures++;
            item(t, r.at, 'launch-failed', r.session, { agent: r.agent, child: childId, background });
          }
        } else if (r.tool === 'SendMessage' && r.event === 'PreToolUse') {
          const entry = item(t, r.at, 'resume-requested', r.session, { agent: r.agent });
          requests.push({ session: r.session, target: r.sendTo, entry });
        }
      }
    }
  }

  // Resume requests count only when the target is a known agent of the same
  // session; a target given by name stays unresolved.
  for (const q of requests) {
    const target = q.target ? agents.get(q.target) : null;
    if (target && target.sessions.has(q.session)) {
      target.resumeRequests++;
      if (q.entry) q.entry.child = target.id;
    }
  }

  // Parent relationships.
  for (const a of agents.values()) {
    const callers = new Set(a.launches.map(l => l.caller));
    const sameSession = a.sessions.size === 1 && a.launches.every(l => l.session === a.session);
    if (a.launches.length === 0) {
      a.parent = { kind: 'none', id: null, provenance: a.sessions.size === 1 ? 'session-membership' : 'unknown-parent', conflict: a.sessions.size > 1 };
      continue;
    }
    const [caller] = callers;
    const callerAgent = caller === MAIN ? null : agents.get(caller);
    // A caller agent must itself belong to exactly the child's session.
    const valid = callers.size === 1 && sameSession && caller !== a.id &&
      (caller === MAIN || (callerAgent && callerAgent.sessions.size === 1 && callerAgent.sessions.has(a.session)));
    a.parent = valid
      ? { kind: caller === MAIN ? 'main-thread' : 'agent', id: caller === MAIN ? null : caller, provenance: 'verified-immediate-parent', conflict: false }
      : { kind: 'none', id: null, provenance: 'unknown-parent', conflict: true };
  }
  // Break cycles of verified agent edges.
  for (const a of agents.values()) {
    const path = [];
    const onPath = new Set();
    let node = a;
    while (node && node.parent.kind === 'agent' && !onPath.has(node.id)) {
      path.push(node);
      onPath.add(node.id);
      node = agents.get(node.parent.id);
    }
    if (node && onPath.has(node.id)) {
      for (const member of path.slice(path.indexOf(node))) member.parent = { kind: 'none', id: null, provenance: 'unknown-parent', conflict: true };
    }
  }

  // Session states.
  const liveRunning = liveness?.running ?? null;
  for (const s of sessions.values()) {
    const lastStart = s.starts.at(-1) ?? null;
    const lastEnd = s.ends.at(-1) ?? null;
    const listed = liveRunning?.has(s.id) ?? false;
    s.kind = listed ? liveRunning.get(s.id).kind : 'unknown';
    s.startedAt = s.starts[0]?.at ?? null;
    s.endedAt = null;
    s.notRunning = false;
    if (listed) {
      s.state = { value: 'active', provenance: 'observed', evidence: 'liveness-running' };
    } else if (lastEnd && (!lastStart || lastEnd.t >= lastStart.t)) {
      s.state = { value: 'ended', provenance: 'observed', evidence: 'session-end' };
      s.endedAt = lastEnd.at;
    } else if (liveRunning && now - s.lastT >= LIVENESS_GRACE_MS) {
      s.state = { value: 'ended', provenance: 'inferred', evidence: 'liveness-not-running' };
      s.notRunning = true;
    } else if (lastStart) {
      s.state = { value: 'active', provenance: 'observed', evidence: 'session-start' };
    } else {
      s.state = { value: 'unknown', provenance: 'unknown', evidence: 'no-session-events' };
    }
  }

  // Agent lifecycles.
  for (const a of agents.values()) {
    const s = sessions.get(a.session);
    const { runs, ambiguousStarts, open } = lifecycleRuns(a.lifecycle, s.ends);
    a.starts = a.lifecycle.filter(e => e.kind === 'start').length;
    a.stops = a.lifecycle.filter(e => e.kind === 'stop').length;
    a.ambiguousStarts = ambiguousStarts;
    a.resumptions = Math.max(0, runs.length - 1);
    for (const e of a.lifecycle) {
      if (e.kind === 'start' && !e.ambiguous && e.run > 0) e.entry.kind = 'agent-restarted';
    }
    for (const run of runs) {
      if (run.interruptedT !== null) {
        activity.push({ t: run.interruptedT, at: run.interruptedAt, kind: 'agent-stopped', provenance: 'inferred', session: a.session, agent: a.id, child: null, background: null, status: 'interrupted' });
      }
    }
    const verified = a.parent.provenance === 'verified-immediate-parent';
    const launch = a.launches.at(-1) ?? null;
    a.type = a.typeSeen ?? (verified ? launch.subagentType : null);
    a.category = a.type === null ? 'unknown' : BUILT_IN_AGENT_TYPES.includes(a.type) ? 'built-in' : 'custom';
    a.background = verified ? launch.background : null;
    a.launchStatus = launch?.status ?? null;
    a.launchFailed = a.failures > 0;
    a.startedAt = runs.find(r => r.startAt)?.startAt ?? null;
    a.stoppedAt = null;

    const lastEnd = s.ends.at(-1) ?? null;
    const endedAfter = from => (lastEnd && lastEnd.t >= from ? lastEnd : null);
    // Inferred interruption of the agent's last activity (from = its time).
    const interrupted = from => {
      const end = endedAfter(from);
      if (end) {
        activity.push({ t: end.t, at: end.at, kind: 'agent-stopped', provenance: 'inferred', session: a.session, agent: a.id, child: null, background: null, status: 'interrupted' });
        return { value: 'interrupted', provenance: 'inferred', evidence: 'session-ended-without-stop' };
      }
      if (s.notRunning) return { value: 'interrupted', provenance: 'inferred', evidence: 'session-not-running' };
      return null;
    };
    if (open !== -1) {
      a.state = interrupted(runs[open].startT) ?? { value: 'running', provenance: 'observed', evidence: 'subagent-start' };
    } else if (runs.length > 0) {
      const last = runs.at(-1);
      if (last.interruptedT !== null) {
        a.state = { value: 'interrupted', provenance: 'inferred', evidence: 'session-ended-without-stop' };
      } else {
        a.state = { value: 'stopped', provenance: 'observed', evidence: 'subagent-stop' };
        a.stoppedAt = last.stopAt;
      }
    } else if (launch) {
      if (launch.status === 'completed') {
        a.state = { value: 'stopped', provenance: 'observed', evidence: 'launch-result' };
        a.stoppedAt = launch.at;
      } else {
        a.state = interrupted(launch.t) ?? { value: 'launched', provenance: 'observed', evidence: 'launch-result' };
      }
    } else {
      a.state = interrupted(a.lastT) ?? { value: 'active-unconfirmed', provenance: 'unknown', evidence: 'tool-activity' };
    }
  }

  activity.sort((x, y) => x.t - y.t);
  const ordered = [...sessions.values()].sort((x, y) => x.firstT - y.firstT || (x.id < y.id ? -1 : 1));
  for (const s of ordered) s.agentIds.sort((x, y) => agents.get(x).firstT - agents.get(y).firstT || (x < y ? -1 : 1));
  return { sessions: ordered, agents, activity, duplicates };
}
