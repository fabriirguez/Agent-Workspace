// Privacy-filtering normalizer: one Claude Code hook payload in, one
// allowlisted version 1 record (events/schema.mjs) or null out.
//
// Dependency-free: imported by the hook collector on every invocation.
// Nothing outside the allowlist is read into the record. In particular the
// prompt, description and every other tool input value except the spawn flags,
// the tool response except the launched agent id and its status, the last
// assistant message, transcript paths, the working directory and the
// environment are never copied. Identifiers are replaced by keyed pseudonyms.
import { createHmac } from 'node:crypto';
import {
  AGENT_TOOLS, LAUNCH_TOOLS, PATTERNS, RECORDED_EVENTS, SCHEMA_VERSION, SESSION_END_REASONS, SESSION_SOURCES, TOOL_EVENTS
} from './schema.mjs';

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const name = v => (typeof v === 'string' && PATTERNS.name.test(v) ? v : null);
const bool = v => (typeof v === 'boolean' ? v : null);
const token = v => (typeof v === 'string' && PATTERNS.token.test(v) ? v : null);

/**
 * Keyed pseudonym function for one project key. `kind` keeps namespaces
 * apart: s = session, a = agent, t = tool use, q = prompt.
 */
export function pseudonymizer(key) {
  if (!Buffer.isBuffer(key) || key.length < 16) throw new Error('pseudonymization key must be at least 16 bytes');
  return (kind, value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 512) return null;
    return `${kind}_${createHmac('sha256', key).update(`${kind}:${value}`).digest('hex').slice(0, 12)}`;
  };
}

/** True when the payload is a hook event the engine records. */
export function isRecordedPayload(payload) {
  if (!isObject(payload) || !RECORDED_EVENTS.includes(payload.hook_event_name)) return false;
  if (TOOL_EVENTS.includes(payload.hook_event_name)) return AGENT_TOOLS.includes(payload.tool_name);
  return true;
}

/**
 * Normalizes one hook payload for `project`. Returns null for payloads that
 * are not recorded events or that carry no session id.
 */
export function normalizeHookPayload(payload, { pseudo, project, id, receivedAt }) {
  if (!isRecordedPayload(payload)) return null;
  const event = payload.hook_event_name;
  const session = pseudo('s', payload.session_id);
  if (!session) return null;
  const record = {
    v: SCHEMA_VERSION,
    id,
    at: receivedAt,
    project,
    event,
    session,
    agent: pseudo('a', payload.agent_id),
    agentType: name(payload.agent_type),
    prompt: pseudo('q', payload.prompt_id)
  };
  if (event === 'SessionStart') record.source = SESSION_SOURCES.includes(payload.source) ? payload.source : null;
  if (event === 'SessionEnd') record.reason = SESSION_END_REASONS.includes(payload.reason) ? payload.reason : null;
  if (TOOL_EVENTS.includes(event)) {
    const tool = payload.tool_name;
    const input = isObject(payload.tool_input) ? payload.tool_input : {};
    record.tool = tool;
    record.toolUse = pseudo('t', payload.tool_use_id);
    if (LAUNCH_TOOLS.includes(tool)) {
      record.spawn = {
        subagentType: name(input.subagent_type),
        background: bool(input.run_in_background),
        resume: pseudo('a', input.resume)
      };
    }
    if (tool === 'SendMessage') record.sendTo = pseudo('a', input.to);
    if (LAUNCH_TOOLS.includes(tool) && event !== 'PreToolUse') {
      const response = payload.tool_response;
      if (isObject(response)) {
        const launched = typeof response.agentId === 'string' ? response.agentId
          : (typeof response.agent_id === 'string' ? response.agent_id : null);
        record.result = { agent: pseudo('a', launched), status: token(response.status) };
      } else {
        record.result = null;
      }
    }
  }
  return record;
}
