// Hook payload traces for the event engine tests.
//
// EXPERIMENTAL traces are rebuilt from the sanitized real-session evidence in
// test/fixtures/evidence/agent-event-traces.json (Claude Code 2.1.346): event
// order, timing, callers, launch results and statuses are the observed ones;
// identifiers are placeholders derived from the evidence labels (S1, A1, T1)
// because the real values were never stored. SYNTHETIC traces are built by
// hand for edge cases that were not observed.
import { readFileSync } from 'node:fs';

const evidence = JSON.parse(readFileSync(new URL('./evidence/agent-event-traces.json', import.meta.url), 'utf8'));

/** Converts one evidence record to a raw hook payload with placeholder ids. */
export function payloadFromEvidence(r, { cwd, tag = '' }) {
  const p = { hook_event_name: r.event, session_id: `session-${tag}${r.session}`, cwd, transcript_path: '/private/transcript.jsonl' };
  if (r.agent) { p.agent_id = `agent-${tag}${r.agent}`; }
  if (r.agentType) p.agent_type = r.agentType;
  if (r.source) p.source = r.source;
  if (r.reason) p.reason = r.reason;
  if (r.tool) {
    p.tool_name = r.tool;
    p.tool_use_id = `toolu-${tag}${r.toolUse}`;
    p.tool_input = { description: 'SECRET-DESCRIPTION', prompt: 'SECRET-PROMPT' };
    if (r.spawn) Object.assign(p.tool_input, { subagent_type: r.spawn.subagentType, run_in_background: r.spawn.background });
    if (r.sendTo) p.tool_input.to = `agent-${tag}${r.sendTo}`;
    if (r.result) {
      p.tool_response = { content: 'SECRET-OUTPUT', status: r.result.status ?? undefined };
      if (r.result.agent) p.tool_response.agentId = `agent-${tag}${r.result.agent}`;
    }
  }
  if (r.event === 'SubagentStop') p.last_assistant_message = 'SECRET-MESSAGE';
  return p;
}

/** Experimental traces: [{ name, steps: [{ atMs, payload }] }]. */
export function evidenceTraces(cwd) {
  return evidence.experiments.map((e, i) => ({
    name: e.name,
    steps: e.records.map(r => ({ atMs: r.atMs, payload: payloadFromEvidence(r, { cwd, tag: `x${i}-` }) }))
  }));
}

/**
 * SYNTHETIC trace builder. Each method appends one raw hook payload at
 * `ms` milliseconds after the base time. `caller` null means the main thread.
 */
export function trace(cwd) {
  const steps = [];
  const add = (atMs, payload) => { steps.push({ atMs, payload: { cwd, transcript_path: '/private/transcript.jsonl', ...payload } }); return api; };
  const api = {
    steps,
    sessionStart: (ms, s, source = 'startup') => add(ms, { hook_event_name: 'SessionStart', session_id: s, source }),
    sessionEnd: (ms, s, reason = 'other') => add(ms, { hook_event_name: 'SessionEnd', session_id: s, reason }),
    start: (ms, s, a, type = 'probe-reader') => add(ms, { hook_event_name: 'SubagentStart', session_id: s, agent_id: a, agent_type: type }),
    stop: (ms, s, a, type = 'probe-reader') => add(ms, { hook_event_name: 'SubagentStop', session_id: s, agent_id: a, agent_type: type, last_assistant_message: 'SECRET-MESSAGE' }),
    launch: (ms, s, caller, toolUse, { type = 'probe-reader', background = false } = {}) => add(ms, {
      hook_event_name: 'PreToolUse', session_id: s, ...(caller ? { agent_id: caller } : {}), tool_name: 'Agent', tool_use_id: toolUse,
      tool_input: { description: 'SECRET-DESCRIPTION', prompt: 'SECRET-PROMPT', subagent_type: type, run_in_background: background }
    }),
    launched: (ms, s, caller, toolUse, child, { type = 'probe-reader', background = false, status = 'completed' } = {}) => add(ms, {
      hook_event_name: 'PostToolUse', session_id: s, ...(caller ? { agent_id: caller } : {}), tool_name: 'Agent', tool_use_id: toolUse,
      tool_input: { prompt: 'SECRET-PROMPT', subagent_type: type, run_in_background: background },
      tool_response: { agentId: child, status, content: 'SECRET-OUTPUT' }
    }),
    launchFailed: (ms, s, caller, toolUse) => add(ms, {
      hook_event_name: 'PostToolUseFailure', session_id: s, ...(caller ? { agent_id: caller } : {}), tool_name: 'Agent', tool_use_id: toolUse,
      tool_input: { prompt: 'SECRET-PROMPT', subagent_type: 'probe-reader' }, error: 'SECRET-ERROR'
    }),
    send: (ms, s, caller, to) => add(ms, {
      hook_event_name: 'PreToolUse', session_id: s, ...(caller ? { agent_id: caller } : {}), tool_name: 'SendMessage', tool_use_id: `send-${ms}`,
      tool_input: { to, message: 'SECRET-MESSAGE' }
    }),
    turnStop: (ms, s) => add(ms, { hook_event_name: 'Stop', session_id: s }),
    raw: (ms, payload) => add(ms, payload)
  };
  return api;
}

export const BASE_TIME = Date.parse('2026-12-13T10:00:00.000Z');
