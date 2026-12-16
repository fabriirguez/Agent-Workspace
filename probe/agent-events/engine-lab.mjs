#!/usr/bin/env node
// Integrated real-session lab for the v0.2.0 event engine (diagnostic; it runs
// real Claude Code sessions and costs a few cents with Haiku).
//
//   node probe/agent-events/engine-lab.mjs --lab <new empty dir> --claude <cli> --node <node22> --out <report.json> [--only a,b]
//
// Everything lives under --lab: a scratch home with a stand-in Woodland root
// (<lab>/home/Projects/woodland, NOT the real project), the event data directory
// and a session-scoped settings file holding exactly the production hook
// groups from deploy/hooks.mjs (exec form, async, timeout 10), with a lab
// registry that registers the stand-in project ("--config") and "--home" so
// the collector maps the stand-in root. Sessions run with a clean
// environment, --setting-sources local (no user or project settings, so no
// real hooks), no MCP servers and a read-only tool allowlist. Nothing global
// is modified. Model output is never stored.
//
// The report contains: run summaries, whether `claude agents --json --all`
// lists a running `claude -p` session, a privacy scan of the raw log, record
// counts per event, and the workspace_agents / workspace_agent_detail results
// of the real reader (display handles and labels only).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hookGroups } from '../../deploy/hooks.mjs';
import { listClaudeSessions } from '../../core.mjs';
import { createAgentReader } from '../../events/reader.mjs';
import { parseAgentDetailOutput, parseAgentsOutput } from '../../shared/agents-contract.mjs';

const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const lab = resolve(arg('--lab'));
const claude = resolve(arg('--claude'));
const node = resolve(arg('--node'));
const out = resolve(arg('--out'));
const only = arg('--only');
const collector = fileURLToPath(new URL('../../events/collector.mjs', import.meta.url));
const home = join(lab, 'home');
const project = join(home, 'Projects', 'woodland');
const data = join(lab, 'data');
const config = join(lab, 'config');

if (existsSync(lab) && readdirSync(lab).length) throw new Error('lab directory must be new or empty');
mkdirSync(join(project, 'notes'), { recursive: true });
mkdirSync(config, { recursive: true });
const contents = { 'a.txt': 'alpha', 'b.txt': 'bravo', 'c.txt': 'charlie', 'd.txt': 'delta' };
for (const [file, text] of Object.entries(contents)) writeFileSync(join(project, 'notes', file), `${text}\n`);
for (let i = 1; i <= 8; i++) writeFileSync(join(project, 'notes', `slow-${i}.txt`), `slow ${i}\n`);

// No project is built in: register the stand-in root, as a real workspace would.
const registry = join(config, 'workspace.json');
writeFileSync(registry, JSON.stringify({ schema: 1, projects: [{ id: 'woodland', label: 'Woodland (lab stand-in)', roots: ['Projects/woodland'] }] }), { mode: 0o600 });
const hooks = hookGroups({ node, collector, dataDir: data, configFile: registry });
for (const groups of Object.values(hooks)) for (const g of groups) for (const h of g.hooks) h.args.push('--home', home);
writeFileSync(join(config, 'settings.json'), JSON.stringify({ hooks }, null, 2));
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

function logLines() {
  const dir = join(data, 'projects', 'woodland', 'events');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap(f => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean));
}
const records = () => logLines().map(l => JSON.parse(l));

const listing = [];
async function checkListed(label, sessionId) {
  try {
    const rows = await listClaudeSessions();
    const row = rows.find(r => r?.sessionId === sessionId);
    listing.push({ label, listed: Boolean(row), kind: row?.kind ?? null, status: row?.status ?? null });
  } catch {
    listing.push({ label, listed: null, kind: null, status: null });
  }
}

