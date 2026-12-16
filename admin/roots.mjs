// Validation of project roots and vault paths before they enter the registry.
// Used by the panel (workspace_settings_update) and the admin CLI.
//
// A root or vault is a relative path below the home directory (validRoot) that
//   - exists as a real directory: every component below the home directory is
//     checked with lstat, so a symbolic link at any level is refused;
//   - resolves (realpath) strictly inside the home directory, and is not the
//     home directory itself.
// A project root must also not equal, contain or lie inside another root (of
// any project, active or not, or of the same project) nor the Agent Workspace
// root. The comparison is lexical and case-insensitive, and, for roots that
// exist, physical (device and inode of the directory and of its ancestors), so
// two spellings of one directory on a case-insensitive volume are caught.
// Nothing here creates directories.
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { validRoot } from '../shared/projects.mjs';

export class ConfigError extends Error {
  constructor(code, vars = {}) {
    super(code);
    this.name = 'ConfigError';
    this.code = code;
    this.vars = vars;            // { value } for root and vault problems (CLI output only)
  }
}

const idOf = path => {
  const s = statSync(path);
  return `${s.dev}:${s.ino}`;
};

/**
 * Inspects a relative path below `home`. Returns { ok: true, real, id } or
 * { ok: false, reason } with reason 'invalid' | 'missing' | 'symlink' |
 * 'not-directory' | 'outside-home' | 'is-home'.
 */
export function inspectRelative(home, relative) {
  if (!validRoot(relative)) return { ok: false, reason: 'invalid' };
  let homeReal;
  try { homeReal = realpathSync(home); } catch { return { ok: false, reason: 'missing' }; }
  let current = home;
  for (const segment of relative.split('/')) {
    current = join(current, segment);
    let info;
    try { info = lstatSync(current); } catch { return { ok: false, reason: 'missing' }; }
    if (info.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (!info.isDirectory()) return { ok: false, reason: 'not-directory' };
  }
  let real;
  try { real = realpathSync(current); } catch { return { ok: false, reason: 'missing' }; }
  if (real === homeReal) return { ok: false, reason: 'is-home' };
  if (!real.startsWith(homeReal + sep)) return { ok: false, reason: 'outside-home' };
  try { return { ok: true, real, id: idOf(real) }; } catch { return { ok: false, reason: 'missing' }; }
}

/** true when the relative root exists as a directory resolving inside home (the registry's notion of presence). */
export function rootPresent(home, relative) {
  if (!validRoot(relative)) return false;
  try {
    const homeReal = realpathSync(home);
    const real = realpathSync(join(home, relative));
    return real.startsWith(homeReal + sep) && statSync(real).isDirectory();
  } catch {
    return false;
  }
}

/** Device/inode ids of a real path's ancestors, up to (excluding) `stop`. */
function ancestorIds(real, stop) {
  const ids = new Set();
  let dir = dirname(real);
  while (dir !== stop && dir.length > stop.length && dir !== dirname(dir)) {
    try { ids.add(idOf(dir)); } catch { /* vanished */ }
    dir = dirname(dir);
  }
  return ids;
}

const lexicalOverlap = (a, b) => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
};

/**
 * Checks the roots of one project. `roots` are the requested roots, `previous`
 * the roots the project already had (an existing root is not required to be
 * present on this machine; a new one is), `others` the roots of every other
 * project. Throws ConfigError('root-…', { value }).
 */
export function checkProjectRoots({ home, workspaceRoot, roots, previous = [], others = [] }) {
  let homeReal;
  try { homeReal = realpathSync(home); } catch { throw new ConfigError('root-missing', { value: '~' }); }
  if (new Set(roots.map(r => r.toLowerCase())).size !== roots.length) throw new ConfigError('root-overlap', { value: roots.find((r, i) => roots.findIndex(x => x.toLowerCase() === r.toLowerCase()) !== i) });
  const inspected = new Map();
  for (const root of roots) {
    if (!validRoot(root)) throw new ConfigError('root-invalid', { value: root });
    const status = inspectRelative(home, root);
    if (!status.ok && !previous.includes(root)) throw new ConfigError(`root-${status.reason}`, { value: root });
    inspected.set(root, status);
  }
  let workspaceReal = null;
  try { workspaceReal = workspaceRoot ? realpathSync(workspaceRoot) : null; } catch { workspaceReal = null; }
  const otherStatus = others.map(root => ({ root, status: inspectRelative(home, root) }));
  for (const root of roots) {
    const mine = inspected.get(root);
    // Lexical checks against every other root, and among this project's roots.
    for (const other of [...others, ...roots.filter(r => r !== root)]) {
      if (lexicalOverlap(root, other)) throw new ConfigError('root-overlap', { value: root });
    }
    if (!mine.ok) continue;
    if (workspaceReal && (mine.real === workspaceReal || workspaceReal.startsWith(mine.real + sep) || mine.real.startsWith(workspaceReal + sep))) {
      throw new ConfigError('root-workspace', { value: root });
    }
    const mineAncestors = ancestorIds(mine.real, homeReal);
    const physical = [...otherStatus, ...roots.filter(r => r !== root).map(r => ({ root: r, status: inspected.get(r) }))];
    for (const { status } of physical) {
      if (!status.ok) continue;
      if (status.id === mine.id || mineAncestors.has(status.id) || ancestorIds(status.real, homeReal).has(mine.id)) {
        throw new ConfigError('root-overlap', { value: root });
      }
    }
  }
}

/** Checks a vault path (exists, real directory, inside home). Throws ConfigError('vault-…'). */
export function checkVault(home, vault) {
  const status = inspectRelative(home, vault);
  if (!status.ok) throw new ConfigError(`vault-${status.reason}`, { value: vault });
}
