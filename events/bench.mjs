#!/usr/bin/env node
// Performance measurement of the event engine with SYNTHETIC data in a
// temporary directory (deleted afterwards). Usage:
//   node events/bench.mjs [--records 50000] [--days 14] [--json]
// Reports collector latency per hook invocation, cold and incremental read
// times, projection and response times, response size and memory.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { ensureKey, ensureProjectDirs, eventsDir } from './layout.mjs';
import { normalizeHookPayload, pseudonymizer } from './normalize.mjs';
import { createAgentReader } from './reader.mjs';

const { values } = parseArgs({ options: { records: { type: 'string', default: '50000' }, days: { type: 'string', default: '14' }, json: { type: 'boolean', default: false } } });
const TOTAL = Number(values.records);
const DAYS = Number(values.days);
const COLLECTOR = new URL('./collector.mjs', import.meta.url).pathname;

const home = await mkdtemp(join(tmpdir(), 'aw-bench-'));
const data = join(home, 'data');
// A synthetic project registered for the collector, as an owner would.
const BENCH = { id: 'bench', label: 'Bench', roots: ['Projects/bench'] };
const cwd = join(home, BENCH.roots[0]);
await mkdir(cwd, { recursive: true });
const configFile = join(home, 'workspace.json');
await writeFile(configFile, JSON.stringify({ schema: 1, projects: [BENCH] }), { mode: 0o600 });
ensureProjectDirs(data, BENCH.id);
const pseudo = pseudonymizer(ensureKey(data, BENCH.id));
const now = Date.now();
let seq = 0;

// One synthetic session: start, launches with results, nested launches, stops, end.
function session(base, s, agents) {
  const out = [];
  const add = (dt, payload) => out.push({ t: base + dt, payload: { cwd, session_id: s, ...payload } });
  add(0, { hook_event_name: 'SessionStart', source: 'startup' });
  for (let i = 0; i < agents; i++) {
    const a = `${s}-a${i}`;
    const caller = i % 4 === 3 ? `${s}-a${i - 1}` : undefined;
    const tool = { tool_name: 'Agent', tool_use_id: `${a}-t`, tool_input: { subagent_type: 'general-purpose', run_in_background: i % 2 === 0 } };
    add(10 + i * 50, { hook_event_name: 'PreToolUse', ...(caller ? { agent_id: caller } : {}), ...tool });
    add(11 + i * 50, { hook_event_name: 'SubagentStart', agent_id: a, agent_type: 'general-purpose' });
    add(40 + i * 50, { hook_event_name: 'SubagentStop', agent_id: a, agent_type: 'general-purpose' });
    add(41 + i * 50, { hook_event_name: 'PostToolUse', ...(caller ? { agent_id: caller } : {}), ...tool, tool_response: { agentId: a, status: 'completed' } });
  }
  add(20 + agents * 50, { hook_event_name: 'Stop' });
  add(30 + agents * 50, { hook_event_name: 'SessionEnd', reason: 'other' });
  return out;
}

// Generate TOTAL records spread over DAYS daily files.
const perSession = 2 + 8 * 4 + 1;  // 8 agents per session
const sessions = Math.ceil(TOTAL / perSession);
const byDay = new Map();
let written = 0;
for (let i = 0; i < sessions && written < TOTAL; i++) {
  const base = now - DAYS * 86_400_000 + Math.floor((i / sessions) * (DAYS * 86_400_000 - 3_600_000));
  for (const e of session(base, `bench-${i}`, 8)) {
    if (written >= TOTAL) break;
    const at = new Date(e.t);
    const r = normalizeHookPayload(e.payload, { pseudo, project: BENCH.id, id: (++seq).toString(16).padStart(16, '0'), receivedAt: at.toISOString() });
    const day = at.toISOString().slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(JSON.stringify(r));
    written++;
  }
}
let bytes = 0;
for (const [day, lines] of byDay) {
  const text = lines.join('\n') + '\n';
  bytes += Buffer.byteLength(text);
  await writeFile(join(eventsDir(data, BENCH.id), `${day}.jsonl`), text, { mode: 0o600 });
}

const time = async fn => { const t0 = performance.now(); const r = await fn(); return [performance.now() - t0, r]; };
const reader = createAgentReader({ dataDir: data, liveness: { snapshot: async () => [] } });
const heapBefore = process.memoryUsage().heapUsed;
const [cold, first] = await time(() => reader.agents(BENCH.id, { windowHours: 336 }));
const heapAfter = process.memoryUsage().heapUsed;
const [warm] = await time(() => reader.agents(BENCH.id, { windowHours: 24 }));
// Append 100 records to today's file and refresh incrementally.
const today = new Date(now).toISOString().slice(0, 10);
const extra = session(now - 1000, 'bench-new', 25).slice(0, 100).map(e => JSON.stringify(normalizeHookPayload(e.payload, { pseudo, project: BENCH.id, id: (++seq).toString(16).padStart(16, '0'), receivedAt: new Date(e.t).toISOString() })));
await appendFile(join(eventsDir(data, BENCH.id), `${today}.jsonl`), extra.join('\n') + '\n');
const [incremental] = await time(() => reader.agents(BENCH.id, { windowHours: 24 }));
const handle = first.sessions[0].agents[0].handle;
const [detail] = await time(() => reader.detail(BENCH.id, handle, { limit: 100 }));
const responseBytes = Buffer.byteLength(JSON.stringify(first));

// Collector latency: sequential hook invocations of a recorded event.
const hookTimes = [];
for (let i = 0; i < 20; i++) {
  const [ms] = await time(async () => {
    const child = spawn(process.execPath, [COLLECTOR, '--data', data, '--home', home, '--config', configFile, '--agent-workspace-hook', '1'], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ hook_event_name: 'SubagentStart', session_id: 'hook-bench', agent_id: `h${i}`, agent_type: 'general-purpose', cwd }));
    await once(child, 'close');
  });
  hookTimes.push(ms);
}
hookTimes.sort((a, b) => a - b);
await rm(home, { recursive: true, force: true });

const result = {
  synthetic: true,
  records: written,
  days: byDay.size,
  logBytes: bytes,
  coldMs: Math.round(cold),
  warmMs: Math.round(warm),
  incrementalMs: Math.round(incremental),
  detailMs: Math.round(detail),
  responseBytes,
  heapDeltaMiB: Math.round(((heapAfter - heapBefore) / 1048576) * 10) / 10,
  hookMedianMs: Math.round(hookTimes[10]),
  hookP95Ms: Math.round(hookTimes[18]),
  counts: first.counts,
  truncated: first.engine.truncated
};
if (values.json) console.log(JSON.stringify(result, null, 2));
else for (const [k, v] of Object.entries(result)) console.log(`${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
