#!/usr/bin/env node
// Agent event probe: isolated lab runner (Phase 1B.1, diagnostic only).
//
//   node probe/agent-events/lab.mjs --lab <empty temp dir> --claude <cli> --node <node22> --out <evidence.json>
//
// Creates a throwaway project with harmless text files, an explicitly scoped
// settings file whose only content is the probe hooks, and session-scoped
// subagent definitions. Runs a few bounded, read-only `claude -p` sessions with
// a clean environment (no inherited CLAUDE_* variables), user/project
// settings excluded (--setting-sources local), no MCP servers, and an explicit
// tool allowlist. Nothing global is modified. The model's text output is never
// stored; only exit status, duration, turns and cost are kept. The evidence
// file contains normalized records with pseudonyms relabelled to S1/A1/T1/P1.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze } from './analyze.mjs';

const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const lab = resolve(arg('--lab'));
const claude = resolve(arg('--claude'));
const node = resolve(arg('--node'));
const out = resolve(arg('--out'));
const only = arg('--only');
const collector = fileURLToPath(new URL('./collector.mjs', import.meta.url));
const store = join(lab, '.probe-store');
const config = join(lab, '.probe-config');

if (existsSync(join(lab, 'notes'))) throw new Error('lab directory must be new');
mkdirSync(join(lab, 'notes'), { recursive: true });
mkdirSync(config, { recursive: true });
for (const [file, text] of Object.entries({ 'a.txt': 'alpha', 'b.txt': 'bravo', 'c.txt': 'charlie', 'd.txt': 'delta' })) {
  writeFileSync(join(lab, 'notes', file), `${text}\n`);
}
for (let i = 1; i <= 8; i++) writeFileSync(join(lab, 'notes', `slow-${i}.txt`), `slow ${i}\n`);

const hook = { type: 'command', command: node, args: [collector, '--store', store, '--project', 'probe-lab'], timeout: 10 };
const settings = {
  hooks: {
    SessionStart: [{ hooks: [hook] }],
    SessionEnd: [{ hooks: [hook] }],
    SubagentStart: [{ hooks: [hook] }],
    SubagentStop: [{ hooks: [hook] }],
    Stop: [{ hooks: [hook] }],
    StopFailure: [{ hooks: [hook] }],
    Interrupt: [{ hooks: [hook] }],
    PreToolUse: [{ matcher: 'Agent|Task|SendMessage', hooks: [hook] }],
    PostToolUse: [{ matcher: 'Agent|Task|SendMessage', hooks: [hook] }],
    PostToolUseFailure: [{ matcher: 'Agent|Task|SendMessage', hooks: [hook] }]
  }
};
writeFileSync(join(config, 'settings.json'), JSON.stringify(settings, null, 2));
const agents = {
  'probe-reader': {
    description: 'Reads the files it is given inside the probe lab and replies with their first lines. Use for probe reading tasks.',
    prompt: 'You are a probe agent. Use the Read tool on each file you are given, in order, and reply with their first lines only, one per line. Use no other tools.',
    tools: ['Read'],
    model: 'haiku'
  },
  'probe-coordinator': {
    description: 'Coordinates a nested probe task by launching exactly one probe-reader subagent.',
    prompt: 'You coordinate a probe. Launch exactly one probe-reader subagent with the Agent tool (subagent_type "probe-reader") asking it to read notes/c.txt, in the foreground. Wait for its answer and reply with that answer only. Use no other tools.',
    tools: ['Agent'],
    model: 'haiku'
  }
};
writeFileSync(join(config, 'agents.json'), JSON.stringify(agents, null, 2));

const env = {
  HOME: process.env.HOME, USER: process.env.USER, LOGNAME: process.env.LOGNAME, SHELL: '/bin/zsh',
  TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8', TERM: 'dumb', PATH: `${resolve(node, '..')}:/usr/bin:/bin`
};
const baseArgs = [
  '--model', 'haiku',
  '--settings', join(config, 'settings.json'),
  '--setting-sources', 'local',
  '--agents', join(config, 'agents.json'),
  '--strict-mcp-config',
  '--allowedTools', 'Agent', 'Read', 'Glob', 'SendMessage',
  '--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch',
  '--output-format', 'json',
  '--max-turns', '16'
];

