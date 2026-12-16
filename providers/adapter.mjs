// Common provider adapter interface (ADR-005).
//
//   id, label, capabilities          static description
//   installed()                      synchronous presence check (scheduler)
//   detect({ refresh })              { state, version, reason, capabilities } (integrations)
//   buildInvocation(task, ctx)       { command, args, cwd, env } — pure, testable
//   submit(task, ctx)                RunHandle
//
// RunHandle (one provider run):
//   pid                              child process id (process group leader) or null
//   status()                         'running' | 'finished'
//   cancel(reason)                   stops the run (SIGTERM, then SIGKILL)
//   result                           Promise<Outcome>, never rejects
//
// Outcome:
//   { status: 'completed' | 'failed' | 'cancelled',
//     reason,                        a tasks-contract STATE_REASON ('none' when completed)
//     output,                        the provider's raw structured result (untrusted) or null
//     usage: { costUsd, durationMs, turns },
//     meta }                         bounded, path-free run metadata for the run directory
//
// Execution adapters never receive a shell, arbitrary paths or arbitrary
// commands: the executable is fixed per adapter, arguments are built from the
// task's fixed fields and the project policy, and the working directory is the
// project's primary root.
import { accessSync, constants, statSync } from 'node:fs';

export class PolicyError extends Error {
  constructor(code) {
    super(code);
    this.name = 'PolicyError';
    this.code = code;   // e.g. 'write-not-allowed', 'data-sharing-disabled'
  }
}

/** True when `file` is an existing executable regular file (links followed). */
export function executable(file) {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export const VERSION = /(\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]{1,20})?)/;
export const versionOf = text => {
  const m = VERSION.exec(String(text ?? ''));
  return m ? m[1].slice(0, 60) : null;
};

export const emptyUsage = () => ({ costUsd: null, durationMs: null, turns: null });

/** Wraps a runProcess handle into a RunHandle whose result is mapped by `map`. */
export function runHandle(run, map) {
  let finished = false;
  const result = run.result.then(raw => {
    finished = true;
    return map(raw);
  });
  return {
    pid: run.pid,
    status: () => (finished ? 'finished' : 'running'),
    cancel: reason => run.cancel(reason),
    result
  };
}

/** Outcome for a run that ended without a usable answer. */
export function failedOutcome(raw, reason, extra = {}) {
  return {
    status: raw.reason && raw.reason !== 'timeout' ? 'cancelled' : 'failed',
    reason: raw.reason === 'timeout' ? 'timeout' : raw.reason ? 'cancelled-by-request' : reason,
    output: null,
    usage: { ...emptyUsage(), durationMs: raw.durationMs ?? null, ...(extra.usage ?? {}) },
    meta: extra.meta ?? {}
  };
}
