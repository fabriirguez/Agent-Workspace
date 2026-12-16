// Agent event probe (Phase 1B.1): normalization, privacy filtering, collector
// process guarantees and relationship provenance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeHookPayload, pseudonymizer, RECORDED_EVENTS } from '../probe/agent-events/normalize.mjs';
import { analyze, PROVENANCE } from '../probe/agent-events/analyze.mjs';

const KEY = Buffer.alloc(32, 7);
const ctx = { pseudo: pseudonymizer(KEY), project: 'probe-lab', receivedAt: '2026-12-13T00:00:00.000Z', parentPid: 4242 };
const SECRET = 'SENTINEL-SECRET';
const common = {
  session_id: 'session-raw-1', transcript_path: `/Users/x/.claude/projects/${SECRET}.jsonl`, cwd: `/Users/x/${SECRET}`,
  permission_mode: 'default', prompt_id: 'prompt-raw', scratchpad_dir: `/tmp/${SECRET}`
};
const leak = record => JSON.stringify(record).includes(SECRET) || JSON.stringify(record).includes('/Users/') || JSON.stringify(record).includes('raw');

test('pseudonyms are keyed, deterministic and namespaced', () => {
  const p = pseudonymizer(KEY);
  assert.equal(p('s', 'abc'), p('s', 'abc'));
  assert.notEqual(p('s', 'abc'), p('a', 'abc'));
  assert.notEqual(p('s', 'abc'), pseudonymizer(Buffer.alloc(32, 8))('s', 'abc'));
  assert.match(p('s', 'abc'), /^s_[0-9a-f]{12}$/);
  assert.equal(p('s', ''), null);
  assert.equal(p('s', 42), null);
  assert.throws(() => pseudonymizer(Buffer.alloc(4)));
});

test('session events keep only allowlisted metadata', () => {
  const start = normalizeHookPayload({ ...common, hook_event_name: 'SessionStart', source: 'resume', model: 'claude-haiku' }, ctx);
  assert.deepEqual(Object.keys(start).sort(), ['agent', 'agentType', 'at', 'event', 'fields', 'process', 'project', 'session', 'source', 'v']);
  assert.equal(start.source, 'resume');
  assert.match(start.session, /^s_/);
  assert.match(start.process, /^p_/);
  assert.ok(start.fields.includes('transcript_path'), 'key names are kept for schema discovery');
  assert(!leak(start), 'no values, paths or raw identifiers');
  const end = normalizeHookPayload({ ...common, hook_event_name: 'SessionEnd', reason: `weird-${SECRET}` }, ctx);
  assert.equal(end.reason, null, 'unknown enumerated values are dropped');
});

test('subagent events drop transcripts and the last assistant message', () => {
  const stop = normalizeHookPayload({
    ...common, hook_event_name: 'SubagentStop', agent_id: 'agent-raw-1', agent_type: 'probe-reader',
    agent_transcript_path: `/Users/x/${SECRET}`, last_assistant_message: SECRET, stop_hook_active: false
  }, ctx);
  assert.equal(stop.agentType, 'probe-reader');
  assert.match(stop.agent, /^a_/);
  assert.equal(stop.stopHookActive, false);
  assert(!leak(stop));
  assert.equal(normalizeHookPayload({ ...common, hook_event_name: 'SubagentStart', agent_type: `bad type ${SECRET}` }, ctx).agentType, null);
});

