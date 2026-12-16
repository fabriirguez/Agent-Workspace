// Safe, bounded filesystem helpers shared by the knowledge adapters (Graphify
// graphs and Markdown vaults).
//
// - Files are opened with O_NOFOLLOW and O_NONBLOCK and must be regular files,
//   so a symbolic link cannot redirect a read and a FIFO cannot block the
//   server (the same rule as events/layout.mjs).
// - Reads are bounded; callers choose whether an oversized file is an error or
//   is read up to the bound.
// - Paths are never taken from file contents: callers build them from the
//   registry (project roots, vault) and validated relative paths only.
import { constants, realpathSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';

export class UnsafeFileError extends Error {
  constructor() {
    super('not a regular file');
    this.name = 'UnsafeFileError';
    this.code = 'EUNSAFE';
  }
}

export class TooLargeError extends Error {
  constructor() {
    super('file too large');
    this.name = 'TooLargeError';
    this.code = 'ETOOLARGE';
  }
}

/**
 * Reads a regular file without following a final symbolic link or blocking on
 * special files. With `truncate`, a larger file is read up to `maxBytes`;
 * otherwise it throws TooLargeError. ENOENT and similar errors propagate.
 * Returns { buffer, size, mtimeMs, ino, dev, truncated }.
 */
export async function readRegularFile(file, maxBytes, { truncate = false } = {}) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (e.code === 'ELOOP' || e.code === 'EMLINK') throw new UnsafeFileError();
    throw e;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new UnsafeFileError();
    if (info.size > maxBytes && !truncate) throw new TooLargeError();
    const want = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(want);
    let read = 0;
    while (read < want) {
      const { bytesRead } = await handle.read(buffer, read, want - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return { buffer: buffer.subarray(0, read), size: info.size, mtimeMs: info.mtimeMs, ino: info.ino, dev: info.dev, truncated: info.size > read };
  } finally {
    await handle.close();
  }
}

const decoder = new TextDecoder('utf-8', { fatal: false });

/** UTF-8 text of a buffer; a partial character cut by a bound is dropped. */
export function decodeText(buffer, truncated = false) {
  let text = decoder.decode(buffer);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (truncated) text = text.replace(/�+$/, '');
  return text;
}

/** Cuts a string to `max` UTF-16 units without leaving a lone high surrogate. */
export function cut(s, max) {
  if (s.length <= max) return s;
  let out = s.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

/** Multi-line text: control characters other than tab, LF and CR removed. */
export const cleanText = (s, max) => cut(String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''), max);

/** Single-line label: control characters collapsed to spaces, trimmed. */
export const cleanLine = (s, max) => cut(String(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim(), max).trim();

/** True when `child` is `parent` or inside it (both canonical). */
export const isInside = (parent, child) => child === parent || child.startsWith(parent + sep);

/** Canonical home directory of a registry, or null. */
export function homeReal(registry) {
  try { return realpathSync(registry.home); } catch { return null; }
}

/**
 * Canonical primary root (the first configured root) of an active project,
 * or null when it does not exist or resolves outside the home directory.
 */
export function primaryRoot(registry, project) {
  const roots = registry.absoluteRoots(project.id);
  if (roots.length === 0) return null;
  let real;
  try { real = realpathSync(join(registry.home, project.roots[0])); } catch { return null; }
  return roots.includes(real) ? real : null;
}

/**
 * Canonical path of `relative` below the canonical directory `base`, only if
 * no component is a symbolic link (the canonical path equals the lexical one).
 * Returns null otherwise, including when the path does not exist.
 */
export async function exactPath(base, relative) {
  const lexical = join(base, relative);
  try {
    const real = await realpath(lexical);
    return real === lexical && isInside(base, real) ? real : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a relative path taken from data (a graph or a manifest): leading
 * "./" removed; absolute paths are accepted only inside `root` and made
 * relative. Returns null for anything that could escape: "..", empty segments,
 * control characters or more than 400 characters.
 */
export function safeRelative(value, root = null) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return null;
  let p = value;
  if (p.startsWith('/')) {
    if (!root || !p.startsWith(root + '/')) return null;
    p = p.slice(root.length + 1);
  }
  while (p.startsWith('./')) p = p.slice(2);
  if (p.length === 0 || p.length > 400 || /[\u0000-\u001f\u007f]/.test(p)) return null;
  if (p.split('/').some(s => s === '' || s === '.' || s === '..')) return null;
  return p;
}
