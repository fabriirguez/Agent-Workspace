// Claude Desktop configuration access. Only the allowlisted connector entry is
// changed; every other key is preserved as parsed. Writes are atomic
// (temporary file + rename in the same directory) and preceded by a backup of
// the exact snapshot the change was computed from.
//
// Concurrent changes (F07): the file is re-read and compared with that
// snapshot before the backup and again immediately before the rename; any
// difference aborts the operation. This narrows but cannot eliminate the race
// window between the last comparison and the rename, and Claude Desktop does
// not honor this tool's lock. Quit Claude Desktop before deploying.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { DeployError } from './errors.mjs';

/**
 * S3-05 safety condition. The configuration is rewritten with JSON.parse and
 * JSON.stringify, which preserves every value except duplicate object keys
 * (only the last survives) and numbers whose text is not their canonical form
 * (for example integers above 2^53, "1.0" or "1e3"). This scanner finds such
 * values so that a write can fail closed instead of altering them. Whitespace
 * and string escape forms are normalized; string values are unchanged.
 * Returns JSON paths only, never values. Input must already be valid JSON.
 */
export function unpreservableValues(text) {
  const issues = [];
  const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let i = 0;
  const skip = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const string = () => {
    let j = i + 1;
    while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
    const value = JSON.parse(text.slice(i, j + 1));
    i = j + 1;
    return value;
  };
  const value = path => {
    skip();
    const ch = text[i];
    if (ch === '{') {
      i++;
      const keys = new Set();
      skip();
      if (text[i] === '}') { i++; return; }
      for (;;) {
        skip();
        const key = string();
        if (keys.has(key)) issues.push({ kind: 'duplicate-key', path: [...path, key] });
        keys.add(key);
        skip(); i++; // ':'
        value([...path, key]);
        skip();
        if (text[i++] === ',') continue;
        return;
      }
    }
    if (ch === '[') {
      i++;
      skip();
      if (text[i] === ']') { i++; return; }
      for (let n = 0; ; n++) {
        value([...path, n]);
        skip();
        if (text[i++] === ',') continue;
        return;
      }
    }
    if (ch === '"') { string(); return; }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (m) {
      i += m[0].length;
      if (JSON.stringify(Number(m[0])) !== m[0]) issues.push({ kind: 'number', path });
      return;
    }
    i += text.startsWith('false', i) ? 5 : 4; // true / null
  };
  value([]);
  return issues.map(({ kind, path }) => ({ kind, path: path.map(String).join('.') || '(root)' }));
}

export function defaultConfigPath() {
  return join(homedir(), 'Library/Application Support/Claude/claude_desktop_config.json');
}

export async function readConfig(file) {
  let text;
  try { text = await readFile(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { text: undefined, config: { mcpServers: {} } };
    throw new DeployError('deploy.errors.configUnreadable');
  }
  let config;
  try { config = JSON.parse(text); } catch { throw new DeployError('deploy.errors.configUnreadable'); }
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      ('mcpServers' in config && (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)))) {
    throw new DeployError('deploy.errors.configShape');
  }
  config.mcpServers ??= {};
  return { text, config };
}