test('Agent tool events keep spawn structure but never the prompt or the output', () => {
  const pre = normalizeHookPayload({
    ...common, hook_event_name: 'PreToolUse', agent_id: 'agent-raw-parent', tool_name: 'Agent', tool_use_id: 'toolu_raw',
    tool_input: { description: SECRET, prompt: SECRET, subagent_type: 'probe-reader', run_in_background: true }
  }, ctx);
  assert.deepEqual(pre.spawn, { subagentType: 'probe-reader', background: true, resume: null });
  assert.deepEqual(pre.inputFields, ['description', 'prompt', 'run_in_background', 'subagent_type']);
  assert.match(pre.toolUse, /^t_/);
  assert(!leak(pre));
  const post = normalizeHookPayload({
    ...common, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 'toolu_raw',
    tool_input: { prompt: SECRET, subagent_type: 'probe-reader' },
    tool_response: { agentId: 'agent-raw-child', status: 'completed', content: [{ type: 'text', text: SECRET }], usage: { tokens: 1 } }
  }, ctx);
  assert.equal(post.result.agent, ctx.pseudo('a', 'agent-raw-child'));
  assert.equal(post.result.status, 'completed');
  assert.deepEqual(post.responseFields, ['agentId', 'content', 'status', 'usage']);
  assert(!leak(post));
  const send = normalizeHookPayload({ ...common, hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_use_id: 'x', tool_input: { to: 'agent-raw-child', message: SECRET } }, ctx);
  assert.equal(send.sendTo, ctx.pseudo('a', 'agent-raw-child'));
  assert(!leak(send));
});

test('everything else is ignored', () => {
  assert.equal(normalizeHookPayload({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: SECRET } }, ctx), null);
  assert.equal(normalizeHookPayload({ ...common, hook_event_name: 'UserPromptSubmit', prompt: SECRET }, ctx), null);
  for (const bad of [null, [], 'x', 42, { hook_event_name: '__proto__' }]) assert.equal(normalizeHookPayload(bad, ctx), null);
  assert.ok(RECORDED_EVENTS.includes('SubagentStart'));
});

