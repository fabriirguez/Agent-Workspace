// Persistent task store (ADR-005): one JSON file per task.
//
//   <data>/projects/<p>/tasks/<T-XXXXXXXX>.json     the task (0600), atomic rewrites
//   <data>/projects/<p>/tasks/runs/<T-XXXXXXXX>/    bounded run metadata (0700)
//
// Task files are the source of truth. Every write replaces the whole file
// atomically; directories are real directories created one level at a time
// and links are never followed (tasks/fsafe.mjs). Records read back are
// validated strictly; a file that does not validate is ignored.
//
// The store itself takes no lock: callers that change tasks do so inside the
// runtime lock (tasks/lock.mjs), which serializes changes across processes.
//
// Stored records carry a few fields that never leave the server as-is:
// `sessionPseudonym` (the keyed pseudonym of the launched session, never the
// raw id) and `agent` (the profile snapshot taken at creation, so an approved
// task runs with the instructions that were approved).
import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { Iso, Line, TaskHandle, Text, Token } from '../shared/common-contract.mjs';
import { LIMITS, PRIORITIES, STATE_REASONS, TASK_KINDS, TASK_STATES, TERMINAL_STATES, TaskResult, TaskRevision } from '../shared/tasks-contract.mjs';
import { ACCESS_LEVELS, AGENT_ROLES, EXECUTION_PROVIDERS } from '../shared/workspace-contract.mjs';
import { PROJECT_ID } from '../shared/projects.mjs';
import { createExclusive, ensureDirs, existingDirs, listNames, readJson, UnsafePathError, writeAtomic } from './fsafe.mjs';

export const STORE_SCHEMA = 1;
export const MAX_TASK_BYTES = 1024 * 1024;
export const MAX_SCAN = 5000;
const HANDLE_FILE = /^(T-[A-Z2-7]{8})\.json$/;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Legal state transitions. Terminal states have none. */
export const TRANSITIONS = Object.freeze({
  'awaiting-approval': Object.freeze(['queued', 'blocked', 'rejected', 'cancelled', 'failed']),
  blocked: Object.freeze(['queued', 'failed', 'cancelled']),
  queued: Object.freeze(['running', 'failed', 'cancelled']),
  running: Object.freeze(['completed', 'failed', 'cancelled', 'interrupted']),
  completed: Object.freeze([]),
  failed: Object.freeze([]),
  cancelled: Object.freeze([]),
  rejected: Object.freeze([]),
  interrupted: Object.freeze([])
});
export const INITIAL_STATES = Object.freeze(['awaiting-approval', 'queued', 'blocked']);

/** Reasons that may accompany each state. */
export const STATE_REASONS_BY_STATE = Object.freeze({
  'awaiting-approval': Object.freeze(['approval-required']),
  queued: Object.freeze(['none', 'approved']),
  blocked: Object.freeze(['dependency-waiting']),
  running: Object.freeze(['none', 'approved']),
  completed: Object.freeze(['none']),
  failed: Object.freeze(['dependency-failed', 'timeout', 'budget', 'turns', 'provider-error', 'provider-unavailable', 'policy-denied', 'invalid-output']),
  cancelled: Object.freeze(['cancelled-by-request']),
  rejected: Object.freeze(['rejected-by-owner']),
  interrupted: Object.freeze(['workspace-restart'])
});

export const isTerminal = state => TERMINAL_STATES.includes(state);
export const canTransition = (from, to) => Boolean(TRANSITIONS[from]?.includes(to));

export class TaskStateError extends Error {
  constructor(code, detail) {
    super(`${code}${detail ? `: ${detail}` : ''}`);
    this.name = 'TaskStateError';
    this.code = code;   // 'illegal-transition' | 'invalid-reason' | 'not-found' | 'invalid-record'
    this.detail = detail ?? null;
  }
}

export const PSEUDONYM = /^s_[0-9a-f]{12}$/;

export const AgentSnapshot = z.strictObject({
  role: z.enum(AGENT_ROLES),
  model: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).nullable(),
  instructions: Text(4000),
  subagents: z.boolean()
});

const Limits = z.strictObject({
  timeoutMinutes: z.number().int().min(1).max(120),
  maxBudgetUsd: z.number().min(0.01).max(20),
  maxTurns: z.number().int().min(1).max(200)
});

export const StoredTask = z.strictObject({
  schema: z.literal(STORE_SCHEMA),
  handle: TaskHandle,
  project: z.string().regex(PROJECT_ID),
  title: Line(LIMITS.titleMax),
  instructions: Text(LIMITS.instructionsMax, 1),
  kind: z.enum(TASK_KINDS),
  provider: z.enum(EXECUTION_PROVIDERS),
  profile: Token.nullable(),
  agent: AgentSnapshot,
  access: z.enum(ACCESS_LEVELS),
  priority: z.enum(PRIORITIES),
  state: z.enum(TASK_STATES),
  stateReason: z.enum(STATE_REASONS),
  createdAt: Iso,
  updatedAt: Iso,
  startedAt: Iso.nullable(),
  finishedAt: Iso.nullable(),
  approvedAt: Iso.nullable(),
  createdBy: z.enum(['model', 'panel']),
  dependsOn: z.array(TaskHandle).max(LIMITS.dependsOnMax),
  contextFrom: z.array(TaskHandle).max(LIMITS.dependsOnMax),
  includeMemory: z.boolean(),
  limits: Limits,
  sessionPseudonym: z.string().regex(PSEUDONYM).nullable(),
  revision: TaskRevision.nullable().optional(),   // absent in records written before v1.0.0-rc.2
  usage: z.strictObject({
    costUsd: z.number().min(0).max(10_000).nullable(),
    durationMs: z.number().int().min(0).nullable(),
    turns: z.number().int().min(0).nullable()
  }),
  progress: z.array(z.strictObject({ at: Iso, event: Token })).max(LIMITS.progressMax),
  result: TaskResult.nullable()
});

