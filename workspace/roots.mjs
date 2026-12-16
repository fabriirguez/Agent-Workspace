// Project roots for the hook collector, read from the workspace registry file
// without dependencies (the collector runs on every hook invocation).
//
// - No file: the built-in projects apply; there are none, so nothing is recorded.
// - A readable, valid file: its active projects apply.
// - Anything else (link, special file, oversized, malformed JSON, invalid
//   ids or roots): no project applies, so the collector records nothing. A
//   damaged registry never falls back to a broader project set.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { BUILTIN_PROJECTS, MAX_PROJECTS, MAX_ROOTS, PROJECT_ID, validRoot } from '../shared/projects.mjs';

export const MAX_CONFIG_BYTES = 512 * 1024;

/** Reads a small regular file without following links or blocking; null when absent. */
export function readConfigText(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) throw new Error('unsafe registry file');
    const buffer = Buffer.alloc(info.size);
    let read = 0;
    while (read < info.size) {
      const n = readSync(fd, buffer, read, info.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const builtinRoots = () => new Map(BUILTIN_PROJECTS.map(p => [p.id, [...p.roots]]));

/**
 * Map of active project id -> relative roots. `configFile` undefined means
 * "no registry configured" (the built-in projects: none).
 */
export function loadRoots(configFile) {
  if (!configFile) return builtinRoots();
  let text;
  try { text = readConfigText(configFile); } catch { return new Map(); }
  if (text === null) return builtinRoots();
  let config;
  try { config = JSON.parse(text); } catch { return new Map(); }
  if (!config || config.schema !== 1 || !Array.isArray(config.projects) || config.projects.length > MAX_PROJECTS) return new Map();
  const out = new Map();
  const ids = new Set();
  const all = [];
  for (const p of config.projects) {
    if (!p || typeof p.id !== 'string' || !PROJECT_ID.test(p.id) || ids.has(p.id)) return new Map();
    if (!Array.isArray(p.roots) || p.roots.length === 0 || p.roots.length > MAX_ROOTS || !p.roots.every(validRoot)) return new Map();
    ids.add(p.id);
    all.push(...p.roots);
    if (p.active !== false) out.set(p.id, [...p.roots]);
  }
  // The same rule as the server's schema: roots are distinct and never nested.
  if (new Set(all).size !== all.length || all.some(a => all.some(b => b.startsWith(a + '/')))) return new Map();
  return out;
}