function runCollector(store, input) {
  const child = spawn(process.execPath, ['probe/agent-events/collector.mjs', '--store', store, '--project', 'probe-lab'], { cwd: new URL('..', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  child.stdin.end(input);
  return once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
}

test('collector: silent, always exit 0, stores only the normalized record with private permissions', async () => {
  const store = await mkdtemp(join(tmpdir(), 'aw-probe-'));
  try {
    const r = await runCollector(store, JSON.stringify({ ...common, hook_event_name: 'SubagentStart', agent_id: 'agent-raw', agent_type: 'probe-reader', agent_transcript_path: `/x/${SECRET}` }));
    assert.deepEqual(r, { code: 0, stdout: '', stderr: '' });
    const text = await readFile(join(store, 'events.jsonl'), 'utf8');
    assert.equal(text.trim().split('\n').length, 1);
    assert(!text.includes(SECRET) && !text.includes('/Users/') && !text.includes('raw'));
    assert.equal((await stat(join(store, 'events.jsonl'))).mode & 0o777, 0o600);
    assert.equal((await stat(join(store, 'pseudonym.key'))).mode & 0o777, 0o600);
    for (const junk of ['{not json', '', 'null', JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: SECRET } })]) {
      assert.deepEqual(await runCollector(store, junk), { code: 0, stdout: '', stderr: '' });
    }
    assert.equal((await readFile(join(store, 'events.jsonl'), 'utf8')).trim().split('\n').length, 1, 'junk is dropped');
    assert.deepEqual(await new Promise(resolve => {
      const child = spawn(process.execPath, ['probe/agent-events/collector.mjs'], { cwd: new URL('..', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { out += d; });
      child.stdin.end('{}');
      child.on('close', code => resolve({ code, out }));
    }), { code: 0, out: '' }, 'missing --store is a silent no-op');
  } finally { await rm(store, { recursive: true, force: true }); }
});

test('collector: concurrent first use creates one complete key and loses no event', async () => {
  // Regression: creating the key with "wx" and writing it afterwards let a
  // racing process read an empty key and silently drop its event (CI lost 4/24).
  for (let round = 0; round < 4; round++) {
    const store = await mkdtemp(join(tmpdir(), 'aw-probe-'));
    try {
      const n = 32;
      const results = await Promise.all(Array.from({ length: n }, (_, i) => runCollector(store, JSON.stringify({ ...common, hook_event_name: 'SubagentStart', session_id: 'same', agent_id: `agent-${i}`, agent_type: 'probe-reader' }))));
      assert(results.every(r => r.code === 0 && r.stdout === '' && r.stderr === ''));
      const lines = (await readFile(join(store, 'events.jsonl'), 'utf8')).trim().split('\n');
      assert.equal(lines.length, n, `round ${round}: every concurrent event is written`);
      const records = lines.map(l => JSON.parse(l));
      assert.equal(new Set(records.map(r => r.session)).size, 1, 'one pseudonym key shared by all writers');
      assert.equal(new Set(records.map(r => r.agent)).size, n);
      assert.equal((await readFile(join(store, 'pseudonym.key'))).length, 32);
      const { readdir } = await import('node:fs/promises');
      assert.deepEqual((await readdir(store)).filter(f => f.startsWith('.pseudonym.key.')), [], 'no temporary key files left');
    } finally { await rm(store, { recursive: true, force: true }); }
  }
});

test('analysis: a tool result naming the launched agent is the only verified parent link', () => {
  const p = pseudonymizer(KEY);
  const s = p('s', 'S'), a = p('a', 'A'), b = p('a', 'B'), c = p('a', 'C'), t1 = p('t', '1'), t2 = p('t', '2');
  const records = [
    { event: 'SessionStart', session: s, source: 'startup' },
    { event: 'PreToolUse', session: s, agent: null, tool: 'Agent', toolUse: t1, spawn: { subagentType: 'x', background: false } },
    { event: 'SubagentStart', session: s, agent: a, agentType: 'x' },
    { event: 'PreToolUse', session: s, agent: a, tool: 'Agent', toolUse: t2, spawn: { subagentType: 'y', background: false } },
    { event: 'SubagentStart', session: s, agent: b, agentType: 'y' },
    { event: 'SubagentStop', session: s, agent: b, agentType: 'y' },
    { event: 'PostToolUse', session: s, agent: a, tool: 'Agent', toolUse: t2, result: { agent: b } },
    { event: 'SubagentStop', session: s, agent: a, agentType: 'x' },
    { event: 'PostToolUse', session: s, agent: null, tool: 'Agent', toolUse: t1, result: { agent: a } },
    { event: 'SubagentStart', session: s, agent: c, agentType: 'z' }
  ];
  const { relations, agents } = analyze(records);
  const rel = Object.fromEntries(relations.map(r => [r.agent, r]));
  assert.deepEqual(rel[a], { agent: a, parent: `main:${s}`, provenance: PROVENANCE.VERIFIED });
  assert.deepEqual(rel[b], { agent: b, parent: a, provenance: PROVENANCE.VERIFIED }, 'nested child of a subagent');
  assert.deepEqual(rel[c], { agent: c, parent: null, session: s, provenance: PROVENANCE.MEMBERSHIP }, 'membership is never promoted to parenthood');
  assert.equal(agents.find(x => x.id === c).lifecycle, 'no-stop-event');
});

test('analysis: no relation is inferred from ordering, and conflicting evidence is not trusted', () => {
  const p = pseudonymizer(KEY);
  const s = p('s', 'S'), s2 = p('s', 'S2'), a = p('a', 'A');
  const ordered = analyze([
    { event: 'PreToolUse', session: s, agent: null, tool: 'Agent', toolUse: p('t', '1'), spawn: {} },
    { event: 'SubagentStart', session: s, agent: a, agentType: 'x' }
  ]);
  assert.equal(ordered.relations[0].provenance, PROVENANCE.MEMBERSHIP, 'a start right after a launch is not proof');
  const conflict = analyze([
    { event: 'PostToolUse', session: s, agent: null, tool: 'Agent', toolUse: p('t', '1'), result: { agent: a } },
    { event: 'PostToolUse', session: s2, agent: p('a', 'Z'), tool: 'Agent', toolUse: p('t', '2'), result: { agent: a } }
  ]);
  assert.equal(conflict.relations.find(r => r.agent === a).provenance, PROVENANCE.UNKNOWN);
});