function run(label, args, { sessionId, killOn, signal = 'SIGTERM', limitMs = 240000 } = {}) {
  return new Promise(done => {
    const started = Date.now();
    const child = spawn(claude, ['-p', ...args, ...baseArgs], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderrBytes = 0;
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderrBytes += d.length; });
    let killed = null;
    const deadline = setTimeout(() => { killed = 'timeout'; child.kill('SIGKILL'); }, limitMs);
    const listTimer = sessionId ? setTimeout(() => checkListed(label, sessionId), 2500) : null;
    let watcher;
    if (killOn) {
      const before = records().length;
      watcher = setInterval(() => {
        if (records().slice(before).some(killOn)) { killed = signal; clearInterval(watcher); child.kill(signal); }
      }, 100);
    }
    child.on('close', code => {
      clearTimeout(deadline);
      if (listTimer) clearTimeout(listTimer);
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
const ids = [rootId];
const runs = [];
const scenarios = {
  async parallelNested() {
    runs.push(await run('parallel-and-nested', ['--session-id', rootId,
      'Probe task, keep it minimal. In ONE message, launch two probe-reader subagents in parallel with the Agent tool: the first reads notes/a.txt with run_in_background true, the second reads notes/b.txt with run_in_background false. Then launch one probe-coordinator subagent in the foreground. When all three have answered, reply with their answers, one per line, and nothing else.'],
      { sessionId: rootId }));
  },
  async resume() {
    runs.push(await run('resume-session-and-subagent', ['--resume', rootId,
      'Probe task, keep it minimal. Use SendMessage to the probe-reader subagent that read notes/a.txt (address it by its agent ID from earlier in this conversation) asking it to also read notes/d.txt. Reply with its answer only.']));
  },
  async interrupt() {
    const id = randomUUID();
    ids.push(id);
    runs.push(await run('terminated-during-subagent', ['--session-id', id,
      'Probe task. Launch one probe-reader subagent in the foreground asking it to read notes/slow-1.txt through notes/slow-8.txt one by one. Reply with its answer.'],
      { killOn: r => r.event === 'SubagentStart', signal: 'SIGTERM' }));
  },
  async killed() {
    const id = randomUUID();
    ids.push(id);
    runs.push(await run('killed-during-subagent', ['--session-id', id,
      'Probe task. Launch one probe-reader subagent in the foreground asking it to read notes/slow-1.txt through notes/slow-8.txt one by one. Reply with its answer.'],
      { killOn: r => r.event === 'SubagentStart', signal: 'SIGKILL' }));
  }
};
const defaults = ['parallelNested', 'resume', 'interrupt', 'killed'];
for (const [name, fn] of Object.entries(scenarios)) if (only ? only.split(',').includes(name) : defaults.includes(name)) await fn();
await new Promise(r => setTimeout(r, 5000)); // let asynchronous hooks land

// Privacy scan of the raw log: none of these may appear.
const raw = logLines().join('\n');
const forbidden = { labPath: lab, homePath: process.env.HOME, rawSessionIds: ids, fileContents: Object.values(contents), promptText: ['Probe task', 'probe agent'], notes: ['notes/'] };
const privacy = Object.fromEntries(Object.entries(forbidden).map(([k, v]) => [k, [].concat(v).some(x => raw.includes(x)) ? 'FOUND' : 'absent']));
const perEvent = {};
for (const r of records()) perEvent[r.event] = (perEvent[r.event] ?? 0) + 1;

const reader = createAgentReader({ dataDir: data });
const meta = { projectLabel: 'Woodland (lab stand-in)', app: { name: 'agent-workspace', version: 'lab' } };
const agentsResult = await reader.agents('woodland', { windowHours: 24 });
const contractValid = parseAgentsOutput({ ...agentsResult, ...meta }) !== null;
const details = [];
for (const s of agentsResult.sessions) for (const a of s.agents) {
  const d = await reader.detail('woodland', a.handle, { limit: 50 });
  details.push({ agent: a.handle, valid: parseAgentDetailOutput({ ...d, ...meta }) !== null, children: d.children, timeline: d.timeline.map(x => `${x.kind}/${x.provenance}`) });
}

const report = {
  generatedBy: 'probe/agent-events/engine-lab.mjs',
  cli: process.env.AW_LAB_CLI_VERSION ?? null,
  hookShape: { events: Object.keys(hooks), example: { ...hooks.SessionStart[0].hooks[0], command: '<node22>', args: ['<release>/events/collector.mjs', '--data', '<data>', '--config', '<lab registry>', '--agent-workspace-hook', '1', '--home', '<lab home>'] } },
  runs,
  listing,
  privacy,
  records: logLines().length,
  perEvent,
  contractValid,
  workspaceAgents: agentsResult,
  details
};
mkdirSync(resolve(out, '..'), { recursive: true });
writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
if (process.argv.includes('--clean')) rmSync(lab, { recursive: true, force: true });
console.log(JSON.stringify({ runs, listing, privacy, records: report.records, perEvent, contractValid, counts: agentsResult.counts }, null, 1));
