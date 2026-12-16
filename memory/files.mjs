// File handling of the per-project memory directory:
//
//   <data>/projects/<project>/memory/records.json     approved records (0600)
//   <data>/projects/<project>/memory/proposals.json   pending proposals (0600)
//   <data>/projects/<project>/memory/audit.jsonl      operation log, no content (0600)
//   <data>/projects/<project>/memory/audit.1.jsonl    previous audit generation
//   <data>/projects/<project>/memory/.lock            writer lock (pid, time)
//
// Directories are created one level at a time with mode 0700 and must be
// real directories (a symbolic link at projects/, projects/<p>/ or memory/
// stops the operation). Files are opened with O_NOFOLLOW and O_NONBLOCK and
// must be regular files. Documents are replaced atomically (private temporary
// file, fsync, rename), so a reader sees the previous or the next version,
// never a partial one.
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { dirKind, projectDir, projectsDir, readSmallFile, UnsafePathError } from '../events/layout.mjs';

export const memoryDir = (data, project) => join(projectDir(data, project), 'memory');
export const recordsFile = dir => join(dir, 'records.json');
export const proposalsFile = dir => join(dir, 'proposals.json');
export const auditFile = dir => join(dir, 'audit.jsonl');
export const previousAuditFile = dir => join(dir, 'audit.1.jsonl');
export const lockFile = dir => join(dir, '.lock');

export class MemoryError extends Error {
  /**
   * code: 'unsafe' | 'corrupt' | 'locked' | 'full' | 'pending-full' |
   * 'not-found' | 'proposal-not-found' | 'duplicate' | 'invalid' | 'project'
   */
  constructor(code) {
    super(code);
    this.name = 'MemoryError';
    this.code = code;
  }
}

const components = (data, project) => [projectsDir(data), projectDir(data, project), memoryDir(data, project)];

function kindOf(path) {
  try {
    return dirKind(path);
  } catch {
    throw new MemoryError('unsafe');
  }
}

/**
 * 'missing' when the memory directory (or a parent) does not exist yet,
 * 'directory' when every component is a real directory. Throws 'unsafe' for
 * links, files or special entries. Never creates anything.
 */
export function memoryDirState(data, project) {
  const base = kindOf(data);
  if (base === 'missing') return 'missing';
  if (base !== 'directory') throw new MemoryError('unsafe');
  for (const dir of components(data, project)) {
    const kind = kindOf(dir);
    if (kind === 'other') throw new MemoryError('unsafe');
    if (kind === 'missing') return 'missing';
  }
  return 'directory';
}

/** Creates the memory directory one level at a time (0700). Returns its path. */
export function ensureMemoryDir(data, project) {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  for (const dir of components(data, project)) {
    const kind = kindOf(dir);
    if (kind === 'other') throw new MemoryError('unsafe');
    if (kind === 'missing') {
      try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      if (kindOf(dir) !== 'directory') throw new MemoryError('unsafe');
    }
  }
  return memoryDir(data, project);
}

/** Parsed JSON of a small regular file; null when absent. 'unsafe' or 'corrupt' otherwise. */
export function readJson(file, maxBytes) {
  let buffer;
  try {
    buffer = readSmallFile(file, maxBytes);
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    if (e instanceof UnsafePathError) throw new MemoryError('unsafe');
    throw new MemoryError('corrupt');
  }
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    throw new MemoryError('corrupt');
  }
}

/** Identity of a file for read caches (null when absent). Never follows links. */
export function fileStamp(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new MemoryError('unsafe');
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new MemoryError('unsafe');
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
  } finally {
    closeSync(fd);
  }
}

/** Replaces `file` atomically with `text` (private temporary file, fsync, rename). */
export function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (e) {
    try { unlinkSync(temp); } catch { /* already renamed or gone */ }
    throw e;
  }
}

/** Removes a regular file if present; refuses anything else. */
export function removeFile(file) {
  if (fileStamp(file) === null) return false;
  unlinkSync(file);
  return true;
}

/**
 * Appends lines to the audit log (O_APPEND, no link following). When the log
 * exceeds `rotateBytes` it becomes audit.1.jsonl (replacing the previous
 * generation), which bounds the audit history to about twice that size.
 */
export function appendAudit(dir, entries, rotateBytes) {
  if (entries.length === 0) return;
  const file = auditFile(dir);
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd;
  try {
    fd = openSync(file, flags, 0o600);
  } catch (e) {
    if (e.code === 'ELOOP' || e.code === 'EMLINK') throw new MemoryError('unsafe');
    throw e;
  }
  let size;
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new MemoryError('unsafe');
    writeSync(fd, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    size = fstatSync(fd).size;
  } finally {
    closeSync(fd);
  }
  if (size > rotateBytes) renameSync(file, previousAuditFile(dir));
}

/** Audit entries of the current and previous generation, oldest first (bounded read). */
export function readAudit(dir, maxBytes) {
  const out = [];
  for (const file of [previousAuditFile(dir), auditFile(dir)]) {
    let text;
    try {
      text = readSmallFile(file, maxBytes).toString('utf8');
    } catch (e) {
      if (e?.code === 'ENOENT') continue;
      throw new MemoryError('unsafe');
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { out.push(JSON.parse(line)); } catch { /* skip a damaged line */ }
    }
  }
  return out;
}

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/**
 * Tries to take the writer lock once. Returns true when taken. A lock left by
 * a process that no longer exists is removed and the attempt repeated.
 */
export function tryLock(dir) {
  const file = lockFile(dir);
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let owner = null;
      try { owner = JSON.parse(readFileSync(file, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK })).pid; } catch { owner = null; }
      if (Number.isInteger(owner) && owner > 0 && owner !== process.pid && !alive(owner)) {
        try { unlinkSync(file); } catch { /* another process removed it */ }
        continue;
      }
      return false;
    }
    try { writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + '\n'); } finally { closeSync(fd); }
    return true;
  }
  return false;
}

export function unlock(dir) {
  try { unlinkSync(lockFile(dir)); } catch { /* already gone */ }
}
