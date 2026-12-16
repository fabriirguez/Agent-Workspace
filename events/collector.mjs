#!/usr/bin/env node
// Agent Workspace hook collector (v0.2.0, ADR-004).
//
// Registered as an asynchronous command hook:
//   { "type": "command", "command": "<node>", "args": ["<release>/events/collector.mjs",
//     "--data", "<data dir>", "--agent-workspace-hook", "1"], "timeout": 10, "async": true }
// Optional: "--config <file>" (the workspace registry; without it no project
// is registered and nothing is recorded), "--home <dir>" (project roots are resolved under it;
// default: the user's home) and "--retention-days <n>" (default 14).
//
// Guarantees:
// - Silent: never writes to stdout or stderr (SessionStart stdout would be
//   injected into the agent's context) and always exits 0, so it can never
//   block a tool call, a stop or a session.
// - Bounded: at most 4 MiB of input and 8 seconds of run time.
// - Filtered before anything is written: payloads whose working directory is
//   not inside a configured project, and events that are not recorded, leave
//   no trace (no directory, key or file is created for them).
// - Minimal: only the allowlisted version 1 record is appended, as one line
//   with a single O_APPEND write to <data>/projects/<p>/events/<UTC date>.jsonl
//   (mode 0600). The raw payload is discarded in memory.
//
// A user-level hook runs for every Claude Code session of the user and
// therefore receives payloads from other projects too; this process drops them
// before writing. It does not give the hook project-scoped execution.
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { DEFAULT_RETENTION_DAYS } from './layout.mjs';
import { ingest } from './ingest.mjs';

const MAX_INPUT = 4 * 1024 * 1024;
const MAX_RUNTIME_MS = 8000;

function argument(name) {
  const i = process.argv.indexOf(name);
  return i > 1 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}

function finish() { process.exit(0); }

function main() {
  const data = argument('--data');
  const home = argument('--home') ?? homedir();
  const days = Number(argument('--retention-days') ?? DEFAULT_RETENTION_DAYS);
  const configFile = argument('--config');
  if (argument('--agent-workspace-hook') !== '1' || !data || !isAbsolute(data) || !isAbsolute(home)) finish();
  if (configFile !== undefined && !isAbsolute(configFile)) finish();
  const retentionDays = Number.isInteger(days) && days >= 1 && days <= 3650 ? days : DEFAULT_RETENTION_DAYS;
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
      ingest(Buffer.concat(chunks).toString('utf8'), { data, home, retentionDays, configFile });
    } catch {
      // Malformed input and I/O errors are dropped silently by design.
    }
    finish();
  });
}

try { main(); } catch { finish(); }
