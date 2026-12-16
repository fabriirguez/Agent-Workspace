// Task scheduler (ADR-005, "Execution model").
//
// - Order: priority (urgent > high > normal > low), then creation time (FIFO).
// - Dependencies: a task with `dependsOn` is `blocked` until every dependency
//   is `completed` with a result whose status is not `failed`; any other end
//   (failed, cancelled, rejected, interrupted, missing, failed result) fails it
//   with `dependency-failed`.
// - Concurrency: per project `policy.maxConcurrent`, plus a global cap.
// - Several MCP server processes share the data directory. Scheduling
//   decisions run inside the runtime lock (tasks/lock.mjs) and every running
//   task has a claim file <data>/runtime/claims/<project>.<handle>.json created
//   exclusively, so exactly one process runs a task. Claims record the owner
//   (pid + start marker) and the provider child, and count against the caps.
// - Recovery: a `running` task whose claim is missing or whose owner process
//   no longer exists becomes `interrupted` (workspace-restart); a provider
//   child left behind by a dead owner is stopped (verified by its marker).
// - Cancellation: queued, blocked and awaiting tasks are cancelled directly;
//   a running task is marked cancelled and its owner (this or another process,
//   which polls the task file while it runs) stops the provider.
// - Timeouts: SIGTERM, then SIGKILL (providers/process.mjs).
// - A tick runs on task creation, on completion and on every tasks tool call.
//   No timer keeps the process alive (every timer is unref'ed).
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ensureKey } from '../events/layout.mjs';
import { pseudonymizer } from '../events/normalize.mjs';
import { emptyUsage, PolicyError } from '../providers/adapter.mjs';
import { recordVerifiedRun } from '../providers/index.mjs';
import { createExclusive, ensureDirs, existingDirs, listNames, readJson, removeFile, writeAtomic } from './fsafe.mjs';
import { withLock } from './lock.mjs';
import { policyDenial, startDenial } from './policy.mjs';
import { ownMarker, processAlive, processStartMarker, signalGroup } from './process.mjs';
import { KIND_ROLE, preamble, taskPrompt } from './prompt.mjs';
import { normalizeResult, redactor, verifyEvidence } from './results.mjs';
import { isTerminal, TaskStateError } from './store.mjs';
import { readRevision } from '../workspace/revision.mjs';

export const GLOBAL_CAP = 4;
// A run whose deadline passed by this much is stopped by any process's tick,
// even if its owner's own timer did not fire.
export const DEADLINE_GRACE_MS = 30_000;
export const PRIORITY_RANK = Object.freeze({ urgent: 0, high: 1, normal: 2, low: 3 });
const CLAIM_FILE = /^([a-z][a-z0-9-]{1,31})\.(T-[A-Z2-7]{8})\.json$/;
const claimKey = (project, handle) => `${project}.${handle}`;

/** Queue order: priority first, then creation time, then handle. */
export function queueOrder(a, b) {
  return (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) ||
    (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) ||
    (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0);
}

