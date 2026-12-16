// Process identity for cross-process coordination (claims and locks).
//
// A process is identified by its pid plus a start marker: the start time that
// `ps -o lstart=` reports (fixed arguments, no shell). The marker detects pid
// reuse: a recorded owner whose pid now belongs to another process is gone.
// Without `ps` the marker is null and liveness falls back to the pid alone.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const PS = ['/bin/ps', '/usr/bin/ps'].find(p => existsSync(p)) ?? null;

/** Start marker of a running process, or null when it is gone or unknown. */
export function processStartMarker(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || !PS) return null;
  try {
    const out = execFileSync(PS, ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 4096,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' }
    });
    const marker = out.trim().replace(/\s+/g, ' ');
    return marker.length > 0 && marker.length <= 64 ? marker : null;
  } catch {
    return null;
  }
}

let own;
/** The start marker of this process (computed once). */
export function ownMarker() {
  if (own === undefined) own = processStartMarker(process.pid);
  return own;
}

export function pidExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** True when the process `pid` that had start `marker` still runs. */
export function processAlive(pid, marker) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return marker == null || ownMarker() === null || marker === ownMarker();
  if (!pidExists(pid)) return false;
  if (marker == null) return true;
  const current = processStartMarker(pid);
  if (current === null) return pidExists(pid);
  return current === marker;
}

/** Sends `signal` to the process group of `pid` (or the process alone). */
export function signalGroup(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}
