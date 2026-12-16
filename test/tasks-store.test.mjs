// Task store: state machine, persistence, file safety and bounds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIMITS, TASK_STATES, TERMINAL_STATES } from '../shared/tasks-contract.mjs';
import { canTransition, createTaskStore, isTerminal, newHandle, pushProgress, STATE_REASONS_BY_STATE, TaskStateError, TRANSITIONS } from '../tasks/store.mjs';
import { UnsafePathError } from '../tasks/fsafe.mjs';

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aw-store-')));
const init = (over = {}) => ({
  title: 'Inspect', instructions: 'Look at the code.', kind: 'analysis', provider: 'claude-code', profile: null,
  agent: { role: 'analyst', model: null, instructions: '', subagents: false }, access: 'read-only', priority: 'normal',
  createdBy: 'model', dependsOn: [], contextFrom: [], includeMemory: false,
  limits: { timeoutMinutes: 20, maxBudgetUsd: 2, maxTurns: 40 }, state: 'queued', stateReason: 'none', ...over
});
const mode = p => statSync(p).mode & 0o777;

test('handles are "T-" plus 8 base32 characters and random', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const h = newHandle();
    assert.match(h, /^T-[A-Z2-7]{8}$/);
    seen.add(h);
  }
  assert.equal(seen.size, 500);
  assert.equal(newHandle(() => Buffer.alloc(5)), 'T-AAAAAAAA');
  assert.equal(newHandle(() => Buffer.alloc(5, 0xff)), 'T-77777777');
});

test('the transition table allows exactly the legal moves and terminal states are final', () => {
  assert.deepEqual(Object.keys(TRANSITIONS).sort(), [...TASK_STATES].sort());
  for (const from of TASK_STATES) {
    for (const to of TASK_STATES) assert.equal(canTransition(from, to), TRANSITIONS[from].includes(to), `${from} -> ${to}`);
    if (TERMINAL_STATES.includes(from)) assert.equal(TRANSITIONS[from].length, 0, from);
  }
  assert(isTerminal('completed') && !isTerminal('running'));
  assert.equal(canTransition('completed', 'running'), false);
  assert.equal(canTransition('queued', 'completed'), false, 'a task must run before it completes');
  assert.equal(canTransition('awaiting-approval', 'running'), false, 'approval always passes through the queue');
  for (const state of TASK_STATES) assert.ok(STATE_REASONS_BY_STATE[state].length > 0, state);
});

