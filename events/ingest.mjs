// Hook payload ingestion used by events/collector.mjs: project filtering,
// normalization, the append-only write and retention pruning.
import { closeSync, constants, fstatSync, openSync, readdirSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { normalizeHookPayload, isRecordedPayload, pseudonymizer } from './normalize.mjs';
import { MAX_RECORD_BYTES } from './schema.mjs';
import { loadRoots } from '../workspace/roots.mjs';
import {
  DAY_FILE, UnsafePathError, dayName, ensureKey, ensureProjectDirs, eventsDir, projectForCwd, retentionCutoff
} from './layout.mjs';

/** Deletes daily files of `project` older than the retention period. */
export function prune(data, project, now, days) {
  const cutoff = retentionCutoff(now, days);
  for (const entry of readdirSync(eventsDir(data, project), { withFileTypes: true })) {
    const m = DAY_FILE.exec(entry.name);
    if (m && entry.isFile() && m[1] < cutoff) {
      try { unlinkSync(join(eventsDir(data, project), entry.name)); } catch { /* best effort */ }
    }
  }
}

/**
 * Ingests one raw hook payload. `configFile` is the workspace registry
 * (undefined: the built-in projects, none; see workspace/roots.mjs). Returns true when a record was written and
 * false when the payload was dropped (not recorded, outside every configured
 * project, or oversized). Throws on malformed JSON or I/O errors; the
 * collector process swallows them.
 */
export function ingest(raw, { data, home, retentionDays, configFile, now = new Date() }) {
  const payload = JSON.parse(raw);
  if (!isRecordedPayload(payload)) return false;
  if (typeof payload.session_id !== 'string' || payload.session_id.length === 0 || payload.session_id.length > 512) return false;
  const project = projectForCwd(payload.cwd, home, loadRoots(configFile));
  if (!project) return false;
  ensureProjectDirs(data, project);
  const record = normalizeHookPayload(payload, {
    pseudo: pseudonymizer(ensureKey(data, project)),
    project,
    id: randomBytes(8).toString('hex'),
    receivedAt: now.toISOString()
  });
  if (!record) return false;
  const line = JSON.stringify(record) + '\n';
  if (Buffer.byteLength(line) > MAX_RECORD_BYTES) return false;
  const file = join(eventsDir(data, project), dayName(now));
  // O_NONBLOCK: opening a FIFO planted at this path fails instead of blocking.
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  let created;
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new UnsafePathError(file);
    created = info.size === 0;
    // One write call with O_APPEND per record keeps concurrent lines intact.
    writeSync(fd, line);
  } finally {
    closeSync(fd);
  }
  if (created) {
    try { prune(data, project, now, retentionDays); } catch { /* best effort */ }
  }
  return true;
}

