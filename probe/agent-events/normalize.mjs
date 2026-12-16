// Agent event probe: privacy-filtering normalizer (Phase 1B.1, diagnostic).
//
// Turns one Claude Code hook payload into a minimal, allowlisted lifecycle
// record. Nothing outside the allowlist is kept: no prompts, tool inputs or
// outputs, assistant messages, transcript paths, working directories or raw
// identifiers. Identifiers are replaced by keyed pseudonyms (HMAC-SHA256 with
// a local per-store key), so records can be correlated without revealing the
// original values. For schema discovery, the record also keeps the NAMES of
// the payload's top-level keys (and of the Agent tool's input and response),
// never their values.
import { createHmac } from 'node:crypto';

export const SCHEMA_VERSION = 1;

// Hook events the probe records. Anything else is ignored.
export const RECORDED_EVENTS = Object.freeze([
  'SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop',
  'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'Interrupt'
]);
// Tools whose use matters for the agent hierarchy.
export const AGENT_TOOLS = Object.freeze(['Agent', 'Task', 'SendMessage']);

const SESSION_SOURCES = new Set(['startup', 'resume', 'clear', 'compact', 'fork']);
const SESSION_END_REASONS = new Set(['clear', 'resume', 'logout', 'prompt_input_exit', 'other']);
const NAME = /^[A-Za-z0-9_.:-]{1,64}$/;   // agent type / tool names
const KEY = /^[A-Za-z0-9_]{1,64}$/;       // payload key names
const TOKEN = /^[a-z_]{1,32}$/;           // small enumerated values

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const keyNames = obj => (isObject(obj) ? Object.keys(obj).filter(k => KEY.test(k)).sort() : null);
const name = v => (typeof v === 'string' && NAME.test(v) ? v : null);
const bool = v => (typeof v === 'boolean' ? v : null);

/** Keyed pseudonym for an identifier; `kind` keeps namespaces apart. */
export function pseudonymizer(key) {
  if (!Buffer.isBuffer(key) || key.length < 16) throw new Error('pseudonymization key must be at least 16 bytes');
  return (kind, value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 512) return null;
    return `${kind}_${createHmac('sha256', key).update(`${kind}:${value}`).digest('hex').slice(0, 12)}`;
  };
}

/**
 * Normalizes one hook payload. Returns null for anything that is not a
 * recorded lifecycle event. `context` carries collector facts that are not in
 * the payload: the project label, the receive time and the hook process's
 * parent PID (pseudonymized, to tell apart processes that ran the hooks).
 */
export function normalizeHookPayload(payload, { pseudo, project, receivedAt, parentPid = null }) {
  if (!isObject(payload)) return null;
  const event = payload.hook_event_name;
  if (!RECORDED_EVENTS.includes(event)) return null;
  const tool = name(payload.tool_name);
  const isToolEvent = event === 'PreToolUse' || event === 'PostToolUse' || event === 'PostToolUseFailure';
  if (isToolEvent && !AGENT_TOOLS.includes(tool)) return null;

  const record = {
    v: SCHEMA_VERSION,
    at: receivedAt,
    project: typeof project === 'string' && NAME.test(project) ? project : null,
    event,
    session: pseudo('s', payload.session_id),
    agent: pseudo('a', payload.agent_id),
    agentType: name(payload.agent_type),
    process: parentPid === null ? null : pseudo('p', String(parentPid)),
    fields: keyNames(payload)
  };

  if (event === 'SessionStart') record.source = SESSION_SOURCES.has(payload.source) ? payload.source : null;
  if (event === 'SessionEnd') record.reason = SESSION_END_REASONS.has(payload.reason) ? payload.reason : null;
  if (event === 'SubagentStop' || event === 'Stop') record.stopHookActive = bool(payload.stop_hook_active);

  if (isToolEvent) {
    const input = isObject(payload.tool_input) ? payload.tool_input : {};
    record.tool = tool;
    record.toolUse = pseudo('t', payload.tool_use_id);
    record.inputFields = keyNames(payload.tool_input);
    if (tool === 'Agent' || tool === 'Task') {
      // Structural spawn metadata only; description and prompt are never kept.
      record.spawn = {
        subagentType: name(input.subagent_type),
        background: bool(input.run_in_background),
        resume: pseudo('a', input.resume)
      };
    }
    if (tool === 'SendMessage') {
      // The target may be an agent id or a name; it is always pseudonymized.
      record.sendTo = pseudo('a', input.to);
    }
    if (event !== 'PreToolUse') {
      const response = payload.tool_response;
      record.responseFields = keyNames(response);
      if (isObject(response)) {
        const launched = typeof response.agentId === 'string' ? response.agentId : (typeof response.agent_id === 'string' ? response.agent_id : null);
        record.result = {
          agent: pseudo('a', launched),
          status: typeof response.status === 'string' && TOKEN.test(response.status) ? response.status : null
        };
      }
    }
  }
  return record;
}
