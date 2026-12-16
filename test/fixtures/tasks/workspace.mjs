// Test fixtures for tasks and providers: temporary workspaces (home with
// project roots, workspace root with config/workspace.json, data directory)
// and stub provider CLIs written as small executable Node scripts.
//
// Nothing here touches the real home, ~/.agent-workspace, ~/.claude or
// ~/.codex: every path lives under a fresh temporary directory.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRegistry } from '../../../workspace/registry.mjs';

export const SAMPLE_OUTPUT = Object.freeze({
  status: 'succeeded',
  summary: 'The module exposes two functions.',
  findings: [
    { title: 'Entry point', detail: 'main() starts the server.', severity: 'info', evidence: [{ file: 'src/main.js', lines: 'L1-L3' }] },
    { title: 'Missing file', detail: 'Referenced but absent.', severity: 'medium', evidence: [{ file: 'src/missing.js', lines: null }] }
  ]
});

/**
 * Claude Code JSON result (`claude -p --output-format json`) with the field
 * names observed in the live lab run; values are synthetic.
 */
export function claudeResult(structured = SAMPLE_OUTPUT, over = {}) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    api_error_status: null,
    duration_ms: 1234,
    duration_api_ms: 1000,
    ttft_ms: 500,
    ttft_stream_ms: 510,
    time_to_request_ms: 20,
    first_content_frame_ms: 600,
    num_turns: 3,
    result: JSON.stringify(structured),
    stop_reason: 'tool_use',
    session_id: '00000000-0000-4000-8000-000000000000',
    total_cost_usd: 0.0123,
    usage: { input_tokens: 10, output_tokens: 20 },
    modelUsage: {},
    permission_denials: [],
    terminal_reason: 'completed',
    fast_mode_state: 'off',
    fast_mode_disabled_reason: 'none',
    subagent_stats: { spawned: 0 },
    safety_stops: 0,
    structured_output: structured,
    uuid: '00000000-0000-4000-8000-000000000001',
    queued_turn_count: 0,
    result_index: 0,
    credential_expires_at: '2099-01-01T00:00:00.000Z',
    ...over
  };
}

/**
 * A fresh temporary workspace. `projects`: [{ id, label, policy?, providers?, files? }].
 * Project roots are created under <dir>/home/Projects/<label-id> with `files`.
 */
export function makeWorkspace({ projects = [{ id: 'alpha' }], agentProfiles, defaultProject } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aw-tasks-')));
  const home = join(dir, 'home');
  const root = join(dir, 'aw');
  const dataDir = join(root, 'data');
  const config = { schema: 1, projects: [], preferences: { defaultProject: defaultProject ?? projects[0].id } };
  for (const p of projects) {
    const rel = `Projects/${p.id}`;
    const abs = join(home, rel);
    mkdirSync(abs, { recursive: true });
    if (p.knowledge?.vault) mkdirSync(join(home, p.knowledge.vault), { recursive: true });
    for (const [file, text] of Object.entries(p.files ?? { 'src/main.js': 'export function main() {}\n' })) {
      mkdirSync(join(abs, file, '..'), { recursive: true });
      writeFileSync(join(abs, file), text);
    }
    config.projects.push({
      id: p.id, label: p.label ?? p.id.toUpperCase(), roots: [rel],
      ...(p.policy ? { policy: p.policy } : {}), ...(p.providers ? { providers: p.providers } : {}), ...(p.active === false ? { active: false } : {}),
      ...(p.knowledge ? { knowledge: p.knowledge } : {})
    });
  }
  if (agentProfiles) config.agentProfiles = agentProfiles;
  mkdirSync(join(root, 'config'), { recursive: true });
  writeFileSync(join(root, 'config', 'workspace.json'), JSON.stringify(config, null, 2));
  const registry = createRegistry({ root, home });
  if (registry.load().source !== 'file') throw new Error('fixture registry invalid');
  const projectRoot = id => join(home, 'Projects', id);
  return { dir, home, root, dataDir, registry, projectRoot, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Writes an executable stub CLI at <dir>/bin/<name>. Its behaviour comes
 * from <dir>/bin/<name>.json (an object, or an array used one entry per
 * call), and every call is appended to <dir>/bin/<name>.calls.jsonl with its
 * argv, cwd, env, pid and the kind of its stdin. Behaviour fields:
 *   stdout, stderr, exitCode, sleepMs, ignoreTerm,
 *   lastMessage (string written to the file after "-o"),
 *   version (answer to --version), loginExit (exit code of "login status"),
 *   byTitle: { "<task title>": { ...fields } } (per-task overrides).
 */
export function writeStub(dir, name, behaviour = {}) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const file = join(bin, name);
  const behaviourFile = `${file}.json`;
  const calls = `${file}.calls.jsonl`;
  writeFileSync(behaviourFile, JSON.stringify(behaviour));
  writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
const argv = process.argv.slice(2);
let n = 0;
try { n = fs.readFileSync(${JSON.stringify(calls)}, 'utf8').split('\\n').filter(Boolean).length; } catch {}
const all = JSON.parse(fs.readFileSync(${JSON.stringify(behaviourFile)}, 'utf8'));
const base = Array.isArray(all) ? (all[n] ?? all[all.length - 1]) : all;
// Per-task behaviour: the prompt (last argument) starts with "Task T-XXXXXXXX (kind): <title>".
const title = (/^Task T-[A-Z2-7]{8} \\([a-z]+\\): (.*)$/m.exec(argv[argv.length - 1] ?? '') ?? [])[1];
const b = base.byTitle && base.byTitle[title] ? { ...base, ...base.byTitle[title] } : base;
// Signal handling is in place before the call is recorded.
if (b.ignoreTerm) process.on('SIGTERM', () => {});
const stdin = (() => { try { const st = fs.fstatSync(0); return st.isCharacterDevice() ? 'char-device' : st.isFIFO() ? 'pipe' : 'other'; } catch { return 'closed'; } })();
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv, cwd: process.cwd(), env: process.env, pid: process.pid, stdin, title: title ?? null, at: Date.now() }) + '\\n');
if (argv[0] === '--version') { process.stdout.write((b.version ?? '9.9.9 (stub)') + '\\n'); process.exit(0); }
if (argv[0] === 'login' && argv[1] === 'status') { process.stdout.write('Logged in using a SECRET-TOKEN-VALUE\\n'); process.exit(b.loginExit ?? 0); }
const finish = () => {
  const o = argv.indexOf('-o');
  if (o >= 0 && typeof b.lastMessage === 'string') fs.writeFileSync(argv[o + 1], b.lastMessage);
  if (b.stderr) process.stderr.write(b.stderr);
  process.stdout.write(typeof b.stdout === 'string' ? b.stdout : '', () => process.exit(b.exitCode ?? 0));
};
if (b.sleepMs) setTimeout(finish, b.sleepMs); else finish();
`);
  chmodSync(file, 0o755);
  return {
    file,
    set: next => writeFileSync(behaviourFile, JSON.stringify(next)),
    calls: () => {
      try { return readFileSync(calls, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
    }
  };
}

/** Polls `predicate` until true (bounded). */
export async function until(predicate, { timeoutMs = 10_000, stepMs = 25 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await predicate()) return true;
    await new Promise(r => setTimeout(r, stepMs));
  }
  throw new Error('condition not reached in time');
}
