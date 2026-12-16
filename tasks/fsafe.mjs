// Safe file primitives for the task store and the scheduler runtime files.
//
// The same rules as the event layout (events/layout.mjs, ADR-004): below the
// data directory every directory component must be a real directory (created
// one level at a time with mode 0700), files are opened with O_NOFOLLOW and
// O_NONBLOCK and must be regular files, and new files are written completely
// to a private temporary file (mode 0600) before they become visible, by
// rename (replace) or hard link (exclusive create).
import { closeSync, constants, linkSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { dirKind, readSmallFile, UnsafePathError } from '../events/layout.mjs';

export { dirKind, readSmallFile, UnsafePathError };

/**
 * Creates `base` (recursively, it may not exist yet) and then each of
 * `segments` below it, one level at a time. An existing component that is not
 * a real directory, such as a symbolic link, stops the operation before
 * anything is created through it. Returns the deepest directory.
 */
export function ensureDirs(base, segments) {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  // The data directory itself must be a real directory (review finding 9).
  if (dirKind(base) !== 'directory') throw new UnsafePathError(base);
  let dir = base;
  for (const segment of segments) {
    dir = join(dir, segment);
    const kind = dirKind(dir);
    if (kind === 'other') throw new UnsafePathError(dir);
    if (kind === 'missing') {
      try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      if (dirKind(dir) !== 'directory') throw new UnsafePathError(dir);
    }
  }
  return dir;
}

/**
 * The deepest directory when every component below `base` exists as a real
 * directory; null when one is missing. Throws UnsafePathError on a link or
 * any other non-directory. Never creates anything.
 */
export function existingDirs(base, segments) {
  const baseKind = dirKind(base);
  if (baseKind === 'missing') return null;
  if (baseKind !== 'directory') throw new UnsafePathError(base);
  let dir = base;
  for (const segment of segments) {
    dir = join(dir, segment);
    const kind = dirKind(dir);
    if (kind === 'missing') return null;
    if (kind === 'other') throw new UnsafePathError(dir);
  }
  return dir;
}

function writeAll(fd, text) {
  const buffer = Buffer.from(text, 'utf8');
  let written = 0;
  while (written < buffer.length) written += writeSync(fd, buffer, written, buffer.length - written);
}

function writeTemp(file, text) {
  const temp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeAll(fd, text); } catch (e) { closeSync(fd); unlinkSync(temp); throw e; }
  closeSync(fd);
  return temp;
}

/** Atomically replaces `file` with `text` (temporary file + rename, mode 0600). */
export function writeAtomic(file, text) {
  const temp = writeTemp(file, text);
  try {
    renameSync(temp, file);
  } catch (e) {
    try { unlinkSync(temp); } catch { /* already gone */ }
    throw e;
  }
}

/** Atomically creates `file` with `text`; false when it already exists. */
export function createExclusive(file, text) {
  const temp = writeTemp(file, text);
  try {
    linkSync(temp, file);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    unlinkSync(temp);
  }
}

/** Parsed JSON of a small regular file; null when absent or unparseable. Throws UnsafePathError. */
export function readJson(file, maxBytes) {
  let buffer;
  try {
    buffer = readSmallFile(file, maxBytes);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
  try { return JSON.parse(buffer.toString('utf8')); } catch { return null; }
}

/** Removes a file; false when it did not exist. */
export function removeFile(file) {
  try {
    unlinkSync(file);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}

/** Names in a directory, or [] when it does not exist. */
export function listNames(dir) {
  try { return readdirSync(dir); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return []; throw e; }
}