function eventsSoFar() {
  try { return readFileSync(join(store, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}

function run(label, args, { killOn, signal = 'SIGTERM', limitMs = 240000 } = {}) {
  return new Promise(done => {
    const started = Date.now();
    const child = spawn(claude, ['-p', ...args, ...baseArgs], { cwd: lab, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderrBytes = 0;
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderrBytes += d.length; });
    let killed = null;
    const deadline = setTimeout(() => { killed = 'timeout'; child.kill('SIGKILL'); }, limitMs);
    let watcher;
    if (killOn) {
      const before = eventsSoFar().length;
      watcher = setInterval(() => {
        if (eventsSoFar().slice(before).some(killOn)) { killed = signal; clearInterval(watcher); child.kill(signal); }
      }, 100);
    }
    child.on('close', code => {
      clearTimeout(deadline);
      if (watcher) clearInterval(watcher);
      let summary = null;
      try {
        const j = JSON.parse(stdout);
        summary = { isError: j.is_error ?? null, subtype: j.subtype ?? null, turns: j.num_turns ?? null, costUsd: j.total_cost_usd ?? null, durationMs: j.duration_ms ?? null };
      } catch {}
      done({ label, exitCode: code, killed, elapsedMs: Date.now() - started, stderrBytes, summary });
    });
  });
}

const rootId = randomUUID();
const interruptedId = randomUUID();
const runs = [];
const scenarios = {
  async parallelNested() {
    runs.push(await run('parallel-and-nested', ['--session-id', rootId,
      'Probe task, keep it minimal. In ONE message, launch two probe-reader subagents in parallel with the Agent tool: the first reads notes/a.txt with run_in_background true, the second reads notes/b.txt with run_in_background false. Then launch one probe-coordinator subagent in the foreground. When all three have answered, reply with their answers, one per line, and nothing else.']));
  },
  async resume() {
    runs.push(await run('resume-session-and-subagent', ['--resume', rootId,
      'Probe task, keep it minimal. Use SendMessage to the probe-reader subagent that read notes/a.txt (address it by its agent ID from earlier in this conversation) asking it to also read notes/d.txt. Reply with its answer only.']));
  },
  async interrupt() {
    runs.push(await run('terminated-during-subagent', ['--session-id', interruptedId,
      'Probe task. Launch one probe-reader subagent in the foreground asking it to read notes/slow-1.txt through notes/slow-8.txt one by one. Reply with its answer.'],
      { killOn: r => r.event === 'SubagentStart', signal: 'SIGTERM' }));
  },
  async killed() {
    runs.push(await run('killed-during-subagent', ['--session-id', randomUUID(),
      'Probe task. Launch one probe-reader subagent in the foreground asking it to read notes/slow-1.txt through notes/slow-8.txt one by one. Reply with its answer.'],
      { killOn: r => r.event === 'SubagentStart', signal: 'SIGKILL' }));
  }
};
const defaults = ['parallelNested', 'resume', 'interrupt'];
for (const [name, fn] of Object.entries(scenarios)) if (only ? only.split(',').includes(name) : defaults.includes(name)) await fn();
await new Promise(r => setTimeout(r, 4000)); // let late hooks land

// Relabel pseudonyms to ordinal labels and times to offsets for the evidence file.
const records = eventsSoFar();
const labels = new Map();
const counters = {};
const label = v => {
  if (typeof v === 'string' && v.startsWith('main:')) return `main:${label(v.slice(5))}`;
  if (typeof v !== 'string' || !/^[satp]_[0-9a-f]{12}$/.test(v)) return v;
  if (!labels.has(v)) { const k = v[0].toUpperCase(); counters[k] = (counters[k] ?? 0) + 1; labels.set(v, `${k}${counters[k]}`); }
  return labels.get(v);
};
const relabel = x => (Array.isArray(x) ? x.map(relabel) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, relabel(v)])) : label(x));
const t0 = records.length ? Date.parse(records[0].at) : 0;
const evidence = {
  generatedBy: 'probe/agent-events/lab.mjs',
  cli: process.env.AW_PROBE_CLI_VERSION ?? null,
  runs,
  records: records.map(r => ({ ...relabel({ ...r, at: undefined }), atMs: Date.parse(r.at) - t0 })),
  analysis: relabel(analyze(records))
};
mkdirSync(resolve(out, '..'), { recursive: true });
writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n');
if (process.argv.includes('--clean')) rmSync(lab, { recursive: true, force: true });
console.log(JSON.stringify({ runs, records: records.length, out }, null, 1));
