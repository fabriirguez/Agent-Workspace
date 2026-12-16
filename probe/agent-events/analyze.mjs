// Agent event probe: relationship analysis over normalized records.
//
// Relationship provenance, from strongest to weakest:
// - verified-immediate-parent: an Agent/Task tool call whose result names the
//   launched agent. The caller of that tool call (a subagent, or the session's
//   main thread when the call carries no agent id) is the immediate parent.
// - session-membership: the agent's events carry the session id, but no tool
//   result names it, so only "belongs to this session" is known.
// - unknown-parent: neither is available.
// Nothing is inferred from ordering, timing, names or process ids.

export const PROVENANCE = Object.freeze({
  VERIFIED: 'verified-immediate-parent',
  MEMBERSHIP: 'session-membership',
  UNKNOWN: 'unknown-parent'
});

const mainThread = session => `main:${session}`;

export function analyze(records) {
  const sessions = new Map();
  const agents = new Map();
  const touch = (id, session) => {
    if (!id) return null;
    if (!agents.has(id)) agents.set(id, { id, type: null, sessions: new Set(), started: false, stopped: false, launchedBy: null, background: null, resumedBy: [] });
    const a = agents.get(id);
    if (session) a.sessions.add(session);
    return a;
  };
  const launches = new Map(); // toolUse -> { caller, session, background, subagentType }

  for (const r of records) {
    if (r.session && !sessions.has(r.session)) sessions.set(r.session, { id: r.session, starts: [], ended: null });
    const s = r.session ? sessions.get(r.session) : null;
    if (r.event === 'SessionStart' && s) s.starts.push(r.source);
    if (r.event === 'SessionEnd' && s) s.ended = r.reason ?? 'unknown';
    const inside = touch(r.agent, r.session);
    if (inside && r.agentType) inside.type = inside.type ?? r.agentType;
    if (r.event === 'SubagentStart' && inside) inside.started = true;
    if (r.event === 'SubagentStop' && inside) inside.stopped = true;

    if ((r.tool === 'Agent' || r.tool === 'Task') && r.toolUse) {
      const caller = r.agent ?? (r.session ? mainThread(r.session) : null);
      const entry = launches.get(r.toolUse) ?? { caller, session: r.session, background: null, subagentType: null };
      if (r.spawn) { entry.background = r.spawn.background; entry.subagentType = r.spawn.subagentType; }
      launches.set(r.toolUse, entry);
      const launched = r.result?.agent;
      if (launched && (r.event === 'PostToolUse')) {
        const child = touch(launched, r.session);
        if (child.launchedBy && child.launchedBy !== entry.caller) child.conflict = true;
        child.launchedBy = entry.caller;
        child.background = entry.background;
        child.type = child.type ?? entry.subagentType;
      }
    }
    if (r.tool === 'SendMessage' && r.event === 'PreToolUse' && r.sendTo) {
      const target = touch(r.sendTo, r.session);
      target.resumedBy.push(r.agent ?? (r.session ? mainThread(r.session) : null));
    }
  }

  const relations = [...agents.values()].map(a => {
    if (a.launchedBy && !a.conflict) return { agent: a.id, parent: a.launchedBy, provenance: PROVENANCE.VERIFIED };
    if (a.sessions.size === 1) return { agent: a.id, parent: null, session: [...a.sessions][0], provenance: PROVENANCE.MEMBERSHIP };
    return { agent: a.id, parent: null, provenance: PROVENANCE.UNKNOWN };
  });
  return {
    sessions: [...sessions.values()],
    agents: [...agents.values()].map(a => ({ ...a, sessions: [...a.sessions], lifecycle: a.stopped ? 'stopped' : a.started ? 'no-stop-event' : 'not-observed-start' })),
    relations
  };
}
