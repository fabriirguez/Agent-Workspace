// Session liveness from "claude agents --json --all", the same read-only CLI
// call the session monitor uses (core.mjs). Used only to label missing end
// events as inferred; it is never parent evidence.
//
// Raw session ids stay in memory: the reader pseudonymizes them with the
// project key before comparing them with the log and never returns them.
// Results are cached briefly and concurrent callers share one CLI call, so
// several open panels do not multiply CLI processes.
import { listClaudeSessions } from '../core.mjs';

// Statuses that mean the listed session is no longer running.
const TERMINAL = new Set(['completed', 'done', 'failed', 'error', 'cancelled', 'stopped']);
const KINDS = new Set(['interactive', 'background']);

export function normalizeLiveness(rows) {
  if (!Array.isArray(rows)) return null;
  const sessions = [];
  for (const row of rows) {
    if (!row || typeof row.sessionId !== 'string' || row.sessionId.length === 0 || row.sessionId.length > 512) continue;
    if (typeof row.status === 'string' && TERMINAL.has(row.status)) continue;
    sessions.push({ sessionId: row.sessionId, kind: KINDS.has(row.kind) ? row.kind : 'unknown' });
  }
  return sessions;
}

export function createLiveness({ list = listClaudeSessions, home, ttlMs = 5000, now = () => Date.now() } = {}) {
  let cache = null;
  let inflight = null;
  return {
    /** Returns [{ sessionId, kind }] of running sessions, or null when unavailable. */
    snapshot() {
      if (cache && now() - cache.at < ttlMs) return Promise.resolve(cache.value);
      inflight ??= list(home ? { home } : {})
        .then(rows => normalizeLiveness(rows), () => null)
        .then(value => {
          cache = { at: now(), value };
          return value;
        })
        .finally(() => { inflight = null; });
      return inflight;
    }
  };
}
