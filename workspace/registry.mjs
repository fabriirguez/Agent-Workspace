// Workspace registry for the server and the admin CLI (v1.0).
//
// Source of truth: <root>/config/workspace.json (root defaults to
// ~/.agent-workspace). Without that file the built-in configuration applies.
// An unreadable or invalid file fails closed: no project is available until
// it is fixed, so a damaged registry never widens what is observed or run.
//
// Reads are cached by modification time and size, so every MCP server process
// sees changes made by the admin CLI or the panel without a restart. Writes
// are atomic (temporary file + rename, mode 0600) under a lock file, keep a
// backup of the previous version and require the revision the change was
// computed from (optimistic concurrency).
import { mkdirSync, renameSync, rmSync, statSync, lstatSync, writeFileSync, constants, realpathSync, copyFileSync, readdirSync, linkSync, unlinkSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { builtinConfig, parseWorkspaceConfig, WorkspaceConfig } from '../shared/workspace-contract.mjs';
import { MAX_CONFIG_BYTES, readConfigText } from './roots.mjs';
import { configFile, defaultRoot } from './paths.mjs';

export { configFile, defaultRoot };

export const BACKUPS_KEPT = 10;

/** Keeps the newest BACKUPS_KEPT backups of the configuration file. */
function pruneBackups(file) {
  const dir = dirname(file);
  const prefix = 'workspace.json.backup-';
  const backups = readdirSync(dir).filter(n => n.startsWith(prefix)).sort();
  for (const name of backups.slice(0, Math.max(0, backups.length - BACKUPS_KEPT))) rmSync(join(dir, name), { force: true });
}

export class RegistryError extends Error {
  constructor(code) {
    super(code);
    this.name = 'RegistryError';
    this.code = code;            // 'invalid' | 'unreadable' | 'conflict' | 'locked' | 'not-found' | 'too-large' | 'unsafe'
  }
}

const revisionOf = text => (text === null ? 'builtin' : createHash('sha256').update(text).digest('hex').slice(0, 16));

export function createRegistry({ root = defaultRoot(), home = homedir() } = {}) {
  const file = configFile(root);
  let cache = null; // { stamp, state }

  function stamp() {
    try {
      const s = statSync(file);
      return `${s.mtimeMs}:${s.size}:${s.ino}`;
    } catch (e) {
      return e.code === 'ENOENT' ? 'missing' : 'error';
    }
  }

  /** { source: 'builtin'|'file'|'invalid', config|null, revision, file } */
  function load() {
    const current = stamp();
    if (cache && cache.stamp === current && current !== 'error') return cache.state;
    let state;
    let text = null;
    try {
      if (configDirLinked()) throw new Error('linked configuration directory');
      text = readConfigText(file);
    } catch {
      state = { source: 'invalid', config: null, revision: null, file, error: 'unreadable' };
    }
    if (!state) {
      if (text === null) {
        state = { source: 'builtin', config: builtinConfig(), revision: 'builtin', file };
      } else {
        let parsed = null;
        try { parsed = parseWorkspaceConfig(JSON.parse(text)); } catch { parsed = null; }
        state = parsed
          ? { source: 'file', config: parsed, revision: revisionOf(text), file }
          : { source: 'invalid', config: null, revision: revisionOf(text), file, error: 'invalid' };
      }
    }
    cache = { stamp: current, state };
    return state;
  }

  // The configuration directory must be a real directory, never a link to
  // another place (review finding 9); a missing directory is fine.
  function configDirLinked() {
    try { return lstatSync(dirname(file)).isSymbolicLink(); } catch { return false; }
  }

  const UNREADABLE_LOCK_STALE_MS = 10_000;
  /**
   * True when the lock's owner process no longer exists (crash recovery,
   * finding 8). A lock that cannot be read is stale only once it is clearly
   * old. Locks are created complete (see acquireLock), so a fresh lock is
   * never empty, and a live owner's lock is never taken away.
   */
  function lockIsStale(lock) {
    let info = null;
    try { info = JSON.parse(readConfigText(lock) ?? 'null'); } catch { info = null; }
    if (info && Number.isInteger(info.pid)) {
      try { process.kill(info.pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
    }
    try { return Date.now() - statSync(lock).mtimeMs > UNREADABLE_LOCK_STALE_MS; } catch { return false; }
  }

  /** Creates the lock with its owner already written (temporary file + hard link). */
  function acquireLock(lock) {
    const temp = `${lock}.${process.pid}.${randomBytes(4).toString('hex')}`;
    writeFileSync(temp, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { mode: 0o600, flag: 'wx' });
    try {
      linkSync(temp, lock);
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    } finally {
      try { unlinkSync(temp); } catch { /* already gone */ }
    }
  }

  const all = () => load().config?.projects ?? [];
  const active = () => all().filter(p => p.active);

  return {
    root,
    home,
    file,
    load,
    /** Active projects, in registry order. */
    projects: active,
    allProjects: all,
    /** The active project with this id, or null. */
    get(id) {
      return typeof id === 'string' ? active().find(p => p.id === id) ?? null : null;
    },
    defaultProject() {
      const c = load().config;
      if (!c) return null;
      const preferred = active().find(p => p.id === c.preferences.defaultProject);
      return (preferred ?? active()[0] ?? null)?.id ?? null;
    },
    agentProfiles: () => load().config?.agentProfiles ?? [],
    preferences: () => load().config?.preferences ?? null,
    /**
     * Canonical absolute roots of a project that exist on disk. Roots that do
     * not exist, resolve outside the home directory, or are symbolic links are
     * omitted. If any canonical root of the project equals, contains or lies
     * inside a canonical root of another configured project (for example a
     * root replaced by a link to another project), the project gets no roots
     * at all: work never runs in a directory that two projects claim.
     */
    absoluteRoots(id) {
      const p = active().find(x => x.id === id);
      if (!p) return [];
      let homeReal;
      try { homeReal = realpathSync(home); } catch { return []; }
      const canonical = r => {
        try {
          const abs = join(home, r);
          if (lstatSync(abs).isSymbolicLink()) return null;
          const real = realpathSync(abs);
          return real.startsWith(homeReal + sep) && statSync(real).isDirectory() ? real : null;
        } catch {
          return null;
        }
      };
      const mine = p.roots.map(canonical).filter(Boolean);
      const overlaps = (a, b) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
      for (const other of all()) {
        if (other.id === p.id) continue;
        for (const r of other.roots) {
          const real = canonical(r) ?? (() => { try { return realpathSync(join(home, r)); } catch { return null; } })();
          if (real && mine.some(m => overlaps(m, real))) return [];
        }
      }
      return mine;
    },
    /**
     * Saves a new configuration. `expectedRevision` must equal the revision
     * the change was computed from. Returns the new revision.
     */
    save(next, expectedRevision) {
      const parsed = WorkspaceConfig.safeParse(next);
      if (!parsed.success) throw new RegistryError('invalid');
      // A configuration the reader would reject is never written (finding 7).
      const text = JSON.stringify(parsed.data, null, 2) + '\n';
      if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new RegistryError('too-large');
      if (configDirLinked()) throw new RegistryError('unsafe');
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      if (configDirLinked()) throw new RegistryError('unsafe');
      const lock = join(dirname(file), '.workspace.lock');
      let held = acquireLock(lock);
      if (!held && lockIsStale(lock)) { rmSync(lock, { force: true }); held = acquireLock(lock); }
      if (!held) throw new RegistryError('locked');
      try {
        cache = null;
        const current = load();
        if (current.revision !== expectedRevision) throw new RegistryError('conflict');
        if (current.source !== 'builtin') {
          // Sortable, unique name (time plus random suffix); older backups are pruned.
          const stamp = new Date().toISOString().replace(/[-:.]/g, '');
          copyFileSync(file, `${file}.backup-${stamp}-${randomBytes(3).toString('hex')}`, constants.COPYFILE_EXCL);
          pruneBackups(file);
        }
        const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
        writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
        renameSync(temp, file);
        cache = null;
        return revisionOf(text);
      } finally {
        rmSync(lock, { force: true });
      }
    }
  };
}
