// Cross-process lock for task mutations (<data>/runtime/tasks.lock).
//
// Claude Desktop may run several MCP server processes over the same data
// directory. Every change to a task file and every scheduling decision
// (counting running tasks, claiming a queued one) happens inside this lock, so
// two processes never take conflicting decisions. Critical sections are short
// and synchronous; waiting is asynchronous (short sleeps, bounded).
//
// The lock file is created atomically and records the owner pid, its start
// marker and a random token. A lock whose owner no longer runs, or that is
// older than STALE_MS, is broken (renamed away, then deleted). Breaking a
// stale lock has a theoretical race with a third process that creates a new
// lock in the same instant; the per-task claim files (scheduler) still
// guarantee that a task runs at most once.
import { randomBytes } from 'node:crypto';
import { lstatSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createExclusive, ensureDirs, readJson } from './fsafe.mjs';
import { ownMarker, processAlive } from './process.mjs';

export const RUNTIME_DIR = 'runtime';
export const LOCK_FILE = 'tasks.lock';
export const STALE_MS = 120_000;

export class LockBusyError extends Error {
  constructor() {
    super('task lock busy');
    this.name = 'LockBusyError';
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const runtimeDir = dataDir => ensureDirs(dataDir, [RUNTIME_DIR]);

function breakIfStale(file, now) {
  let info;
  try { info = lstatSync(file); } catch { return; }
  const owner = readJson(file, 4096);
  const age = now - info.mtimeMs;
  const dead = owner && Number.isInteger(owner.pid) ? !processAlive(owner.pid, owner.marker ?? null) : age > 5000;
  if (!dead && age <= STALE_MS) return;
  const aside = `${file}.stale-${randomBytes(6).toString('hex')}`;
  try {
    renameSync(file, aside);
    unlinkSync(aside);
  } catch { /* another process broke it first */ }
}

/**
 * Runs `fn` while holding the task lock of `dataDir`. Throws LockBusyError
 * after `timeoutMs`. Never nest calls: the lock is not reentrant.
 */
export async function withLock(dataDir, fn, { timeoutMs = 10_000 } = {}) {
  const file = join(runtimeDir(dataDir), LOCK_FILE);
  const token = randomBytes(8).toString('hex');
  const body = JSON.stringify({ pid: process.pid, marker: ownMarker(), token, at: new Date().toISOString() });
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    if (createExclusive(file, body)) break;
    breakIfStale(file, Date.now());
    if (Date.now() > deadline) throw new LockBusyError();
    await sleep(Math.min(5 + attempt * 2, 40) + Math.floor(Math.random() * 5));
  }
  try {
    return await fn();
  } finally {
    const current = readJson(file, 4096);
    if (current?.token === token) {
      try { unlinkSync(file); } catch { /* already removed */ }
    }
  }
}