export function createScheduler({
  store, registry, dataDir, configFile, adapters, deps = {}, globalCap = GLOBAL_CAP,
  pollMs = 1000, timeoutMs = null, home = registry.home
}) {
  const active = new Map();      // claim key -> { run, cancelled }
  // Finalizations that could not be written yet (lock busy, transient I/O):
  // claim key -> () => void, retried under the lock on every pass.
  const pendingFinal = new Map();
  const launches = new Set();    // promises of runs started by this instance
  let ticking = null;
  let again = false;

  // ------------------------------------------------------------ claims

  const claimsDir = () => ensureDirs(dataDir, ['runtime', 'claims']);
  const claimFile = key => join(claimsDir(), `${key}.json`);
  /** Removes a claim without creating anything (the data directory may be gone). */
  function releaseClaim(key) {
    const dir = existingDirs(dataDir, ['runtime', 'claims']);
    if (dir) removeFile(join(dir, `${key}.json`));
  }

  /** Claim records by key; empty when the claims directory does not exist (nothing is created). */
  function readClaims() {
    const dir = existingDirs(dataDir, ['runtime', 'claims']);
    const out = new Map();
    if (!dir) return out;
    for (const name of listNames(dir)) {
      const m = CLAIM_FILE.exec(name);
      if (!m) continue;
      let claim = null;
      try { claim = readJson(join(dir, name), 8192); } catch { claim = null; }
      out.set(claimKey(m[1], m[2]), claim && typeof claim === 'object' ? claim : {});
    }
    return out;
  }

  const ownerAlive = claim => Number.isInteger(claim?.pid) && processAlive(claim.pid, claim.marker ?? null);

  /**
   * Stops the provider child recorded in a claim (process group), only if
   * its start marker still matches: used for children left behind by a dead
   * owner and for runs far past their deadline.
   */
  function stopChild(claim, first = 'SIGTERM') {
    const child = claim?.child;
    if (!Number.isInteger(child?.pid) || typeof child.marker !== 'string') return;
    if (!processAlive(child.pid, child.marker)) return;
    signalGroup(child.pid, first);
    if (first !== 'SIGKILL') setTimeout(() => { if (processAlive(child.pid, child.marker)) signalGroup(child.pid, 'SIGKILL'); }, 5000).unref();
  }

  const runLimitMs = task => timeoutMs ?? task.limits.timeoutMinutes * 60_000;

  // ------------------------------------------------------------ dependencies

  /** 'ready' | 'waiting' | 'failed' for a list of dependency handles. */
  function dependencyState(project, handles, index = null) {
    let waiting = false;
    for (const h of handles) {
      const d = index?.get(h) ?? store.read(project, h);
      if (!d) return 'failed';
      if (d.state === 'completed') {
        if (!d.result || d.result.status === 'failed') return 'failed';
        continue;
      }
      if (isTerminal(d.state)) return 'failed';
      waiting = true;
    }
    return waiting ? 'waiting' : 'ready';
  }

  // ------------------------------------------------------------ planning (inside the lock)

  /** One state change during a pass; a task that cannot be changed is skipped, not fatal. */
  function move(project, handle, to, reason, event) {
    try {
      store.transition(project, handle, to, reason, { event });
      return true;
    } catch {
      return false;
    }
  }

  function plan() {
    const claims = readClaims();
    const live = new Map();
    const nowMs = Date.now();
    for (const [key, claim] of claims) {
      if (ownerAlive(claim)) {
        live.set(key, claim);
        // Deadline enforcement across processes (defense in depth).
        if (!claim.finished && Number.isFinite(claim.deadline) && nowMs > claim.deadline + DEADLINE_GRACE_MS) stopChild(claim, 'SIGKILL');
        continue;
      }
      stopChild(claim);
      releaseClaim(key);
    }

    const byProject = new Map();
    for (const project of store.projects()) byProject.set(project, store.list(project).records);

    // Recovery: running without a live owner.
    for (const [project, records] of byProject) {
      for (const r of records) {
        if (r.state === 'running' && !live.has(claimKey(project, r.handle))) move(project, r.handle, 'interrupted', 'workspace-restart', 'interrupted');
      }
    }

    // Dependencies, until nothing changes (chains resolve in one tick).
    for (const [project] of byProject) {
      for (let pass = 0; pass < 16; pass++) {
        const records = store.list(project).records;
        const index = new Map(records.map(r => [r.handle, r]));
        let changed = false;
        for (const r of records) {
          if (r.state !== 'blocked') continue;
          const d = dependencyState(project, r.dependsOn, index);
          if (d === 'ready') changed = move(project, r.handle, 'queued', r.approvedAt ? 'approved' : 'none', 'unblocked') || changed;
          else if (d === 'failed') changed = move(project, r.handle, 'failed', 'dependency-failed', 'dependency-failed') || changed;
        }
        if (!changed) break;
      }
      byProject.set(project, store.list(project).records);
    }

    if (registry.load().source === 'invalid') return [];

    // A finished claim (provider done, result not recorded yet) protects its
    // task from recovery but does not occupy a slot.
    const runningIn = project => [...live.values()].filter(c => c.project === project && !c.finished).length;
    let running = [...live.values()].filter(c => !c.finished).length;
    const queued = [];
    for (const [project, records] of byProject) for (const r of records) if (r.state === 'queued') queued.push(r);
    queued.sort(queueOrder);
    const starts = [];
    const extra = new Map();
    for (const r of queued) {
      if (running >= globalCap) break;
      const project = r.project;
      const config = registry.get(project);
      if (!config) { move(project, r.handle, 'failed', 'policy-denied', 'policy-denied'); continue; }
      if (runningIn(project) + (extra.get(project) ?? 0) >= config.policy.maxConcurrent) continue;
      if (startDenial(config, r)) { move(project, r.handle, 'failed', 'policy-denied', 'policy-denied'); continue; }
      const adapter = adapters[r.provider];
      const roots = registry.absoluteRoots(project);
      if (!adapter?.installed() || roots.length === 0) { move(project, r.handle, 'failed', 'provider-unavailable', 'provider-unavailable'); continue; }
      const key = claimKey(project, r.handle);
      const claim = { project, handle: r.handle, pid: process.pid, marker: ownMarker(), claimedAt: new Date(nowMs).toISOString(), deadline: nowMs + runLimitMs(r), child: null };
      if (!createExclusive(claimFile(key), JSON.stringify(claim))) continue;
      // A claim never outlives a failed start.
      if (!move(project, r.handle, 'running', r.approvedAt ? 'approved' : 'none', 'started')) { releaseClaim(key); continue; }
      starts.push({ project, handle: r.handle, root: roots[0], roots, config, claim });
      running += 1;
      extra.set(project, (extra.get(project) ?? 0) + 1);
    }
    return starts;
  }

  // ------------------------------------------------------------ runs

  async function prepare(task, start) {
    const runDir = store.runDir(task.project, task.handle);
    const contextItems = task.contextFrom.map(h => {
      const c = store.read(task.project, h);
      return c ? { handle: h, title: c.title, state: c.state, result: c.result } : { handle: h, title: h, state: 'missing', result: null };
    });
    let memory = null;
    const events = [];
    if (task.includeMemory) {
      if (typeof deps.memoryContext === 'function') {
        try {
          const m = await deps.memoryContext(task.project, task.title);
          memory = typeof m === 'string' ? m : typeof m?.markdown === 'string' ? m.markdown : null;
        } catch { memory = null; }
      }
      events.push(memory ? 'memory-included' : 'memory-unavailable');
    }
    if (contextItems.length) events.push('context-included');
    const systemPrompt = preamble({
      role: task.agent.role ?? KIND_ROLE[task.kind], access: task.access, projectLabel: start.config.label, provider: task.provider,
      profileInstructions: task.agent.instructions, subagents: task.agent.subagents
    });
    const prompt = taskPrompt({ task, contextItems, memory });
    const limitMs = runLimitMs(task);
    if (task.provider === 'claude-code') {
      const sessionId = randomUUID();
      ensureDirs(dataDir, ['projects', task.project]);
      const pseudonym = pseudonymizer(ensureKey(dataDir, task.project))('s', sessionId);
      return {
        runDir, events, sessionId, pseudonym,
        ctx: { root: start.root, runDir, dataDir, configFile, sessionId, systemPrompt, prompt, policy: start.config.policy, timeoutMs: limitMs }
      };
    }
    return {
      runDir, events, sessionId: null, pseudonym: null,
      ctx: { root: start.root, runDir, prompt: `${systemPrompt}\n\n${prompt}`, projectConfig: start.config, timeoutMs: limitMs }
    };
  }

  function writeMeta(runDir, fields) {
    try { writeAtomic(join(runDir, 'meta.json'), JSON.stringify(fields, null, 2) + '\n'); } catch { /* metadata is best effort */ }
  }

  async function launch(start) {
    const { project, handle } = start;
    const key = claimKey(project, handle);
    const entry = { run: null, cancelled: false };
    active.set(key, entry);
    let outcome;
    let prepared = null;
    let watcher = null;
    let task = null;
    try {
      task = store.read(project, handle);
      if (!task) throw new TaskStateError('not-found', handle);
      prepared = await prepare(task, start);
      const started = await withLock(dataDir, () => {
        const cur = store.read(project, handle);
        if (cur?.state !== 'running') return false;
        store.patch(project, handle, { sessionPseudonym: prepared.pseudonym, revision: readRevision(start.root) }, { events: [...prepared.events, 'provider-started'] });
        return true;
      });
      if (!started || entry.cancelled) {
        outcome = { status: 'cancelled', reason: 'cancelled-by-request', output: null, usage: emptyUsage(), meta: {} };
      } else {
        const run = adapters[task.provider].submit(task, prepared.ctx);
        entry.run = run;
        if (run.pid) {
          try { writeAtomic(claimFile(key), JSON.stringify({ ...start.claim, child: { pid: run.pid, marker: processStartMarker(run.pid) } })); } catch { /* claim stays without child */ }
        }
        watcher = setInterval(() => {
          if (Date.now() > start.claim.deadline) run.cancel('timeout');
          try {
            const cur = store.read(project, handle);
            if (!cur || cur.state !== 'running') run.cancel('cancelled');
          } catch { /* keep running; the timeout still applies */ }
        }, pollMs);
        watcher.unref();
        if (entry.cancelled) run.cancel('cancelled');
        outcome = await run.result;
      }
    } catch (e) {
      outcome = { status: 'failed', reason: e instanceof PolicyError ? 'policy-denied' : 'provider-error', output: null, usage: emptyUsage(), meta: {} };
    } finally {
      if (watcher) clearInterval(watcher);
    }

    let state = outcome.status;
    let reason = outcome.reason;
    // A run stopped from outside after its deadline is a timeout.
    if (state === 'failed' && reason === 'provider-error' && Date.now() >= start.claim.deadline) reason = 'timeout';
    let result = null;
    if (outcome.output) {
      const redact = redactor({ roots: start.roots, home, secrets: [prepared?.sessionId, dataDir, prepared?.runDir].filter(Boolean) });
      const normalized = normalizeResult(outcome.output, { redact });
      if (normalized.ok) {
        try { result = await verifyEvidence(normalized.result, { root: start.root, roots: start.roots }); } catch { result = null; }
      }
      if (!result && state === 'completed') { state = 'failed'; reason = 'invalid-output'; }
    }
    if (prepared?.runDir) writeMeta(prepared.runDir, { provider: task?.provider ?? null, state, reason, ...outcome.meta });

    const finalize = () => {
      const cur = store.read(project, handle);
      if (cur?.state === 'running') {
        const patch = { usage: outcome.usage, result };
        if (state === 'completed') store.transition(project, handle, 'completed', 'none', { patch, event: 'completed' });
        else if (state === 'cancelled') store.transition(project, handle, 'cancelled', 'cancelled-by-request', { patch, event: 'cancelled' });
        else store.transition(project, handle, 'failed', reason, { patch, event: reason === 'timeout' ? 'timeout' : 'failed' });
      } else if (cur && isTerminal(cur.state) && entry.run) {
        store.patch(project, handle, { usage: outcome.usage }, { event: 'provider-stopped' });
      }
    };
    let finalized = false;
    for (let attempt = 0; attempt < 3 && !finalized; attempt++) {
      try {
        await withLock(dataDir, () => { finalize(); });
        finalized = true;
      } catch {
        // Lock busy or the task file cannot be written right now.
      }
    }
    // The provider has finished, so its slot is freed either way. A result
    // that could not be recorded yet keeps the claim, marked finished: the
    // claim no longer counts as a running slot but still protects the task
    // from recovery while this process lives, and every later pass retries
    // the finalization (review finding 4 and its follow-up).
    if (finalized) {
      releaseClaim(key);
    } else {
      pendingFinal.set(key, finalize);
      try { writeAtomic(claimFile(key), JSON.stringify({ ...start.claim, child: null, finished: true })); } catch { releaseClaim(key); }
    }
    active.delete(key);
    if (state === 'completed' && task?.provider === 'claude-code') {
      try { recordVerifiedRun(dataDir, 'claude-code', new Date().toISOString()); } catch { /* evidence only */ }
    }
    tick();
  }

  // ------------------------------------------------------------ public API

  /** Runs one scheduling pass (single flight; a call during a pass schedules another). */
  function tick() {
    if (ticking) { again = true; return ticking; }
    ticking = (async () => {
      // Yield first: without it a pass with nothing to do would finish
      // synchronously and reset `ticking` before it is assigned.
      await null;
      try {
        do {
          again = false;
          let starts = [];
          // Nothing to schedule or recover without a tasks directory; the
          // data directory is not touched then.
          let work = false;
          try { work = store.projects().length > 0; } catch { work = false; }
          if (pendingFinal.size > 0) {
            try {
              await withLock(dataDir, () => {
                for (const [key, finalize] of [...pendingFinal]) {
                  try { finalize(); pendingFinal.delete(key); releaseClaim(key); } catch { /* retried on the next pass */ }
                }
              });
            } catch { /* lock busy: next pass */ }
          }
          if (work) {
            try { starts = await withLock(dataDir, plan); } catch { starts = []; }
          }
          for (const s of starts) {
            const p = launch(s).catch(() => {});
            launches.add(p);
            p.finally(() => launches.delete(p));
          }
        } while (again);
      } finally {
        ticking = null;
      }
    })();
    return ticking;
  }

  /**
   * Resolves when this instance has no pass and no run in progress (tests,
   * orderly shutdown). Yields to the event loop between rounds and gives up
   * after a bounded number of rounds instead of spinning.
   */
  async function idle({ rounds = 10_000 } = {}) {
    for (let i = 0; i < rounds && (ticking || launches.size); i++) {
      await Promise.allSettled([ticking, ...launches]);
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  /**
   * Creates a task. `init` holds fields validated by the caller (policy,
   * profile, provider). Dependencies and context tasks must exist in the
   * same project. Write tasks wait for an owner decision.
   */
  async function create(project, init) {
    const record = await withLock(dataDir, () => {
      for (const h of [...init.dependsOn, ...init.contextFrom]) {
        if (!store.read(project, h)) throw new TaskStateError('not-found', 'reference');
      }
      let state = 'queued';
      let stateReason = 'none';
      if (init.access === 'write') { state = 'awaiting-approval'; stateReason = 'approval-required'; }
      else if (init.dependsOn.length && dependencyState(project, init.dependsOn) !== 'ready') { state = 'blocked'; stateReason = 'dependency-waiting'; }
      return store.create(project, { ...init, state, stateReason });
    });
    await tick();
    return store.read(project, record.handle) ?? record;
  }

  /** Cancels a task that has not finished. Cancelling a cancelled task is a no-op. */
  async function cancel(project, handle) {
    const record = await withLock(dataDir, () => {
      const cur = store.read(project, handle);
      if (!cur) throw new TaskStateError('not-found', handle);
      if (cur.state === 'cancelled') return cur;
      if (isTerminal(cur.state)) throw new TaskStateError('illegal-transition', `${cur.state} -> cancelled`);
      return store.transition(project, handle, 'cancelled', 'cancelled-by-request', { event: 'cancel-requested' });
    });
    const entry = active.get(claimKey(project, handle));
    if (entry) {
      entry.cancelled = true;
      entry.run?.cancel('cancelled');
    }
    await tick();
    return store.read(project, handle) ?? record;
  }

  /**
   * Owner decision on a task awaiting approval (app-only tool). Approval
   * re-checks the project policy: a policy narrowed since creation fails the
   * task with policy-denied.
   */
  async function decide(project, handle, decision, config) {
    const record = await withLock(dataDir, () => {
      const cur = store.read(project, handle);
      if (!cur) throw new TaskStateError('not-found', handle);
      if (cur.state !== 'awaiting-approval') throw new TaskStateError('illegal-transition', `${cur.state} -> decision`);
      if (decision === 'reject') return store.transition(project, handle, 'rejected', 'rejected-by-owner', { event: 'rejected' });
      if (policyDenial(config, cur)) {
        return store.transition(project, handle, 'failed', 'policy-denied', { event: 'policy-denied' });
      }
      const patch = { approvedAt: new Date().toISOString() };
      if (cur.dependsOn.length && dependencyState(project, cur.dependsOn) !== 'ready') {
        return store.transition(project, handle, 'blocked', 'dependency-waiting', { patch, event: 'approved' });
      }
      return store.transition(project, handle, 'queued', 'approved', { patch, event: 'approved' });
    });
    await tick();
    return store.read(project, handle) ?? record;
  }

  /** Running and queued counts and free slots for a project (outside the lock; approximate). */
  function load(project, config) {
    let live = [];
    try { live = [...readClaims().values()].filter(ownerAlive); } catch { live = []; }
    const projectRunning = live.filter(c => c.project === project).length;
    const max = config?.policy?.maxConcurrent ?? 0;
    return { slots: Math.max(0, Math.min(globalCap - live.length, max - projectRunning)), globalRunning: live.length };
  }

  return { tick, idle, create, cancel, decide, load, dependencyState, active };
}