/** A new random handle: "T-" and 8 base32 characters (40 bits). */
export function newHandle(random = randomBytes) {
  const bytes = random(5);
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let out = '';
  for (let i = 7; i >= 0; i--) out += BASE32[Number((bits >> BigInt(i * 5)) & 31n)];
  return `T-${out}`;
}

/** Appends a progress event; the oldest events after the first are dropped beyond the bound. */
export function pushProgress(record, event, at) {
  const progress = [...record.progress, { at, event }];
  while (progress.length > LIMITS.progressMax) progress.splice(1, 1);
  return progress;
}

const stampOf = info => `${info.ino}:${info.size}:${info.mtimeMs}`;

export function createTaskStore({ dataDir, now = () => new Date(), random = randomBytes, maxScan = MAX_SCAN } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.startsWith('/')) throw new Error('dataDir must be an absolute path');
  // Parsed records by file, keyed by inode, size and modification time. Every
  // write is a rename, so a changed file always has a new stamp.
  const cache = new Map();
  const iso = () => now().toISOString();

  const tasksSegments = project => ['projects', project, 'tasks'];
  const checkProject = project => {
    if (typeof project !== 'string' || !PROJECT_ID.test(project)) throw new TaskStateError('invalid-record', 'project');
  };

  /** The tasks directory, created when `create` is true; null when absent. */
  function tasksDir(project, { create = false } = {}) {
    checkProject(project);
    return create ? ensureDirs(dataDir, tasksSegments(project)) : existingDirs(dataDir, tasksSegments(project));
  }

  /** The run directory of a task (created, mode 0700). */
  function runDir(project, handle) {
    checkProject(project);
    if (!TaskHandle.safeParse(handle).success) throw new TaskStateError('invalid-record', 'handle');
    return ensureDirs(dataDir, [...tasksSegments(project), 'runs', handle]);
  }

  function parse(value, project, handle) {
    const r = StoredTask.safeParse(value);
    if (!r.success || r.data.project !== project || r.data.handle !== handle) return null;
    return r.data;
  }

  function readFile(dir, project, handle) {
    const file = join(dir, `${handle}.json`);
    let info;
    try { info = lstatSync(file); } catch (e) { if (e.code === 'ENOENT') { cache.delete(file); return null; } throw e; }
    if (!info.isFile()) return null;
    const stamp = stampOf(info);
    const hit = cache.get(file);
    if (hit && hit.stamp === stamp) { if (hit.record) trackActive(project, hit.record); return hit.record; }
    let value;
    try { value = readJson(file, MAX_TASK_BYTES); } catch (e) { if (e instanceof UnsafePathError) return null; throw e; }
    const record = value === null ? null : parse(value, project, handle);
    cache.set(file, { stamp, record });
    if (record) trackActive(project, record);
    return record;
  }

  /** The task record, or null when it does not exist or is invalid. */
  function read(project, handle) {
    if (!TaskHandle.safeParse(handle).success) return null;
    const dir = tasksDir(project);
    return dir ? readFile(dir, project, handle) : null;
  }

  function write(record) {
    const checked = StoredTask.parse(record);
    const dir = tasksDir(checked.project, { create: true });
    writeAtomic(join(dir, `${checked.handle}.json`), JSON.stringify(checked, null, 1) + '\n');
    return checked;
  }

  /**
   * Creates a task. `init` holds the validated task fields; the store assigns
   * the handle, the timestamps and the first progress events.
   */
  function create(project, init) {
    checkProject(project);
    if (!INITIAL_STATES.includes(init.state)) throw new TaskStateError('illegal-transition', `initial ${init.state}`);
    if (!STATE_REASONS_BY_STATE[init.state].includes(init.stateReason)) throw new TaskStateError('invalid-reason', init.stateReason);
    const at = iso();
    const dir = tasksDir(project, { create: true });
    const events = init.state === 'awaiting-approval' ? ['created', 'approval-requested'] : init.state === 'blocked' ? ['created', 'blocked'] : ['created', 'queued'];
    for (let attempt = 0; attempt < 16; attempt++) {
      const handle = newHandle(random);
      const record = StoredTask.parse({
        schema: STORE_SCHEMA,
        handle,
        project,
        title: init.title,
        instructions: init.instructions,
        kind: init.kind,
        provider: init.provider,
        profile: init.profile ?? null,
        agent: init.agent,
        access: init.access,
        priority: init.priority,
        state: init.state,
        stateReason: init.stateReason,
        createdAt: at,
        updatedAt: at,
        startedAt: null,
        finishedAt: null,
        approvedAt: null,
        createdBy: init.createdBy,
        dependsOn: init.dependsOn ?? [],
        contextFrom: init.contextFrom ?? [],
        includeMemory: init.includeMemory ?? false,
        limits: init.limits,
        sessionPseudonym: null,
        revision: null,
        usage: { costUsd: null, durationMs: null, turns: null },
        progress: events.map(event => ({ at, event })),
        result: null
      });
      if (createExclusive(join(dir, `${handle}.json`), JSON.stringify(record, null, 1) + '\n')) { trackActive(project, record); return record; }
    }
    throw new Error('could not allocate a task handle');
  }

  /**
   * Moves a task to `to` with `reason`, applying `patch` (other fields) and a
   * progress event. Throws TaskStateError for unknown tasks, illegal
   * transitions and reasons that do not belong to the target state.
   */
  function transition(project, handle, to, reason, { patch = {}, event = to } = {}) {
    const record = read(project, handle);
    if (!record) throw new TaskStateError('not-found', handle);
    if (!canTransition(record.state, to)) throw new TaskStateError('illegal-transition', `${record.state} -> ${to}`);
    if (!STATE_REASONS_BY_STATE[to]?.includes(reason)) throw new TaskStateError('invalid-reason', `${to}/${reason}`);
    const at = iso();
    const next = {
      ...record,
      ...patch,
      state: to,
      stateReason: reason,
      updatedAt: at,
      progress: pushProgress(record, event, at)
    };
    if (to === 'running' && next.startedAt === null) next.startedAt = at;
    if (isTerminal(to) && next.finishedAt === null) next.finishedAt = at;
    { const written = write(next); trackActive(project, written ?? next); return written; }
  }

  /**
   * Changes fields other than the state (usage, session, progress). The
   * state, reason and identity fields cannot be changed this way.
   */
  function patch(project, handle, fields, { event = null, events = event ? [event] : [] } = {}) {
    const record = read(project, handle);
    if (!record) throw new TaskStateError('not-found', handle);
    for (const key of ['schema', 'handle', 'project', 'state', 'stateReason', 'createdAt']) {
      if (Object.hasOwn(fields, key)) throw new TaskStateError('invalid-record', key);
    }
    const at = iso();
    const next = { ...record, ...fields, updatedAt: at };
    for (const e of events) next.progress = pushProgress(next, e, at);
    { const written = write(next); trackActive(project, written ?? next); return written; }
  }

  // Non-terminal tasks known to this process, per project. Seeded once per
  // project by a full scan, then kept current by every read, so a queued or
  // blocked task is never hidden by newer files (review finding 5).
  const activeHandles = new Map();
  const SEED_SCAN_MAX = 100_000;

  // Updates the active set of a project once it has been seeded by list().
  function trackActive(project, record) {
    const set = activeHandles.get(project);
    if (!set || !record?.handle) return;
    if (isTerminal(record.state)) set.delete(record.handle); else set.add(record.handle);
  }

  /**
   * Task records of a project: the `maxScan` most recently modified files,
   * plus every non-terminal task, with `truncated` when files were left out.
   */
  function list(project) {
    const dir = tasksDir(project);
    if (!dir) return { records: [], truncated: false };
    const names = listNames(dir).filter(n => HANDLE_FILE.test(n));
    if (!activeHandles.has(project)) {
      activeHandles.set(project, new Set());
      for (const name of names.slice(0, SEED_SCAN_MAX)) {
        const record = readFile(dir, project, HANDLE_FILE.exec(name)[1]);
        if (record) trackActive(project, record);
      }
    }
    const mtime = name => { try { return lstatSync(join(dir, name)).mtimeMs; } catch { return 0; } };
    const ordered = names.length > maxScan
      ? names.map(n => [n, mtime(n)]).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).map(([n]) => n)
      : [...names].sort();
    const window = new Set(ordered.slice(0, maxScan));
    for (const handle of activeHandles.get(project)) window.add(`${handle}.json`);
    const truncated = names.length > window.size;
    const records = [];
    const seen = new Set();
    for (const name of window) {
      if (!HANDLE_FILE.test(name)) continue;
      const handle = HANDLE_FILE.exec(name)[1];
      seen.add(join(dir, name));
      const record = readFile(dir, project, handle);
      if (record) { records.push(record); trackActive(project, record); }
      else activeHandles.get(project).delete(handle);
    }
    for (const file of cache.keys()) if (file.startsWith(dir + '/') && !seen.has(file)) cache.delete(file);
    return { records, truncated };
  }

  /** Project ids that have a tasks directory. */
  function projects() {
    const base = existingDirs(dataDir, ['projects']);
    if (!base) return [];
    return listNames(base).filter(p => PROJECT_ID.test(p)).filter(p => {
      try { return tasksDir(p) !== null; } catch { return false; }
    }).sort();
  }

  return { dataDir, tasksDir, runDir, read, create, transition, patch, list, projects, now: iso };
}
