#!/usr/bin/env node
// Agent event probe: hook command entry point (Phase 1B.1, diagnostic only).
//
// Usage in an explicitly scoped settings file (never in global settings):
//   { "type": "command", "command": "<node>", "args": ["<this file>",
//     "--store", "<dir>", "--project", "<label>"], "timeout": 5 }
//
// Guarantees: never writes to stdout or stderr (stdout of some hooks is
// injected into the agent's context), always exits 0 (a non-zero or 2 exit
// could block a tool call or a stop), bounded input size and run time, and only
// the normalized allowlisted record is written: one JSON line appended to
// <store>/events.jsonl with mode 0600. The raw payload is discarded in memory.
import { appendFileSync, closeSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { normalizeHookPayload, pseudonymizer } from './normalize.mjs';

const MAX_INPUT = 4 * 1024 * 1024;
// Upper bound when stdin never closes; the hook's own timeout is the outer limit.
const MAX_RUNTIME_MS = 8000;
const KEY_BYTES = 32;

function argument(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/**
 * Returns the store's pseudonymization key, creating it atomically on first
 * use. The key is written completely to a private temporary file and then
 * hard-linked into place (link fails if the key already exists), so a
 * concurrent reader never sees a partially written key. Creating the file
 * with "wx" and writing afterwards let a racing process read an empty key and
 * drop its event.
 */
function storeKey(store) {
  const file = join(store, 'pseudonym.key');
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const key = readFileSync(file);
      if (key.length === KEY_BYTES) return key;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const temp = join(store, `.pseudonym.key.${process.pid}.${randomBytes(6).toString('hex')}`);
    writeFileSync(temp, randomBytes(KEY_BYTES), { mode: 0o600, flag: 'wx' });
    try { linkSync(temp, file); } catch (e) { if (e.code !== 'EEXIST') { unlinkSync(temp); throw e; } }
    unlinkSync(temp);
  }
  throw new Error('pseudonymization key unavailable');
}

function finish() { process.exit(0); }

try {
  const store = argument('--store');
  const project = argument('--project') ?? null;
  if (!store) finish();
  setTimeout(finish, MAX_RUNTIME_MS).unref();
  const chunks = [];
  let size = 0;
  process.stdin.on('data', chunk => {
    size += chunk.length;
    if (size > MAX_INPUT) finish();
    chunks.push(chunk);
  });
  process.stdin.on('error', finish);
  process.stdin.on('end', () => {
    try {
      mkdirSync(store, { recursive: true, mode: 0o700 });
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const record = normalizeHookPayload(payload, {
        pseudo: pseudonymizer(storeKey(store)),
        project,
        receivedAt: new Date().toISOString(),
        parentPid: process.ppid
      });
      if (record) {
        const file = join(store, 'events.jsonl');
        closeSync(openSync(file, 'a', 0o600));
        // One write call with O_APPEND per record keeps concurrent lines intact.
        appendFileSync(file, JSON.stringify(record) + '\n');
      }
    } catch {
      // Malformed input or I/O errors are dropped silently by design.
    }
    finish();
  });
} catch {
  finish();
}
