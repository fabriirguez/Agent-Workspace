// Local administration of the event data directory: status, retention,
// read-model rebuild and deletion. Used only by events/cli.mjs; never exposed
// through MCP. Operations are serialized by a lock file in the data directory
// and refuse to follow symbolic links.
import { lstat, mkdir, open, readdir, rm, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { BUILTIN_PROJECTS, PROJECT_ID } from '../shared/projects.mjs';
import { t } from '../i18n/en.mjs';
import { DAY_FILE, DEFAULT_RETENTION_DAYS, epochFile, eventsDir, keyFile, projectDir, projectsDir, retentionCutoff } from './layout.mjs';
import { EventStore } from './store.mjs';

export const DELETE_ALL_CONFIRMATION = 'DELETE-ALL-AGENT-WORKSPACE-EVENTS';

export class EventsAdminError extends Error {
  constructor(key, vars) {
    super(t(key, vars));
    this.name = 'EventsAdminError';
    this.key = key;
  }
}

const notFound = e => e?.code === 'ENOENT';

async function kind(path) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return 'symlink';
    return info.isDirectory() ? 'directory' : 'other';
  } catch (e) {
    if (notFound(e)) return 'missing';
    throw e;
  }
}

function checkData(data) {
  if (typeof data !== 'string' || !isAbsolute(data)) throw new EventsAdminError('engine.errors.dataPath');
}

function checkProject(project) {
  if (typeof project !== 'string' || !PROJECT_ID.test(project)) throw new EventsAdminError('engine.errors.unknownProject', { project: String(project), allowed: BUILTIN_PROJECTS.map(p => p.id).join(', ') });
}

/**
 * Projects to administer: the built-in ids plus every well-formed project
 * directory present under projects/ (registry projects included). Entries
 * that are not plain directories are reported by requireDirectory later.
 */
async function knownProjects(data) {
  const ids = new Set(BUILTIN_PROJECTS.map(p => p.id));
  try {
    for (const d of await readdir(projectsDir(data), { withFileTypes: true })) if (PROJECT_ID.test(d.name)) ids.add(d.name);
  } catch (e) {
    if (!notFound(e) && e.code !== 'ENOTDIR') throw e;
  }
  return [...ids].sort();
}

/** Verifies that `path` is a real directory (or missing) and never a link. */
async function requireDirectory(path) {
  const k = await kind(path);
  if (k === 'symlink' || k === 'other') throw new EventsAdminError('engine.errors.notDirectory', { path });
  return k === 'directory';
}

export async function withAdminLock(data, fn) {
  checkData(data);
  await requireDirectory(data);
  await mkdir(data, { recursive: true, mode: 0o700 });
  const file = join(data, '.manage.lock');
  let handle;
  try {
    handle = await open(file, 'wx', 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') throw new EventsAdminError('engine.errors.locked', { file });
    throw e;
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n');
    await handle.close();
    handle = undefined;
    return await fn();
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(file, { force: true });
  }
}

/** Per-project summary: files, bytes, valid and malformed records, date range. */
export async function status({ data, now = new Date() }) {
  checkData(data);
  const out = [];
  for (const project of await knownProjects(data)) {
    const entry = { project, present: false, key: false, files: 0, bytes: 0, records: 0, malformed: 0, oldest: null, newest: null };
    out.push(entry);
    if (!(await requireDirectory(projectsDir(data))) || !(await requireDirectory(projectDir(data, project)))) continue;
    entry.present = true;
    entry.key = (await kind(keyFile(data, project))) === 'other';
    if (!(await requireDirectory(eventsDir(data, project)))) continue;
    const days = [];
    for (const d of await readdir(eventsDir(data, project), { withFileTypes: true })) {
      const m = DAY_FILE.exec(d.name);
      if (!m || !d.isFile()) continue;
      days.push(m[1]);
      entry.bytes += (await lstat(join(eventsDir(data, project), d.name))).size;
    }
    days.sort();
    entry.files = days.length;
    entry.oldest = days[0] ?? null;
    entry.newest = days.at(-1) ?? null;
    const store = new EventStore({ data, project, retentionDays: 36500, maxBytes: Number.MAX_SAFE_INTEGER, maxRecords: Number.MAX_SAFE_INTEGER, now: () => now });
    const snap = await store.refresh();
    entry.records = snap.records.length;
    entry.malformed = snap.malformed;
  }
  return out;
}

/** Deletes daily files older than `days` in every project. */
export async function applyRetention({ data, days = DEFAULT_RETENTION_DAYS, now = new Date() }) {
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new EventsAdminError('engine.errors.badDays');
  return withAdminLock(data, async () => {
    const cutoff = retentionCutoff(now, days);
    const removed = [];
    if (!(await requireDirectory(projectsDir(data)))) return { cutoff, removed };
    for (const project of await knownProjects(data)) {
      if (!(await requireDirectory(projectDir(data, project)))) continue;
      if (!(await requireDirectory(eventsDir(data, project)))) continue;
      for (const d of await readdir(eventsDir(data, project), { withFileTypes: true })) {
        const m = DAY_FILE.exec(d.name);
        if (m && d.isFile() && m[1] < cutoff) {
          await rm(join(eventsDir(data, project), d.name));
          removed.push({ project, day: m[1] });
        }
      }
    }
    return { cutoff, removed };
  });
}

/**
 * Forces every reader to discard its read model and rebuild it from the log
 * on its next refresh, by writing a new epoch for the project(s).
 */
export async function rebuild({ data, project }) {
  if (project !== undefined) checkProject(project);
  return withAdminLock(data, async () => {
    const done = [];
    if (!(await requireDirectory(projectsDir(data)))) return { rebuilt: done };
    for (const p of project ? [project] : await knownProjects(data)) {
      if (!(await requireDirectory(projectDir(data, p)))) continue;
      const file = epochFile(data, p);
      const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
      await writeFile(temp, randomBytes(8).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temp, file);
      done.push(p);
    }
    return { rebuilt: done };
  });
}

/** Deletes one project's events, epoch and pseudonymization key. */
export async function deleteProject({ data, project, confirm }) {
  checkProject(project);
  if (confirm !== project) throw new EventsAdminError('engine.errors.confirmProject', { project });
  return withAdminLock(data, async () => {
    const dir = projectDir(data, project);
    const existed = (await requireDirectory(projectsDir(data))) && (await requireDirectory(dir));
    if (existed) await rm(dir, { recursive: true });
    return { project, deleted: existed };
  });
}

/** Deletes the events, epochs and keys of every configured project. */
export async function deleteAll({ data, confirm }) {
  if (confirm !== DELETE_ALL_CONFIRMATION) throw new EventsAdminError('engine.errors.confirmAll', { phrase: DELETE_ALL_CONFIRMATION });
  return withAdminLock(data, async () => {
    const deleted = [];
    if (!(await requireDirectory(projectsDir(data)))) return { deleted };
    for (const project of await knownProjects(data)) {
      const dir = projectDir(data, project);
      if (await requireDirectory(dir)) {
        await rm(dir, { recursive: true });
        deleted.push(project);
      }
    }
    if ((await requireDirectory(projectsDir(data))) && (await readdir(projectsDir(data))).length === 0) await rm(projectsDir(data), { recursive: true });
    return { deleted };
  });
}