test('create, transition and persistence with private files and directories', () => {
  const data = temp();
  try {
    const store = createTaskStore({ dataDir: data });
    const t = store.create('alpha', init());
    assert.match(t.handle, /^T-[A-Z2-7]{8}$/);
    assert.equal(t.state, 'queued');
    assert.deepEqual(t.progress.map(p => p.event), ['created', 'queued']);
    const file = join(data, 'projects', 'alpha', 'tasks', `${t.handle}.json`);
    assert.equal(mode(file), 0o600);
    for (const d of ['projects', 'projects/alpha', 'projects/alpha/tasks']) assert.equal(mode(join(data, d)), 0o700, d);
    const running = store.transition('alpha', t.handle, 'running', 'none', { event: 'started' });
    assert.ok(running.startedAt);
    assert.equal(running.finishedAt, null);
    const done = store.transition('alpha', t.handle, 'completed', 'none', { patch: { result: { status: 'succeeded', summary: 'ok', findings: [], truncated: false } } });
    assert.ok(done.finishedAt);
    // A fresh store (another process) reads the same record.
    const again = createTaskStore({ dataDir: data }).read('alpha', t.handle);
    assert.deepEqual(again, done);
    assert.deepEqual(readdirSync(join(data, 'projects', 'alpha', 'tasks')).filter(n => n.startsWith('.')), [], 'no temporary files left');
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('illegal transitions, wrong reasons and state changes through patch are refused', () => {
  const data = temp();
  try {
    const store = createTaskStore({ dataDir: data });
    const t = store.create('alpha', init());
    assert.throws(() => store.transition('alpha', t.handle, 'completed', 'none'), e => e instanceof TaskStateError && e.code === 'illegal-transition');
    assert.throws(() => store.transition('alpha', t.handle, 'failed', 'none'), e => e.code === 'invalid-reason');
    assert.throws(() => store.transition('alpha', t.handle, 'cancelled', 'timeout'), e => e.code === 'invalid-reason');
    store.transition('alpha', t.handle, 'cancelled', 'cancelled-by-request');
    for (const to of TASK_STATES) assert.throws(() => store.transition('alpha', t.handle, to, 'none'), TaskStateError, `cancelled -> ${to}`);
    assert.throws(() => store.patch('alpha', t.handle, { state: 'running' }), e => e.code === 'invalid-record');
    assert.throws(() => store.transition('alpha', 'T-AAAAAAAA', 'running', 'none'), e => e.code === 'not-found');
    assert.throws(() => store.create('alpha', init({ state: 'running' })), e => e.code === 'illegal-transition', 'tasks never start in running');
    assert.throws(() => store.create('alpha', init({ state: 'blocked', stateReason: 'none' })), e => e.code === 'invalid-reason');
    assert.throws(() => store.create('../x', init()), TaskStateError);
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('progress is bounded and keeps the first event', () => {
  let record = { progress: [{ at: '2026-01-01T00:00:00.000Z', event: 'created' }] };
  for (let i = 0; i < LIMITS.progressMax + 30; i++) record = { progress: pushProgress(record, `e${i}`, '2026-01-01T00:00:01.000Z') };
  assert.equal(record.progress.length, LIMITS.progressMax);
  assert.equal(record.progress[0].event, 'created');
  assert.equal(record.progress.at(-1).event, `e${LIMITS.progressMax + 29}`);
  const data = temp();
  try {
    const store = createTaskStore({ dataDir: data });
    const t = store.create('alpha', init());
    for (let i = 0; i < 80; i++) store.patch('alpha', t.handle, {}, { event: 'tick' });
    assert.equal(store.read('alpha', t.handle).progress.length, LIMITS.progressMax);
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('invalid, foreign and linked task files are ignored; linked directories are refused', () => {
  const data = temp();
  const outside = temp();
  try {
    const store = createTaskStore({ dataDir: data });
    const t = store.create('alpha', init());
    const dir = join(data, 'projects', 'alpha', 'tasks');
    writeFileSync(join(dir, 'T-BBBBBBBB.json'), '{"not":"a task"}');
    writeFileSync(join(dir, 'T-CCCCCCCC.json'), JSON.stringify({ ...store.read('alpha', t.handle), handle: 'T-DDDDDDDD' }));
    writeFileSync(join(outside, 'task.json'), JSON.stringify({ ...store.read('alpha', t.handle), handle: 'T-EEEEEEEE' }));
    symlinkSync(join(outside, 'task.json'), join(dir, 'T-EEEEEEEE.json'));
    writeFileSync(join(dir, 'notes.txt'), 'x');
    assert.deepEqual(store.list('alpha').records.map(r => r.handle), [t.handle]);
    assert.equal(store.read('alpha', 'T-EEEEEEEE'), null, 'a linked task file is not followed');
    assert.equal(store.read('alpha', '../x'), null);
    // A linked project directory stops reads and writes.
    mkdirSync(join(outside, 'tasks'));
    mkdirSync(join(data, 'projects', 'beta'));
    symlinkSync(join(outside, 'tasks'), join(data, 'projects', 'beta', 'tasks'));
    assert.throws(() => store.create('beta', init()), UnsafePathError);
    assert.throws(() => store.list('beta'), UnsafePathError);
    assert.deepEqual(readdirSync(join(outside, 'tasks')), [], 'nothing was written through the link');
  } finally {
    rmSync(data, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('listing is bounded and reading never creates directories', () => {
  const data = temp();
  try {
    const store = createTaskStore({ dataDir: join(data, 'nested'), maxScan: 3 });
    assert.deepEqual(store.list('alpha'), { records: [], truncated: false });
    assert.deepEqual(store.projects(), []);
    assert.deepEqual(readdirSync(data), [], 'reads create nothing');
    // The bound applies to finished tasks; active ones are always listed (finding 5).
    for (let i = 0; i < 5; i++) {
      const created = store.create('alpha', init({ title: `T${i}` }));
      store.transition('alpha', created.handle, 'cancelled', 'cancelled-by-request', { event: 'cancelled' });
    }
    const { records, truncated } = store.list('alpha');
    assert.equal(records.length, 3);
    assert.equal(truncated, true);
    assert.deepEqual(store.projects(), ['alpha']);
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('review finding 5: queued tasks stay visible to the scheduler beyond the scan window', async () => {
  const { utimesSync } = await import('node:fs');
  const dataDir = temp();
  try {
    const store = createTaskStore({ dataDir, maxScan: 5 });
    const queued = store.create('alpha', init({ title: 'Old queued task' }));
    // Many newer finished tasks fill the window.
    for (let i = 0; i < 12; i++) {
      const t = store.create('alpha', init({ title: `Done ${i}` }));
      store.transition('alpha', t.handle, 'cancelled', 'cancelled-by-request', { event: 'cancelled' });
    }
    utimesSync(join(dataDir, 'projects', 'alpha', 'tasks', `${queued.handle}.json`), new Date(0), new Date(0));
    const fresh = createTaskStore({ dataDir, maxScan: 5 });     // a new process
    const listed = fresh.list('alpha');
    assert(listed.records.some(r => r.handle === queued.handle && r.state === 'queued'), 'the old non-terminal task is listed');
    assert.equal(listed.truncated, true);
    assert(listed.records.length <= 6);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('follow-up: a queued task read directly joins the active set after seeding', async () => {
  const { utimesSync } = await import('node:fs');
  const dataDir = temp();
  try {
    const a = createTaskStore({ dataDir, maxScan: 3 });
    const first = a.create('alpha', init({ title: 'First' }));
    a.transition('alpha', first.handle, 'cancelled', 'cancelled-by-request', { event: 'cancelled' });
    a.list('alpha');                                   // seeds the active set (directory present)
    const b = createTaskStore({ dataDir, maxScan: 3 }); // another process
    const queued = b.create('alpha', init({ title: 'Created elsewhere' }));
    for (let i = 0; i < 6; i++) {
      const t = b.create('alpha', init({ title: `Done ${i}` }));
      b.transition('alpha', t.handle, 'cancelled', 'cancelled-by-request', { event: 'cancelled' });
    }
    utimesSync(join(dataDir, 'projects', 'alpha', 'tasks', `${queued.handle}.json`), new Date(0), new Date(0));
    assert.equal(a.read('alpha', queued.handle).state, 'queued');
    assert(a.list('alpha').records.some(r => r.handle === queued.handle), 'listed after the direct read');
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