async function currentText(file) {
  try { return await readFile(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return undefined;
    throw new DeployError('deploy.errors.configUnreadable');
  }
}

async function assertUnchanged(file, snapshot) {
  if ((await currentText(file)) !== snapshot.text) throw new DeployError('deploy.errors.configChanged');
}

/**
 * Writes `config` if the file still equals `snapshot.text`. Returns the
 * backup path (undefined when no file existed). `hooks.beforeCommit` is a
 * test seam that runs between the snapshot and the final comparison.
 */
export async function writeConfig(file, config, snapshot, hooks = {}) {
  if (snapshot.text !== undefined) {
    const issues = unpreservableValues(snapshot.text);
    if (issues.length) {
      throw new DeployError('deploy.errors.configNotPreservable', { count: issues.length, paths: issues.slice(0, 3).map(x => x.path).join(', ') });
    }
  }
  await mkdir(dirname(file), { recursive: true });
  await hooks.beforeCommit?.();
  await assertUnchanged(file, snapshot);
  let backup;
  if (snapshot.text !== undefined) {
    backup = `${file}.aw-backup-${Date.now()}`;
    await writeFile(backup, snapshot.text, { mode: 0o600, flag: 'wx' });
  }
  const temp = `${file}.aw-tmp-${process.pid}`;
  const text = JSON.stringify(config, null, 2) + '\n';
  try {
    await writeFile(temp, text, { mode: 0o600, flag: 'wx' });
    await assertUnchanged(file, snapshot);
    await rename(temp, file);
  } catch (e) {
    await rm(temp, { force: true });
    throw e;
  }
  return { backup, written: text };
}

/**
 * Restores the state captured in `snapshot` only if the file still holds what
 * this tool wrote: the original text, or no file at all when none existed
 * (S2-03). Returns false when someone else changed the file meanwhile.
 */
export async function restoreConfig(file, snapshot, written) {
  if ((await currentText(file)) !== written) return false;
  if (snapshot.text === undefined) {
    await rm(file, { force: true });
    return true;
  }
  const temp = `${file}.aw-restore-${process.pid}`;
  await writeFile(temp, snapshot.text, { mode: 0o600 });
  await rename(temp, file);
  return true;
}

export function entryForRelease(record) {
  return { command: record.node, args: [record.server] };
}

export function entryForDeployment(record) {
  return record.kind === 'unmanaged' ? record.entry : entryForRelease(record);
}

export function sameEntry(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ------------------------------------------------- generic JSON object files
//
// Counterparts of readConfig/writeConfig for any settings file whose top level
// is a JSON object, such as the Claude Code user settings. Nothing is injected
// into the parsed value, and the caller supplies the i18n keys of its error
// messages (`errors.unreadable`, `errors.shape`, `errors.notPreservable`,
// `errors.changed`; each receives `{ file }`). Writes follow the same rules as
// writeConfig: fail closed on unpreservable values, compare with the snapshot
// before the backup and again immediately before the rename, back up the exact
// snapshot, and write atomically with mode 0600.

async function snapshotText(file, errors) {
  try { return await readFile(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return undefined;
    throw new DeployError(errors.unreadable, { file });
  }
}

async function assertSnapshot(file, snapshot, errors) {
  if ((await snapshotText(file, errors)) !== snapshot.text) throw new DeployError(errors.changed, { file });
}

/** Reads `file` as a JSON object. A missing file reads as `{}` with `text: undefined`. */
export async function readJsonObject(file, errors) {
  const text = await snapshotText(file, errors);
  if (text === undefined) return { text, value: {} };
  let value;
  try { value = JSON.parse(text); } catch { throw new DeployError(errors.unreadable, { file }); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DeployError(errors.shape, { file });
  return { text, value };
}

/**
 * Writes `value` to `file` if the file still equals `snapshot.text`; a
 * `value` of undefined deletes the file instead (used to restore the absence
 * of a file this tool created). Returns `{ backup, written }`, where
 * `written` is the new text (undefined after a deletion), suitable for
 * restoreConfig. `seams.beforeCommit` is a test seam that runs between the
 * snapshot and the final comparison.
 */
export async function writeJsonObject(file, value, snapshot, { errors, seams = {} }) {
  if (snapshot.text !== undefined) {
    const issues = unpreservableValues(snapshot.text);
    if (issues.length) {
      throw new DeployError(errors.notPreservable, { file, count: issues.length, paths: issues.slice(0, 3).map(x => x.path).join(', ') });
    }
  }
  await mkdir(dirname(file), { recursive: true });
  await seams.beforeCommit?.();
  await assertSnapshot(file, snapshot, errors);
  let backup;
  if (snapshot.text !== undefined) {
    backup = `${file}.aw-backup-${Date.now()}`;
    await writeFile(backup, snapshot.text, { mode: 0o600, flag: 'wx' });
  }
  if (value === undefined) {
    await assertSnapshot(file, snapshot, errors);
    await rm(file, { force: true });
    return { backup, written: undefined };
  }
  const temp = `${file}.aw-tmp-${process.pid}`;
  const text = JSON.stringify(value, null, 2) + '\n';
  try {
    await writeFile(temp, text, { mode: 0o600, flag: 'wx' });
    await assertSnapshot(file, snapshot, errors);
    await rename(temp, file);
  } catch (e) {
    await rm(temp, { force: true });
    throw e;
  }
  return { backup, written: text };
}
