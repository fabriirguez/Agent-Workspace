// Incremental reader of one project's append-only event log (ADR-004 sections
// 2, 6 and 7). Read-only: it never writes, repairs or deletes anything.
//
// Each refresh lists the daily files and reads only the bytes appended since
// the previous refresh, tracked per file by device, inode, byte offset,
// modification time and two fingerprints: the first 64 bytes read and the
// bytes from the start of the last complete line to the offset. Every refresh
// opens each kept file and checks both fingerprints (a few small reads).
// A partial trailing line is kept until it is completed. A file that shrank,
// was replaced, or was rewritten in place (different fingerprint, or a new
// modification time at an unchanged size) is re-read from the start; a
// deleted file is dropped; a change of the project's epoch file (written by
// the admin CLI on rebuild) discards the whole read model. In-place edits that
// grow a file while keeping both fingerprints are not detectable cheaply; run
// "rebuild" after editing logs by hand. Lines that are not valid version 1
// records of this project are skipped and counted.
//
// Symbolic links are never followed: projects/, the project directory and
// events/ must be real directories (otherwise the store is unavailable), the
// epoch and daily files are opened with O_NOFOLLOW and O_NONBLOCK and must be
// regular files.
//
// Bounds: files older than the retention period are ignored; at most
// `maxBytes` of log are read, newest files first (if the newest file alone is
// larger, only its last `maxBytes` are read, starting at a line boundary, and
// the window moves forward once the file has grown by another `maxBytes`);
// at most `maxRecords` records are kept per file and returned overall,
// newest by time. Exceeding a bound sets `truncated`.
import { lstat, open, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { validateRecord, MAX_RECORD_BYTES } from './schema.mjs';
import { DAY_FILE, DEFAULT_RETENTION_DAYS, epochFile, eventsDir, projectDir, projectsDir, retentionCutoff } from './layout.mjs';

export const DEFAULT_MAX_BYTES = 48 * 1024 * 1024;
export const DEFAULT_MAX_RECORDS = 50_000;
const CHUNK = 1024 * 1024;
const NEWLINE = 0x0a;
const PRINT = 64;              // head fingerprint length in bytes
const TAIL_MAX = 2 * MAX_RECORD_BYTES + 2;
const MAX_EPOCH_BYTES = 128;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const byTime = (a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);

export class StoreUnavailableError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'StoreUnavailableError';
  }
}

const notFound = e => e?.code === 'ENOENT' || e?.code === 'ENOTDIR';

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, position + read);
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}

/** 'missing' | 'directory' (a real one); anything else throws StoreUnavailableError. */
async function realDirectory(path, reason) {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) throw new StoreUnavailableError(reason);
    return 'directory';
  } catch (e) {
    if (notFound(e)) return 'missing';
    throw e instanceof StoreUnavailableError ? e : new StoreUnavailableError(reason);
  }
}

export class EventStore {
  constructor({ data, project, maxBytes = DEFAULT_MAX_BYTES, maxRecords = DEFAULT_MAX_RECORDS, retentionDays = DEFAULT_RETENTION_DAYS, now = () => new Date() }) {
    this.data = data;
    this.project = project;
    this.maxBytes = maxBytes;
    this.maxRecords = maxRecords;
    this.retentionDays = retentionDays;
    this.now = now;
    this.files = new Map();   // name -> file state (see #fresh)
    this.epoch = null;
    this.version = 0;         // incremented whenever the record set changes
    this.inflight = null;
  }

  reset() {
    if (this.files.size > 0) this.version++;
    this.files.clear();
  }

