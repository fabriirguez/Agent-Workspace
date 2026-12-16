// Normalized agent event record, schema version 1 (ADR-004 section 3).
//
// Dependency-free: imported by the hook collector on every invocation.
//
// A record holds allowlisted lifecycle metadata only. Identifiers are keyed
// pseudonyms ("<kind>_" + 12 hex digits) computed with the project's local
// key; raw identifiers, prompts, tool inputs and outputs, assistant messages,
// transcript paths, working directories and environment values are never
// stored. `prompt` is the pseudonym of the hook's prompt_id and is used only to
// recognise duplicate deliveries of the same hook event; it is never parent
// evidence.
import { PROJECT_ID } from '../shared/projects.mjs';

export const SCHEMA_VERSION = 1;
export const MAX_RECORD_BYTES = 4000;

export const RECORDED_EVENTS = Object.freeze([
  'SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop',
  'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'Interrupt'
]);
export const TOOL_EVENTS = Object.freeze(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
export const LAUNCH_TOOLS = Object.freeze(['Agent', 'Task']);
export const AGENT_TOOLS = Object.freeze([...LAUNCH_TOOLS, 'SendMessage']);
export const SESSION_SOURCES = Object.freeze(['startup', 'resume', 'clear', 'compact', 'fork']);
export const SESSION_END_REASONS = Object.freeze(['clear', 'resume', 'logout', 'prompt_input_exit', 'bypass_permissions_disabled', 'other']);

export const PATTERNS = Object.freeze({
  id: /^[0-9a-f]{16}$/,
  at: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
  session: /^s_[0-9a-f]{12}$/,
  agent: /^a_[0-9a-f]{12}$/,
  prompt: /^q_[0-9a-f]{12}$/,
  toolUse: /^t_[0-9a-f]{12}$/,
  name: /^[A-Za-z0-9_.:-]{1,64}$/,
  token: /^[a-z_]{1,32}$/
});

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nullableMatch = (v, re) => v === null || (typeof v === 'string' && re.test(v));
const nullableBool = v => v === null || typeof v === 'boolean';
const exactKeys = (obj, keys) => {
  const actual = Object.keys(obj);
  return actual.length === keys.length && keys.every(k => Object.hasOwn(obj, k));
};

/** The keys a valid record of `event` (with `tool`) has, in canonical order. */
export function recordKeys(event, tool) {
  const keys = ['v', 'id', 'at', 'project', 'event', 'session', 'agent', 'agentType', 'prompt'];
  if (event === 'SessionStart') keys.push('source');
  if (event === 'SessionEnd') keys.push('reason');
  if (TOOL_EVENTS.includes(event)) {
    keys.push('tool', 'toolUse');
    if (LAUNCH_TOOLS.includes(tool)) keys.push('spawn');
    if (tool === 'SendMessage') keys.push('sendTo');
    if (LAUNCH_TOOLS.includes(tool) && event !== 'PreToolUse') keys.push('result');
  }
  return keys;
}

/**
 * Strict validation of a parsed record. Returns true only for a version 1
 * record with exactly the allowlisted keys of its event and valid values.
 * `project`, when given, must match the record's project.
 */
export function validateRecord(r, project) {
  if (!isObject(r) || r.v !== SCHEMA_VERSION) return false;
  if (!RECORDED_EVENTS.includes(r.event)) return false;
  const tool = TOOL_EVENTS.includes(r.event) ? r.tool : undefined;
  if (TOOL_EVENTS.includes(r.event) && !AGENT_TOOLS.includes(tool)) return false;
  if (!exactKeys(r, recordKeys(r.event, tool))) return false;
  if (typeof r.id !== 'string' || !PATTERNS.id.test(r.id)) return false;
  if (typeof r.at !== 'string' || !PATTERNS.at.test(r.at) || Number.isNaN(Date.parse(r.at))) return false;
  if (typeof r.project !== 'string' || !PROJECT_ID.test(r.project) || (project !== undefined && r.project !== project)) return false;
  if (typeof r.session !== 'string' || !PATTERNS.session.test(r.session)) return false;
  if (!nullableMatch(r.agent, PATTERNS.agent)) return false;
  if (!nullableMatch(r.agentType, PATTERNS.name)) return false;
  if (!nullableMatch(r.prompt, PATTERNS.prompt)) return false;
  if (r.event === 'SessionStart' && !(r.source === null || SESSION_SOURCES.includes(r.source))) return false;
  if (r.event === 'SessionEnd' && !(r.reason === null || SESSION_END_REASONS.includes(r.reason))) return false;
  if (tool !== undefined) {
    if (!nullableMatch(r.toolUse, PATTERNS.toolUse)) return false;
    if (LAUNCH_TOOLS.includes(tool)) {
      const s = r.spawn;
      if (!isObject(s) || !exactKeys(s, ['subagentType', 'background', 'resume'])) return false;
      if (!nullableMatch(s.subagentType, PATTERNS.name) || !nullableBool(s.background) || !nullableMatch(s.resume, PATTERNS.agent)) return false;
      if (r.event !== 'PreToolUse') {
        const res = r.result;
        if (res !== null) {
          if (!isObject(res) || !exactKeys(res, ['agent', 'status'])) return false;
          if (!nullableMatch(res.agent, PATTERNS.agent) || !nullableMatch(res.status, PATTERNS.token)) return false;
        }
      }
    }
    if (tool === 'SendMessage' && !nullableMatch(r.sendTo, PATTERNS.agent)) return false;
  }
  return true;
}
