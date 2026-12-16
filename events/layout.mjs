// On-disk layout of the event data directory, shared by the collector, the
// store and the local admin CLI. Dependency-free (used by the collector).
//
//   <data>/projects/<project>/pseudonym.key        32 random bytes, 0600
//   <data>/projects/<project>/epoch                 read-model generation, 0600
//   <data>/projects/<project>/events/YYYY-MM-DD.jsonl   UTC daily logs, 0600
//
// Directories are created with mode 0700. Project directory names are the
// configured project ids only; nothing else is ever created under projects/.
//
// Symbolic links are never followed below the data directory: every directory
// component (projects/, projects/<p>/, events/) must be a real directory, and
// files are opened with O_NOFOLLOW and O_NONBLOCK and must be regular files,
// so a link cannot redirect one project's data or key to another place and a
// FIFO cannot block a hook or the server.
import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeSync, constants } from 'node:fs';
const isLink = p => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { loadRoots } from '../workspace/roots.mjs';
import { defaultRoot } from '../workspace/paths.mjs';

export const KEY_BYTES = 32;
export const DEFAULT_RETENTION_DAYS = 14;
export const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export const defaultDataDir = (home = homedir()) => join(defaultRoot(home), 'data');
export const projectsDir = data => join(data, 'projects');
export const projectDir = (data, project) => join(data, 'projects', project);
export const eventsDir = (data, project) => join(projectDir(data, project), 'events');
export const keyFile = (data, project) => join(projectDir(data, project), 'pseudonym.key');
export const epochFile = (data, project) => join(projectDir(data, project), 'epoch');
export const dayName = date => `${date.toISOString().slice(0, 10)}.jsonl`;

// Canonical path, or null when it cannot be resolved (for example a path
// that does not exist). Unresolvable paths never match: a lexical fallback
// would not follow symbolic links inside the project that point elsewhere.
const canonical = p => { try { return realpathSync(p); } catch { return null; } };

/**
 * Maps a session working directory to a configured project: the canonical
 * project root itself or any existing directory inside it. Sibling worktrees,
 * paths that resolve (through symbolic links) outside the root and paths that
 * cannot be resolved do not match. Returns the project id or null.
 */
export function projectForCwd(cwd, home = homedir(), roots = loadRoots(undefined)) {
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.length > 4096 || !cwd.startsWith('/')) return null;
  const dir = canonical(cwd);
  if (dir === null) return null;
  // Every project whose canonical root contains the directory. A root that is
  // itself a symbolic link is ignored; a directory claimed by two projects
  // (for example through a root replaced by a link) belongs to none.
  const matches = new Set();
  for (const [id, relatives] of roots) {
    for (const relative of relatives) {
      const abs = join(home, relative);
      if (isLink(abs)) continue;
      const root = canonical(abs);
      if (root !== null && (dir === root || dir.startsWith(root + sep))) matches.add(id);
    }
  }
  return matches.size === 1 ? [...matches][0] : null;
}

/** Days (UTC date strings) older than `days` relative to `now`. */
export function retentionCutoff(now, days) {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

export class UnsafePathError extends Error {
  constructor(path) {
    super('not a plain directory or regular file');
    this.name = 'UnsafePathError';
    this.path = path;
  }
}

/**
 * Reads a small regular file without following links or blocking on special
 * files. Throws ENOENT as usual, UnsafePathError for anything that is not a
 * regular file of at most `maxBytes`.
 */
export function readSmallFile(file, maxBytes) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (e.code === 'ELOOP' || e.code === 'EMLINK') throw new UnsafePathError(file);
    throw e;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) throw new UnsafePathError(file);
    const buffer = Buffer.alloc(info.size);
    let read = 0;
    while (read < info.size) {
      const n = readSync(fd, buffer, read, info.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** 'missing', 'directory' (a real one) or 'other' (link, file, special). */
export function dirKind(path) {
  try {
    const info = lstatSync(path);
    return info.isDirectory() ? 'directory' : 'other';
  } catch (e) {
    if (e.code === 'ENOENT') return 'missing';
    throw e;
  }
}

/**
 * Returns the project's pseudonymization key, creating it atomically on first
 * use: the key is written completely to a private temporary file and then
 * hard-linked into place, so a concurrent process never reads a partial key.
 */
export function ensureKey(data, project) {
  const file = keyFile(data, project);
  const dir = projectDir(data, project);
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const key = readSmallFile(file, KEY_BYTES);
      if (key.length === KEY_BYTES) return key;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const temp = join(dir, `.pseudonym.key.${process.pid}.${randomBytes(6).toString('hex')}`);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, randomBytes(KEY_BYTES)); } finally { closeSync(fd); }
    try { linkSync(temp, file); } catch (e) { if (e.code !== 'EEXIST') { unlinkSync(temp); throw e; } }
    unlinkSync(temp);
  }
  throw new Error('pseudonymization key unavailable');
}

/** Reads an existing key without creating one; null when absent, unsafe or invalid. */
export function readKey(data, project) {
  try {
    if (dirKind(data) !== 'directory' || dirKind(projectsDir(data)) !== 'directory' || dirKind(projectDir(data, project)) !== 'directory') return null;
    const key = readSmallFile(keyFile(data, project), KEY_BYTES);
    return key.length === KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

/**
 * Creates projects/, projects/<p>/ and projects/<p>/events/ one level at a
 * time (mode 0700). An existing component that is not a real directory, such
 * as a symbolic link, stops the operation before anything is created or
 * written through it.
 */
export function ensureProjectDirs(data, project) {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  if (dirKind(data) !== 'directory') throw new UnsafePathError(data);
  for (const dir of [projectsDir(data), projectDir(data, project), eventsDir(data, project)]) {
    const kind = dirKind(dir);
    if (kind === 'other') throw new UnsafePathError(dir);
    if (kind === 'missing') {
      try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      if (dirKind(dir) !== 'directory') throw new UnsafePathError(dir);
    }
  }
}