  /** Single-flight refresh: concurrent callers share one pass over the files. */
  refresh() {
    this.inflight ??= this.#refresh().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async #readEpoch() {
    let handle;
    try {
      handle = await open(epochFile(this.data, this.project), READ_FLAGS);
    } catch (e) {
      if (notFound(e)) return '';
      throw new StoreUnavailableError('epoch');
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_EPOCH_BYTES) throw new StoreUnavailableError('epoch');
      return (await readAt(handle, 0, info.size)).toString('utf8').trim();
    } finally {
      await handle.close();
    }
  }

  async #refresh() {
    // projects/ and the project directory must be real directories; a symbolic
    // link (or any other file type) makes the store unavailable.
    if ((await realDirectory(this.data, 'data-directory')) === 'missing' ||
        (await realDirectory(projectsDir(this.data), 'projects-directory')) === 'missing' ||
        (await realDirectory(projectDir(this.data, this.project), 'project-directory')) === 'missing') {
      this.reset();
      this.epoch = null;
      return this.#result(false);
    }
    const epoch = await this.#readEpoch();
    if (epoch !== this.epoch) { this.reset(); this.epoch = epoch; }

    const dir = eventsDir(this.data, this.project);
    if ((await realDirectory(dir, 'events-directory')) === 'missing') { this.reset(); return this.#result(false); }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (notFound(e)) { this.reset(); return this.#result(false); }
      throw new StoreUnavailableError('events-directory');
    }
    const cutoff = retentionCutoff(this.now(), this.retentionDays);
    const names = entries
      .filter(e => e.isFile() && DAY_FILE.test(e.name) && DAY_FILE.exec(e.name)[1] >= cutoff)
      .map(e => e.name)
      .sort()
      .reverse();

    let truncated = false;
    let budget = this.maxBytes;
    const keep = new Set();
    for (const name of names) {
      let info;
      try { info = await lstat(join(dir, name)); } catch (e) { if (notFound(e)) continue; throw new StoreUnavailableError('event-file'); }
      if (!info.isFile()) continue;
      if (info.size > budget) {
        truncated = true;
        // The newest file alone exceeds the budget: keep its most recent part.
        if (keep.size === 0) {
          keep.add(name);
          await this.#readFile(join(dir, name), name, info, info.size - budget);
        }
        break;
      }
      budget -= info.size;
      keep.add(name);
      await this.#readFile(join(dir, name), name, info, 0);
    }
    for (const name of [...this.files.keys()]) {
      if (!keep.has(name)) { this.files.delete(name); this.version++; }
    }
    let capped = false;
    for (const state of this.files.values()) capped ||= state.capped;
    return this.#result(true, truncated || capped);
  }

  #fresh(name, info, previous, start) {
    if (previous) this.version++;
    const state = {
      dev: info.dev, ino: info.ino, mtimeMs: null,
      start,                  // first byte of the first complete line read
      offset: start,          // next byte to read
      skip: start > 0,        // discard the partial line at a tail start
      head: Buffer.alloc(0), tail: Buffer.alloc(0), tailFrom: start, lastLine: null,
      carry: Buffer.alloc(0), records: [], malformed: 0, capped: false
    };
    this.files.set(name, state);
    return state;
  }

  async #readFile(path, name, info, start) {
    let state = this.files.get(name);
    if (!state || state.dev !== info.dev || state.ino !== info.ino || info.size < state.offset) state = this.#fresh(name, info, state, start);
    // A tail window that fell more than one budget behind starts again near the end.
    else if (start > 0 && state.start < start - this.maxBytes) state = this.#fresh(name, info, state, start);
    let handle;
    try {
      handle = await open(path, READ_FLAGS);
    } catch (e) {
      if (notFound(e)) { this.files.delete(name); this.version++; return; }
      throw new StoreUnavailableError('event-file');
    }
    try {
      const current = await handle.stat();
      if (!current.isFile()) throw new StoreUnavailableError('event-file');
      if (current.ino !== state.ino || current.dev !== state.dev) return; // replaced meanwhile; next refresh re-reads
      if (current.size < state.offset) state = this.#fresh(name, current, state, start);
      if (state.offset > state.start) {
        const head = await readAt(handle, state.start, state.head.length);
        const tail = await readAt(handle, state.tailFrom, state.tail.length);
        const rewritten = !head.equals(state.head) || !tail.equals(state.tail) ||
          (current.size === state.offset && current.mtimeMs !== state.mtimeMs);
        if (rewritten) state = this.#fresh(name, current, state, start);
      }
      // A tail start exactly at a line boundary keeps that line.
      if (state.skip && state.offset === state.start && state.start > 0) {
        const previous = await readAt(handle, state.start - 1, 1);
        if (previous[0] === NEWLINE) state.skip = false;
      }
      const end = current.size;
      while (state.offset < end) {
        let chunk = await readAt(handle, state.offset, Math.min(CHUNK, end - state.offset));
        if (chunk.length === 0) break;
        let at = state.offset;
        state.offset += chunk.length;
        if (state.skip) {
          const i = chunk.indexOf(NEWLINE);
          if (i === -1) { state.start = state.offset; continue; }
          chunk = chunk.subarray(i + 1);
          at += i + 1;
          state.start = at;
          state.skip = false;
        }
        this.#consume(state, chunk, at);
      }
      const span = state.offset - state.start;
      state.head = await readAt(handle, state.start, Math.min(PRINT, span));
      state.tailFrom = Math.max(state.lastLine ?? state.start, state.offset - TAIL_MAX, state.start);
      state.tail = await readAt(handle, state.tailFrom, state.offset - state.tailFrom);
      state.mtimeMs = current.mtimeMs;
    } finally {
      await handle.close();
    }
  }

  // `position` is the file offset of chunk[0]; the carry precedes it.
  #consume(state, chunk, position) {
    const base = position - state.carry.length;
    const data = state.carry.length ? Buffer.concat([state.carry, chunk]) : chunk;
    let start = 0;
    let added = false;
    for (let i = data.indexOf(NEWLINE); i !== -1; i = data.indexOf(NEWLINE, start)) {
      const line = data.subarray(start, i);
      state.lastLine = base + start;
      start = i + 1;
      if (line.length === 0) continue;
      let record = null;
      if (line.length <= MAX_RECORD_BYTES) {
        try { record = JSON.parse(line.toString('utf8')); } catch { record = null; }
      }
      if (record !== null && validateRecord(record, this.project)) { state.records.push(record); added = true; }
      else state.malformed++;
    }
    state.carry = Buffer.from(data.subarray(start));
    if (state.carry.length > MAX_RECORD_BYTES) { state.malformed++; state.carry = Buffer.alloc(0); }
    if (state.records.length > this.maxRecords) {
      state.records.sort(byTime);
      state.records.splice(0, state.records.length - this.maxRecords);
      state.capped = true;
    }
    if (added) this.version++;
  }

  #result(present, truncated = false) {
    let records = [];
    let malformed = 0;
    for (const state of this.files.values()) {
      records = records.concat(state.records);
      malformed += state.malformed;
    }
    if (records.length > this.maxRecords) {
      records.sort(byTime);
      records = records.slice(records.length - this.maxRecords);
      truncated = true;
    }
    return { present, records, malformed, truncated, version: this.version };
  }
}
