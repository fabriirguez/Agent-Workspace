// Test-only agent hierarchy fixtures in the engine reader's shape (the server
// adds `app` and `projectLabel`). They are never bundled or displayed outside
// the simulated host.

export const NOW = '2026-12-13T10:00:00.000Z';
export const at = minutes => new Date(Date.parse(NOW) + minutes * 60000).toISOString();

export const main = () => ({ kind: 'main-thread', handle: null, provenance: 'verified-immediate-parent', conflict: false });
export const childOf = handle => ({ kind: 'agent', handle, provenance: 'verified-immediate-parent', conflict: false });
export const membership = () => ({ kind: 'none', handle: null, provenance: 'session-membership', conflict: false });
export const unknownParent = (conflict = false) => ({ kind: 'none', handle: null, provenance: 'unknown-parent', conflict });

export function agentNode(handle, label, over = {}) {
  return {
    handle, label, type: 'general-purpose', category: 'built-in', background: false,
    parent: main(),
    state: { value: 'stopped', provenance: 'observed', evidence: 'subagent-stop' },
    startedAt: at(-30), stoppedAt: at(-20), lastEventAt: at(-20),
    starts: 1, stops: 1, resumptions: 0, resumeRequests: 0, ambiguousStarts: 0,
    launchStatus: 'completed', launchFailed: false,
    ...over
  };
}

export function sessionNode(handle, label, agents, over = {}) {
  return {
    handle, label, kind: 'interactive',
    state: { value: 'active', provenance: 'observed', evidence: 'session-start' },
    startedAt: at(-40), endedAt: null, lastEventAt: at(-5), resumes: 0,
    agentCount: agents.length, agentsTruncated: false, agents,
    ...over
  };
}

export const event = (minutes, kind, session, agent = null, over = {}) => ({
  at: at(minutes), kind, provenance: 'observed', session, agent, child: null, background: null, status: null, ...over
});

function countsFor(sessions) {
  const agents = sessions.flatMap(s => s.agents);
  return {
    sessions: sessions.length,
    agents: agents.length,
    running: agents.filter(a => a.state.value === 'running').length,
    verifiedEdges: agents.filter(a => a.parent.provenance === 'verified-immediate-parent').length,
    membershipOnly: agents.filter(a => a.parent.provenance === 'session-membership').length,
    unknownParents: agents.filter(a => a.parent.provenance === 'unknown-parent').length,
    inferredStates: agents.filter(a => a.state.provenance === 'inferred').length
  };
}

export function agentsFixture(project, { sessions = [], activity = [], engine = {}, windowHours = 24, ...over } = {}) {
  return {
    project, windowHours, observedAt: NOW,
    engine: { state: 'ok', liveness: 'available', malformedRecords: 0, truncated: false, ...engine },
    counts: countsFor(sessions),
    sessions, sessionsTruncated: false, activity, activityTruncated: false,
    ...over
  };
}

// Handles: S-/A- plus six characters from [A-Z2-7].
export const H = Object.freeze({
  S1: 'S-AAAAAA', S2: 'S-BBBBBB',
  A1: 'A-AAAAAA', A2: 'A-BBBBBB', A3: 'A-CCCCCC', A4: 'A-DDDDDD', A5: 'A-EEEEEE', A6: 'A-FFFFFF', A7: 'A-GGGGGG', MISSING: 'A-ZZZZZZ'
});

/**
 * Session 1:
 *   main thread → Agent 1 (running) → Agent 2 (stopped, resumed) → Agent 3 (interrupted, inferred)
 *   parent not verified: Agent 4 (membership only, background) → Agent 7 (verified child of Agent 4)
 *                        Agent 5 (unknown parent, conflicting evidence)
 *   parent not listed:   Agent 6 (verified parent A-ZZZZZZ is not in the list)
 * Session 2: no agents.
 */
export function hierarchyFixture(project) {
  const agents = [
    agentNode(H.A1, 'Agent 1', { type: 'Explore', state: { value: 'running', provenance: 'observed', evidence: 'subagent-start' }, stoppedAt: null, stops: 0, launchStatus: 'async_launched', background: true }),
    agentNode(H.A2, 'Agent 2', { type: 'probe-reader', category: 'custom', parent: childOf(H.A1), resumptions: 1, resumeRequests: 2, starts: 2 }),
    agentNode(H.A3, 'Agent 3', { type: 'Plan', parent: childOf(H.A2), state: { value: 'interrupted', provenance: 'inferred', evidence: 'session-ended-without-stop' }, stoppedAt: null, stops: 0, ambiguousStarts: 1 }),
    agentNode(H.A4, 'Agent 4', { type: 'probe-writer', category: 'custom', background: true, parent: membership(), state: { value: 'active-unconfirmed', provenance: 'inferred', evidence: 'tool-activity' }, stoppedAt: null, launchStatus: null }),
    agentNode(H.A5, 'Agent 5', { type: null, category: 'unknown', background: null, parent: unknownParent(true), state: { value: 'launched', provenance: 'observed', evidence: 'launch-result' }, launchFailed: true }),
    agentNode(H.A6, 'Agent 6', { parent: childOf(H.MISSING) }),
    agentNode(H.A7, 'Agent 7', { type: 'Explore', parent: childOf(H.A4) })
  ];
  const activity = [
    event(-40, 'session-started', H.S1),
    event(-35, 'launch-requested', H.S1, null, { background: true }),
    event(-30, 'agent-started', H.S1, H.A1),
    event(-29, 'launch-returned', H.S1, null, { child: H.A1, status: 'async_launched', background: true }),
    event(-25, 'agent-started', H.S1, H.A2),
    event(-20, 'agent-stopped', H.S1, H.A2),
    event(-15, 'agent-restarted', H.S1, H.A2),
    event(-14, 'resume-requested', H.S1, H.A1, { child: H.A2 }),
    event(-10, 'agent-stopped', H.S1, H.A3, { provenance: 'inferred' }),
    event(-5, 'session-started', H.S2)
  ];
  return agentsFixture(project, {
    sessions: [sessionNode(H.S1, 'Session 1', agents, { resumes: 1 }), sessionNode(H.S2, 'Session 2', [], { kind: 'background', state: { value: 'ended', provenance: 'inferred', evidence: 'liveness-not-running' } })],
    activity
  });
}

/** A different, small project so a stale render would be visible. */
export function otherProjectFixture(project) {
  const agents = [agentNode('A-QQQQQQ', 'Agent 1', { type: 'airlock-agent', category: 'custom' })];
  return agentsFixture(project, { sessions: [sessionNode('S-QQQQQQ', 'Session 1', agents)], activity: [event(-1, 'agent-started', 'S-QQQQQQ', 'A-QQQQQQ')] });
}

export function detailFixture(project, handle, { label = 'Agent 2', timeline } = {}) {
  const agent = agentNode(handle, label, { type: 'probe-reader', category: 'custom', parent: childOf(H.A1), resumptions: 1, resumeRequests: 2, starts: 2 });
  return {
    project, observedAt: NOW, found: true,
    session: { handle: H.S1, label: 'Session 1' },
    agent,
    children: [H.A3],
    timeline: timeline ?? [
      event(-25, 'agent-started', H.S1, handle),
      event(-20, 'agent-stopped', H.S1, handle),
      event(-15, 'agent-restarted', H.S1, handle),
      event(-10, 'agent-stopped', H.S1, handle, { provenance: 'inferred' })
    ],
    timelineTruncated: false
  };
}
